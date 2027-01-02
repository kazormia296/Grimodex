/**
 * Registry of per-scene save handlers.
 * EditorPane / LinearSceneBlock register their save function here so external
 * callers (tab context menu "Save all and close", agent writes, rename
 * propagation, post-effect flush, …) can trigger saves without accessing
 * editor component state directly.
 */
import {
  documentIdFromKey,
  encodeDocumentKey,
  type DocumentKey,
  type EditorInstanceId,
} from "./document/documentKey";
import {
  getCurrentProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import { isTimelapseReplacementFenceActiveForDocument } from "@/features/timelapse/documentCoverage";
import {
  hasPendingOrFailedAutoSaveForDocument,
  hasRetiringSave,
} from "@/hooks/useAutoSave";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import {
  getCurrentWorkspaceIdentity,
  getWorkspaceBindingRevision,
} from "@/runtime/workspaceIdentity";
import {
  currentDocumentMutationSettled,
  hasPendingCoordinatedDocumentMutation,
  isExclusiveDocumentLeaseActive,
} from "./document/documentSaveCoordinator";
import type {
  DocumentSaveAggregate,
  SaveAheadReporting,
  SaveAheadResult,
} from "./document/editorSaveResult";
import { useEditorSessionStore } from "./editorSessionStore";
import type { LoadedEditorBinding } from "./document/types";
import type { Lineage } from "./document/splitLineage";
import type { UnplacedBeat } from "./beat/unplacedBeatsStore";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import type { RemovedForeshadowMarks } from "@/../electron/shared/removedForeshadowMarks";

/**
 * 保存口の任意の付記。`prepare` は提案の経路だけが指定し、その場合は予約を
 * 前倒しで書く（延期・失敗の扱いは準備の結果による）。指定しなければ従来どおり
 * schedule と flush で保存する。
 */
export interface SaveDocumentOptions {
  prepare?: boolean;
}
export interface RegisteredSaveOptions
  extends SaveDocumentOptions, SaveAheadReporting {
  /** この集計の各面が、保存完了時に照合した束ねだけを共有する。 */
  completedBindings?: Set<LoadedEditorBinding>;
}
type SaveHandler = (
  canSaveBeforeInlineAi?: () => boolean,
  options?: RegisteredSaveOptions,
) => Promise<void>;
type DiscardHandler = () => void;
type DocumentReference = string | DocumentKey;
/** 分割の相手が版を進めてよいか判定するための、tree の本文の保存の付記。 */
export interface PersistedPeerContext {
  /** 保存の前の版。 */
  baseVersion: number | undefined;
  /** 保存した本文の回数表。本文を取るのと同じ同期区間で取る。 */
  lineage: Lineage;
  /** 保存した本文（送り手の schema の文書）。 */
  savedDoc: { toJSON(): object };
  /** 保存後の伏線の版。相手の印の版を進める。 */
  foreshadowRows?: readonly ForeshadowRow[];
}
type PersistedBindingHandler = (
  binding: LoadedEditorBinding,
  persistedContent?: object,
  context?: PersistedPeerContext,
  bodylessFrom?: number,
  comparedVersion?: number,
) => void;
export interface EditorRecoveryDraft {
  documentId: string;
  documentKey: string;
  instanceId: string;
  plainText: string;
  prosemirror: unknown;
  /** 本文と並べて書き出す、その場面の未配置ビートの列。1 つも無ければ付けない。 */
  unplacedBeats?: UnplacedBeat[];
}
type RecoveryDraftProvider = () => Omit<
  EditorRecoveryDraft,
  "documentId" | "documentKey" | "instanceId"
> | null;

interface HandlerBucket {
  documentKind: DocumentKey["kind"] | null;
  documentId: string;
  handlers: Map<string, SaveHandler>;
  revision: number;
}

// 読込中は保存口を持たない。通常の保存・列挙に混ぜず、集計だけを止める。
const loadingSurfaces = new Set<(key: DocumentKey) => boolean>();
export function registerLoadingSurface(matches: (key: DocumentKey) => boolean) {
  loadingSurfaces.add(matches);
  return () => {
    loadingSurfaces.delete(matches);
  };
}

const LEGACY_INSTANCE = "__legacy__";
const handlers = new Map<string, HandlerBucket>();
const persistedBindingHandlers = new Map<
  string,
  Map<string, PersistedBindingHandler>
>();
const discardHandlers = new Map<
  string,
  {
    documentId: string;
    handlers: Map<
      string,
      { groupIndex: number | null; handler: DiscardHandler }
    >;
  }
>();
interface RegisteredRecoveryProvider {
  provider: RecoveryDraftProvider;
  generation?: () => number | undefined;
}
const recoveryDraftProviders = new Map<
  string,
  {
    documentId: string;
    providers: Map<string, RegisteredRecoveryProvider>;
  }
>();
/**
 * 未配置ビートの組（tree の下書きが持つ。戻すのは場面の下書きだけ）。`readDoc` は退避の時点でこの窓が読んだ DB の列
 * （基点の形）、`list` は下書きの本文と組になる置き場の列。読んだ列が無い時は `null`（照合できない）。
 */
export type RetainedBeats = { readDoc: string; list: UnplacedBeat[] };
type RetainedBase = {
  scope: string;
  version: number;
  /** scene 以外の下書きは持たない（undefined）。 */
  beats?: RetainedBeats | null;
  removedForeshadowMarks?: RemovedForeshadowMarks;
  phaseCopyChoice?: "pending" | "chosen";
  /** この下書きを持ったまま、作者がファイルの内容を選んだ。 */
  fileChosen?: true;
};
const retainedRecoveryDrafts = new Map<
  string,
  EditorRecoveryDraft & { base?: RetainedBase }
>();

export const draftScope = (projectId?: string) =>
  JSON.stringify([getCurrentWorkspaceIdentity(), projectId]);

export type RetainedDraft = EditorRecoveryDraft & { base: RetainedBase };

export function retainedDraftFor(key: DocumentKey, scope: string) {
  const encoded = encodeDocumentKey(key);
  return [...retainedRecoveryDrafts.values()]
    .reverse()
    .find(
      (draft): draft is RetainedDraft =>
        draft.documentKey === encoded && draft.base?.scope === scope,
    );
}

function referenceIdentity(reference: DocumentReference): {
  encoded: string;
  documentKind: DocumentKey["kind"] | null;
  documentId: string;
} {
  if (typeof reference === "string") {
    return {
      encoded: `legacy:${encodeURIComponent(reference)}`,
      documentKind: null,
      documentId: reference,
    };
  }
  return {
    encoded: encodeDocumentKey(reference),
    documentKind: reference.kind,
    documentId: documentIdFromKey(reference),
  };
}

export function registerSaveHandler(
  reference: DocumentReference,
  fn: SaveHandler,
): void;
export function registerSaveHandler(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  fn: SaveHandler,
): void;
export function registerSaveHandler(
  reference: DocumentReference,
  instanceOrFn: EditorInstanceId | SaveHandler,
  maybeFn?: SaveHandler,
): void {
  const { encoded, documentKind, documentId } = referenceIdentity(reference);
  const instanceId =
    typeof instanceOrFn === "function" ? LEGACY_INSTANCE : instanceOrFn;
  const fn = typeof instanceOrFn === "function" ? instanceOrFn : maybeFn;
  if (!fn) return;
  const bucket = handlers.get(encoded) ?? {
    documentKind,
    documentId,
    handlers: new Map<string, SaveHandler>(),
    revision: 0,
  };
  bucket.revision++;
  bucket.handlers.set(instanceId, fn);
  handlers.set(encoded, bucket);
}

/**
 * Unregister a save handler. Pass the registered `fn` to make the call a
 * no-op when a newer instance for the same nodeId has already re-registered
 * (remount races: the new mount's register can run before the old mount's
 * cleanup — an unconditional delete would drop the live handler).
 */
export function unregisterSaveHandler(
  reference: DocumentReference,
  fn?: SaveHandler,
): void;
export function unregisterSaveHandler(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  fn?: SaveHandler,
): void;
export function unregisterSaveHandler(
  reference: DocumentReference,
  instanceOrFn?: EditorInstanceId | SaveHandler,
  maybeFn?: SaveHandler,
): void {
  if (typeof reference === "string" && instanceOrFn === undefined) {
    for (const [encoded, bucket] of handlers) {
      if (bucket.documentId === reference) handlers.delete(encoded);
    }
    return;
  }
  const { encoded } = referenceIdentity(reference);
  const bucket = handlers.get(encoded);
  if (!bucket) return;

  if (typeof instanceOrFn === "string") {
    const current = bucket.handlers.get(instanceOrFn);
    if (maybeFn !== undefined && current !== maybeFn) return;
    bucket.handlers.delete(instanceOrFn);
  } else {
    const current = bucket.handlers.get(LEGACY_INSTANCE);
    if (instanceOrFn !== undefined && current !== instanceOrFn) return;
    bucket.handlers.delete(LEGACY_INSTANCE);
  }

  if (bucket.handlers.size === 0) handlers.delete(encoded);
}

/**
 * Register the per-instance OCC-base listener for one exact document. Local
 * mirrored panes already receive each other's content through the live-content
 * channel; after one pane persists that shared snapshot, peers must also adopt
 * the returned version before their next edit.
 */
export function registerPersistedBindingHandler(
  documentKey: DocumentKey,
  instanceId: EditorInstanceId,
  handler: PersistedBindingHandler,
): void {
  const encoded = encodeDocumentKey(documentKey);
  const bucket = persistedBindingHandlers.get(encoded) ?? new Map();
  bucket.set(instanceId, handler);
  persistedBindingHandlers.set(encoded, bucket);
}

export function unregisterPersistedBindingHandler(
  documentKey: DocumentKey,
  instanceId: EditorInstanceId,
  handler?: PersistedBindingHandler,
): void {
  const encoded = encodeDocumentKey(documentKey);
  const bucket = persistedBindingHandlers.get(encoded);
  if (!bucket) return;
  if (handler !== undefined && bucket.get(instanceId) !== handler) return;
  bucket.delete(instanceId);
  if (bucket.size === 0) persistedBindingHandlers.delete(encoded);
}

/**
 * Register the explicit-discard path for one editor instance. This is kept
 * separate from save handlers: "Close without saving" must cancel a paused
 * AutoSave before React unmounts the conflict surface, otherwise its cleanup
 * retains a permanently unresolvable retired instance.
 */
export function registerDiscardHandler(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  handler: DiscardHandler,
  groupIndex: number | null = null,
): void {
  const { encoded, documentId } = referenceIdentity(reference);
  const bucket = discardHandlers.get(encoded) ?? {
    documentId,
    handlers: new Map(),
  };
  bucket.handlers.set(instanceId, { groupIndex, handler });
  discardHandlers.set(encoded, bucket);
}

export function unregisterDiscardHandler(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  handler?: DiscardHandler,
): void {
  const { encoded } = referenceIdentity(reference);
  const bucket = discardHandlers.get(encoded);
  if (!bucket) return;
  const current = bucket.handlers.get(instanceId);
  if (handler !== undefined && current?.handler !== handler) return;
  bucket.handlers.delete(instanceId);
  if (bucket.handlers.size === 0) discardHandlers.delete(encoded);
}

let recoveryProviderRevision = 0;
export function captureEditorDraftGenerations() {
  const generations: (number | undefined)[] = [recoveryProviderRevision];
  for (const { providers } of recoveryDraftProviders.values()) {
    for (const entry of providers.values())
      generations.push(entry.generation?.());
  }
  return generations;
}

export function registerRecoveryDraftProvider(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  provider: RecoveryDraftProvider,
  generation?: () => number | undefined,
): void {
  const { encoded, documentId } = referenceIdentity(reference);
  const bucket = recoveryDraftProviders.get(encoded) ?? {
    documentId,
    providers: new Map<string, RegisteredRecoveryProvider>(),
  };
  recoveryProviderRevision++;
  bucket.providers.set(instanceId, { provider, generation });
  recoveryDraftProviders.set(encoded, bucket);
}

export function unregisterRecoveryDraftProvider(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  provider?: RecoveryDraftProvider,
): void {
  const { encoded } = referenceIdentity(reference);
  const bucket = recoveryDraftProviders.get(encoded);
  if (!bucket) return;
  if (
    provider !== undefined &&
    bucket.providers.get(instanceId)?.provider !== provider
  ) {
    return;
  }
  if (bucket.providers.delete(instanceId)) recoveryProviderRevision++;
  if (bucket.providers.size === 0) recoveryDraftProviders.delete(encoded);
}

function recoveryDraftIdentity(
  reference: DocumentReference,
  instanceId: string,
): string {
  return `${referenceIdentity(reference).encoded}\u0000${instanceId}`;
}

/**
 * Preserve the last dirty editor snapshot across unmount. The retiring
 * AutoSave still owns its save closure and clears this snapshot after a
 * successful retry; until then recovery export must not depend on a mounted
 * TipTap instance.
 */
export function retainEditorRecoveryDraft(
  reference: DocumentReference,
  instanceId: EditorInstanceId,
  draft: Omit<EditorRecoveryDraft, "documentId" | "documentKey" | "instanceId">,
  base?: RetainedBase,
): void {
  const { encoded, documentId } = referenceIdentity(reference);
  recoveryProviderRevision++;
  retainedRecoveryDrafts.set(recoveryDraftIdentity(reference, instanceId), {
    documentId,
    documentKey: encoded,
    instanceId,
    ...draft,
    base,
  });
}

export function clearRetainedEditorRecoveryDraft(
  reference: DocumentReference,
  instanceId: string,
): boolean {
  return retainedRecoveryDrafts.delete(
    recoveryDraftIdentity(reference, instanceId),
  );
}

/**
 * Whether an unmounted editor still owns a recovery snapshot for this document.
 * Drafts of the `except` instances are not counted.
 */
export function hasRetainedRecoveryDraftForDocument(
  reference: DocumentReference,
  except?: ReadonlySet<string>,
): boolean {
  const prefix = `${referenceIdentity(reference).encoded}\u0000`;
  return [...retainedRecoveryDrafts].some(
    ([key, draft]) => key.startsWith(prefix) && !except?.has(draft.instanceId),
  );
}

/** ファイルの内容を選んだ時に持っていた下書きの持ち主。後から持った下書きは含まない。 */
export function draftsKeptByFileChoice(
  reference: DocumentReference,
): ReadonlySet<string> {
  const { encoded } = referenceIdentity(reference);
  return new Set(
    [...retainedRecoveryDrafts.values()]
      .filter(
        (draft) => draft.documentKey === encoded && draft.base?.fileChosen,
      )
      .map((draft) => draft.instanceId),
  );
}

/**
 * A successful Project/Workspace quiescence proves that every drainable
 * detached draft has either persisted or vetoed the boundary. Once it
 * succeeds, retained snapshots belong only to the old authority scope and
 * must not appear in a later workspace's recovery export.
 *
 * Live providers are intentionally preserved until React unmount cleanup.
 */
export function clearRetainedEditorRecoveryDraftsForScopeChange(): void {
  retainedRecoveryDrafts.clear();
}

export function collectEditorRecoveryDrafts(
  strict = false,
): EditorRecoveryDraft[] {
  const drafts: EditorRecoveryDraft[] = [];
  const liveDraftKeys = new Set<string>();
  for (const [documentKey, bucket] of recoveryDraftProviders) {
    for (const [instanceId, { provider }] of bucket.providers) {
      try {
        const draft = provider();
        if (!draft) continue;
        liveDraftKeys.add(`${documentKey}\u0000${instanceId}`);
        drafts.push({
          documentId: bucket.documentId,
          documentKey,
          instanceId,
          ...draft,
        });
      } catch (error) {
        if (strict) throw error;
        // One destroyed editor must not prevent recovery of the other drafts.
      }
    }
  }
  for (const [key, { base: _base, ...draft }] of retainedRecoveryDrafts) {
    if (!liveDraftKeys.has(key)) drafts.push(draft);
  }
  return drafts;
}

/** Explicit destructive path used only after user confirmation. */
export function discardAllRegisteredEditorDrafts(): void {
  for (const bucket of discardHandlers.values()) {
    for (const registered of bucket.handlers.values()) {
      registered.handler();
    }
  }
  retainedRecoveryDrafts.clear();
}

/**
 * Explicitly discard every mounted draft for one canonical document. External
 * reload uses this only after the user selected the disk version, so clearing
 * all split/linear instances of that exact file is intentional while unrelated
 * documents remain untouched. A draft retained from a closed editor is kept
 * when the next open of this document can offer it, which needs its base. A
 * draft without one comes from a screen that closed while it was reloading.
 * Returns the editor instances whose drafts are kept.
 */
export function discardRegisteredDocumentDrafts(
  reference: DocumentReference,
): ReadonlySet<string> {
  const { encoded } = referenceIdentity(reference);
  const bucket = discardHandlers.get(encoded);
  if (bucket) {
    for (const registered of [...bucket.handlers.values()]) {
      registered.handler();
    }
  }
  const kept = new Set<string>();
  const prefix = `${encoded}\u0000`;
  for (const [key, draft] of [...retainedRecoveryDrafts]) {
    if (!key.startsWith(prefix)) continue;
    if (draft.base) {
      draft.base.fileChosen = true;
      kept.add(draft.instanceId);
    } else retainedRecoveryDrafts.delete(key);
  }
  return kept;
}

export function _resetRetainedEditorRecoveryDraftsForTests(): void {
  retainedRecoveryDrafts.clear();
}

/**
 * Explicitly abandon the live draft displayed in one editor group.
 *
 * The group filter matters in split view: closing one copy must not cancel the
 * other pane's independent dirty instance for the same document.
 */
export function discardDocumentInGroup(
  documentId: string,
  groupIndex: number,
): void {
  for (const bucket of discardHandlers.values()) {
    if (bucket.documentId !== documentId) continue;
    for (const registered of bucket.handlers.values()) {
      if (registered.groupIndex === groupIndex) registered.handler();
    }
  }
}

/**
 * Fan out a successful local save to every peer instance except its origin.
 * `bodylessFrom` は本文を運ばない保存が渡す保存前の版。要約などの項目、題、年表の参加者、
 * 中央の題からの改名（Phase を開いていない時）、詳細欄の名前の保存が渡す（改名の波及の
 * 前に詳細欄の未保存を先に保存するので、名前の保存も渡せる。CodexDetailContent）。
 * その版を持つ未保存の受け手は、版だけを進める。本文を書いた保存には渡さない。
 * `comparedVersion` はこの保存が照合した版（`binding.loadedVersion` が書いた版）。Phase の
 * 保存が渡す。本文を受けない受け手は、手元の版がこれと同じ時だけ版を進める。
 */
export function announcePersistedBinding(
  documentKey: DocumentKey,
  originInstanceId: EditorInstanceId,
  binding: LoadedEditorBinding,
  persistedContent?: object,
  context?: PersistedPeerContext,
  bodylessFrom?: number,
  comparedVersion?: number,
): void {
  const bucket = persistedBindingHandlers.get(encodeDocumentKey(documentKey));
  if (!bucket) return;
  for (const [instanceId, handler] of bucket) {
    if (instanceId !== originInstanceId) {
      handler(
        binding,
        persistedContent,
        context,
        bodylessFrom,
        comparedVersion,
      );
    }
  }
}

/** その項目の保存の口を登録している editor。詳細欄は口を持たないので含まない。 */
export function registeredEditorInstances(nodeId: string): Set<string> {
  const instances = new Set<string>();
  for (const bucket of handlers.values()) {
    if (bucket.documentId !== nodeId) continue;
    for (const instanceId of bucket.handlers.keys()) instances.add(instanceId);
  }
  return instances;
}

/** Save every mounted editor for a raw entity id. No-op when none is open. */
export async function saveScene(nodeId: string): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const bucket of handlers.values()) {
    if (bucket.documentId !== nodeId) continue;
    for (const fn of bucket.handlers.values()) pending.push(fn());
  }
  await Promise.all(pending);
}

/** Save only instances that display the exact canonical document. */
export async function saveDocument(
  key: DocumentKey,
  canSaveBeforeInlineAi?: () => boolean,
  options?: SaveDocumentOptions,
): Promise<void> {
  const bucket = handlers.get(encodeDocumentKey(key));
  if (!bucket) return;
  if (!canSaveBeforeInlineAi) {
    await Promise.all([...bucket.handlers.values()].map((fn) => fn()));
    return;
  }
  const results = await Promise.allSettled(
    [...bucket.handlers.values()].map(async (fn) =>
      fn(canSaveBeforeInlineAi, options),
    ),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

/** 文書の前倒し保存。正常終了だけではなく、当回の各面の報告を照合する。 */
export async function saveDocumentAcrossSurfaces(
  key: DocumentKey,
): Promise<DocumentSaveAggregate> {
  const encoded = encodeDocumentKey(key);
  const bucket = handlers.get(encoded);
  const revision = bucket?.revision;
  const surfaces = [...(bucket?.handlers ?? [])];
  const dirty = () =>
    useEditorSessionStore.getState().dirtyEditorInstances[encoded];
  const initiallyDirty = dirty();
  const checks: { index: number; check: (version?: number) => boolean }[] = [];
  const completedBindings =
    surfaces.length > 1 ? new Set<LoadedEditorBinding>() : undefined;
  const project = getProjectRevision();
  const workspace = getWorkspaceBindingRevision();

  function blocked(): DocumentSaveAggregate | undefined {
    if (
      isExclusiveDocumentLeaseActive(key) ||
      isTimelapseReplacementFenceActiveForDocument(getCurrentProjectId(), key)
    ) {
      return { kind: "unsettled", reason: "exclusive" };
    }
    if (hasRetainedRecoveryDraftForDocument(key) || hasRetiringSave(key)) {
      return { kind: "unsettled", reason: "retired" };
    }
    for (const matches of loadingSurfaces) {
      if (matches(key)) return { kind: "unsettled", reason: "missing-surface" };
    }
    const live = handlers.get(encoded);
    if ((live?.handlers.size ?? 0) < surfaces.length) {
      return { kind: "unsettled", reason: "retired" };
    }
    if (
      live !== bucket ||
      live?.revision !== revision ||
      project !== getProjectRevision() ||
      workspace !== getWorkspaceBindingRevision() ||
      checks.some(({ check }) => !check())
    ) {
      return { kind: "unsettled", reason: "surface-changed" };
    }
    const instances = [
      ...(dirty() ?? []),
      ...(recoveryDraftProviders.get(encoded)?.providers.keys() ?? []),
      ...(persistedBindingHandlers.get(encoded)?.keys() ?? []),
    ];
    if (instances.some((id) => !live?.handlers.has(id))) {
      return { kind: "unsettled", reason: "missing-surface" };
    }
    if (
      hasExternalEditConflictForStateKey(encoded) ||
      (key.kind === "tree" && hasExternalEditConflictForStateKey(key.id))
    ) {
      return { kind: "unsettled", reason: "failed" };
    }
  }

  let refused = blocked();
  if (refused) return refused;
  const canSave = () => {
    refused ??= blocked();
    return !refused;
  };
  const pending = hasPendingOrFailedAutoSaveForDocument(key);
  const previous = currentDocumentMutationSettled(key);
  const results = await Promise.allSettled(
    surfaces.map(async ([, save], index) => {
      if (!canSave()) return;
      const reports: SaveAheadResult[] = [];
      await save(canSave, {
        prepare: true,
        report: (result) => reports.push(result),
        checkSurface: (check) => checks.push({ index, check }),
        completedBindings,
      });
      return reports.length === 1 ? reports[0] : undefined;
    }),
  );
  if (previous) await previous;
  refused ??= blocked();
  if (refused) return refused;

  const versions: (number | undefined)[] = [];
  let latestVersion: number | undefined;
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      return { kind: "unsettled", reason: "failed" };
    }
    const report = result.value;
    if (!report) return { kind: "unsettled", reason: "missing-surface" };
    if (report.kind === "unsettled") {
      return {
        kind: "unsettled",
        reason: report.reason === "changed" ? "surface-changed" : "failed",
      };
    }
    if (report.kind === "settled") {
      if (!Number.isSafeInteger(report.version) || report.version < 0) {
        return { kind: "unsettled", reason: "missing-surface" };
      }
      versions[index] = report.version;
      latestVersion = Math.max(latestVersion ?? 0, report.version);
    } else if (
      report.kind !== "unneeded" ||
      initiallyDirty?.has(surfaces[index][0])
    ) {
      return { kind: "unsettled", reason: "missing-surface" };
    }
  }
  // 保存した面は自分が確定した版、不要だった面は相手が確定した最新版と照合する。
  for (const { index, check } of checks) {
    if (!check(versions[index] ?? latestVersion)) {
      return { kind: "unsettled", reason: "surface-changed" };
    }
  }
  if (
    previous ||
    (pending && latestVersion === undefined) ||
    useEditorSessionStore.getState().isDocumentDirty(key) ||
    hasPendingOrFailedAutoSaveForDocument(key) ||
    hasPendingCoordinatedDocumentMutation(key)
  ) {
    return { kind: "unsettled", reason: "failed" };
  }
  return latestVersion === undefined
    ? { kind: "unneeded" }
    : { kind: "all-persisted" };
}

/** Save every mounted variant of one entity without crossing document kinds. */
export async function saveDocumentsForEntity(
  kind: DocumentKey["kind"],
  documentId: string,
): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const bucket of handlers.values()) {
    if (bucket.documentKind !== kind || bucket.documentId !== documentId) {
      continue;
    }
    for (const fn of bucket.handlers.values()) pending.push(fn());
  }
  await Promise.all(pending);
}

/** Save every mounted document of one kind in the current Project scope. */
export async function saveDocumentsForKind(
  kind: DocumentKey["kind"],
): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const bucket of handlers.values()) {
    if (bucket.documentKind !== kind) continue;
    for (const fn of bucket.handlers.values()) pending.push(fn());
  }
  await Promise.all(pending);
}

/**
 * Whether an editor that saveScene(nodeId) can flush is still dirty. Detail
 * fields that mark themselves dirty without a save handler are not counted.
 */
export function hasDirtyRegisteredEditor(
  nodeId: string,
  dirtyEditorInstances: Readonly<Record<string, ReadonlySet<string>>>,
): boolean {
  return [...handlers].some(
    ([encoded, bucket]) =>
      bucket.documentId === nodeId &&
      [...bucket.handlers.keys()].some((instanceId) =>
        dirtyEditorInstances[encoded]?.has(instanceId),
      ),
  );
}

/**
 * IDs of every node with a live, flushable editor (tab panes and mounted
 * linear blocks alike). Callers that need "flush all open editors so the DB
 * reflects unsaved edits" should iterate this — a tab list misses linear-mode
 * editors, which have no tab.
 */
export function registeredSaveHandlerIds(): string[] {
  return [...new Set([...handlers.values()].map((entry) => entry.documentId))];
}

/**
 * saveScene() の外部 flush 契約は「DB を live editor の状態に追いつかせる」
 * こと。編集が保存済み (clean) なら DB は既に追いついているので書かない。
 *
 * clean でも無条件に保存すると、saveSceneContent の OCC version が flush の
 * たびに bump され、propose 時点の base_version と必ず食い違う — 開いている
 * だけのシーンへの headless 自動適用 (autoApplyProse) が恒久 stale ブロック
 * になり、「clean な open シーンは自動反映 + live resync」の設計
 * (externalWriteFeed と同じポリシー) が死ぬ。dirty 情報を持つのは各エディタ
 * コンポーネントだけなので、登録側がこのゲートで包んで登録する。
 *
 * `isDirty` は呼び出し時点で評価する (登録時の値を閉じ込めない)。
 */
export function dirtyGatedSaveHandler(
  isDirty: () => boolean,
  save: () => Promise<void>,
): () => Promise<void> {
  const handler: SaveHandler = async (_, options) => {
    // 報告に対応しない面で、前倒しを無条件の直接保存に置き換えない。
    if ((options?.prepare && options.report) || !isDirty()) return;
    await save();
  };
  return handler;
}
