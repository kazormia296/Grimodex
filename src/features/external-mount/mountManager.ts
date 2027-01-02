import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { IpcInvokeError } from "@/lib/tauri";
import { announce } from "@/lib/a11y/announcer";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { compareInstantValues } from "@/lib/time";
import { countSceneBodyCharsFromJson } from "@/features/editor/charCountForBody";
import {
  getProjectSetting,
  recordProjectSettingChange,
  setProjectSetting,
} from "@/features/settings/api";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  createNode,
  deleteNode,
  listAllNodes,
  loadSceneContent,
  loadSceneContents,
  saveSceneContent,
  updateNode,
  type TreeNodeLite,
} from "@/features/tree/api";
import { recordChangeEvent } from "@/features/timelapse/recorder";
import { rebaselineScenesAtTail } from "@/features/timelapse/rebaseline";
import { useTreeStore } from "@/features/tree/treeStore";
import { generateNKeysBetween } from "@/features/tree/fractionalIndex";
import { scheduleCommittedSceneIndex } from "@/features/semantic-search/sceneIndexAfterSave";
import { useChatStore } from "@/features/chat/chatStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { discardBeatEdits } from "@/features/editor/beat/unplacedBeatLoad";
import {
  reloadLoadedEditorStickies,
  settleEditorStickyMutations,
} from "@/features/editor/stickies/editorStickyStore";
import { treeStickyKeys } from "@/features/editor/stickies/ownerStickyMemory";
import { useTabStore } from "@/features/editor/tabStore";
import { getPersistedActiveSceneId } from "@/features/editor/tabPersistence";
import {
  discardRegisteredDocumentDrafts,
  draftsKeptByFileChoice,
  hasRetainedRecoveryDraftForDocument,
} from "@/features/editor/editorSaveRegistry";
import {
  acquireExclusiveDocumentMutationLease,
  awaitCoordinatedDocumentMutationsForDocuments,
  hasPendingCoordinatedDocumentMutation,
  runExclusiveDocumentMutation,
} from "@/features/editor/document/documentSaveCoordinator";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  awaitPendingSceneContentWrite,
  awaitPendingSceneWriteStrict,
} from "@/features/tree/pendingSceneWrites";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
import {
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  schedulePreexistingParticipantMutation,
  waitForQuiescenceMutationAdmission,
} from "@/application/lifecycle/quiescenceLease";
import {
  discardOpenAutoSavesForDocument,
  flushAutoSavesForEntity,
  hasPendingOrFailedAutoSaveForDocument,
} from "@/hooks/useAutoSave";
import * as mountApi from "./api";
import { hasReloadConflict, useExternalRootStore } from "./externalRootStore";
import { markdownToPmJson, pmJsonToMarkdown } from "./markdownBridge";
import { isStrictLineBreaks } from "./fileBackedEditorExtensions";
import { contentHash } from "./contentHash";
import {
  basename,
  buildMountFolderUri,
  buildSourceUri,
  dirname,
  parseSourceUri,
  titleFromFilename,
} from "./sourceUri";
import type { ExternalRoot, FileEvent, ScanResult, ScannedFile } from "./types";
import { EXTERNAL_ROOTS_KEY } from "./types";
import {
  cancelWriteBack,
  flushWriteBacksForScenes,
  forgetDiscardedWriteBack,
  hasDiscardedWriteBack,
  hasPendingWriteBack,
  scheduleWriteBack,
} from "./writeBack";
import { writeRevision } from "@/features/revision/api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import {
  acceptDiskContent,
  beginDiskScan,
  forgetDiskContents,
  hasDiskContent,
  isKnownDiskContent,
  moveDiskContent,
  rememberDiskContent,
} from "./diskContentBaseline";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import { scheduleBodyMentionScan } from "@/features/editor/persistSceneBody";
import { publishExternalDocumentReload } from "@/lib/externalDocumentReloadRegistry";
import { runTreeTopologyMutation } from "@/application/tree/treeTopologyMutationRegistry";
import { withExternalTreeRefresh } from "@/application/tree/deleteTreeSubtree";

const RENAME_WINDOW_MS = 5000;
const REMOVE_PREFLIGHT_MS = 10_000;

interface RecentDelete {
  rootId: string;
  relPath: string;
  contentHash: string;
  at: number;
}

const recentDeletes: RecentDelete[] = [];

interface PendingArchive {
  rootId: string;
  relPath: string;
  batch: { held: boolean };
  timer: ReturnType<typeof setTimeout>;
}

const pendingArchives: PendingArchive[] = [];
interface TrackedFileEvent {
  readonly keys: ReadonlySet<string>;
  readonly isAuthorityCurrent: MountAuthorityGuard;
  readonly observedDuringNarrativeSnapshot: boolean;
  admitted: boolean;
  permitUnderQuiescence: boolean;
  readonly permitSignal: Promise<void>;
  readonly grantQuiescencePermit: () => void;
}

function createTrackedFileEvent(
  keys: ReadonlySet<string>,
  isAuthorityCurrent: MountAuthorityGuard,
  observedDuringNarrativeSnapshot: boolean,
): TrackedFileEvent {
  let resolvePermit!: () => void;
  let permitGranted = false;
  const permitSignal = new Promise<void>((resolve) => {
    resolvePermit = resolve;
  });
  const tracked: TrackedFileEvent = {
    keys,
    isAuthorityCurrent,
    observedDuringNarrativeSnapshot,
    admitted: false,
    permitUnderQuiescence: false,
    permitSignal,
    grantQuiescencePermit: () => {
      if (permitGranted) return;
      permitGranted = true;
      tracked.permitUnderQuiescence = true;
      resolvePermit();
    },
  };
  return tracked;
}

const activeFileEvents = new Map<Promise<void>, TrackedFileEvent>();
const fileEventRootChains = new Map<string, Promise<void>>();
interface FailedFileEvent {
  readonly error: unknown;
  readonly revision: number;
  readonly isAuthorityCurrent: MountAuthorityGuard;
}

const failedFileEvents = new Map<string, FailedFileEvent>();
let fileEventFailureRevision = 0;
const MAX_FILE_EVENT_DRAIN_ROUNDS = 50;

function rootFileEventChainKey(rootId: string, authorityToken: number): string {
  return `${rootId}\u0000${authorityToken}`;
}

function beginRootFileEvent<T>(
  rootId: string,
  authorityToken: number,
  operation: () => Promise<T>,
): Promise<T> {
  const chainKey = rootFileEventChainKey(rootId, authorityToken);
  const previous = fileEventRootChains.get(chainKey);
  return previous ? previous.then(operation) : operation();
}

function extendRootFileEventChain(
  rootId: string,
  authorityToken: number,
  completedTask: Promise<unknown>,
): void {
  const chainKey = rootFileEventChainKey(rootId, authorityToken);
  const tail = completedTask.then(
    () => undefined,
    () => undefined,
  );
  fileEventRootChains.set(chainKey, tail);
  void tail.finally(() => {
    if (fileEventRootChains.get(chainKey) === tail) {
      fileEventRootChains.delete(chainKey);
    }
  });
}

/** 保管行の再確認から書込みの終了までを、同じフォルダの監視・解除と直列にする。 */
export function runInMountOrder<T>(
  rootId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const token = mountAuthorityToken;
  const task = beginRootFileEvent(rootId, token, async () => {
    if (token !== mountAuthorityToken)
      throw new ExternalMountAuthoritySupersededError();
    return operation();
  });
  extendRootFileEventChain(rootId, token, task);
  return task;
}

function externalPathKey(rootId: string, relPath: string): string {
  return `${rootId}\u0000${relPath}`;
}

function externalRootWideKey(rootId: string): string {
  return `${rootId}\u0000\u0000`;
}

function rootWideKeyForPathKey(pathKey: string): string {
  const separator = pathKey.indexOf("\u0000");
  return externalRootWideKey(pathKey.slice(0, separator));
}

function keysAffectTargets(
  keys: ReadonlySet<string>,
  targets: ReadonlySet<string>,
): boolean {
  for (const key of keys) {
    if (targets.has(key)) return true;
    const keySeparator = key.indexOf("\u0000");
    const keyRootId = key.slice(0, keySeparator);
    const keyRelPath = key.slice(keySeparator + 1);
    for (const target of targets) {
      if (rootWideKeyForPathKey(target) !== externalRootWideKey(keyRootId)) {
        continue;
      }
      if (key === externalRootWideKey(keyRootId)) return true;
      const targetRelPath = target.slice(target.indexOf("\u0000") + 1);
      if (
        targetRelPath === ".mount" ||
        keyRelPath.startsWith(`${targetRelPath.replace(/\/+$/, "")}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function sourceUriPathKey(sourceUri: string): string | null {
  const parsed = parseSourceUri(sourceUri);
  return parsed ? externalPathKey(parsed.rootId, parsed.relPath) : null;
}

export function hasExternalMountReloadConflictForScene(
  sceneId: string,
): boolean {
  return useExternalRootStore
    .getState()
    .conflicts.some((conflict) => conflict.sceneId === sceneId);
}

function eventPathKeys(event: FileEvent): ReadonlySet<string> {
  const keys = new Set([externalPathKey(event.rootId, event.relPath)]);
  if (event.oldRelPath) {
    keys.add(externalPathKey(event.rootId, event.oldRelPath));
  }
  return keys;
}

function recordFileEventFailure(
  keys: ReadonlySet<string>,
  error: unknown,
  isAuthorityCurrent: MountAuthorityGuard,
): void {
  if (!isAuthorityCurrent()) return;
  fileEventFailureRevision += 1;
  const failure = {
    error,
    revision: fileEventFailureRevision,
    isAuthorityCurrent,
  };
  for (const key of keys) failedFileEvents.set(key, failure);
}

function clearFileEventFailures(
  keys: ReadonlySet<string>,
  throughRevision = Number.POSITIVE_INFINITY,
): void {
  for (const key of keys) {
    const failure = failedFileEvents.get(key);
    if (failure && failure.revision <= throughRevision) {
      failedFileEvents.delete(key);
    }
  }
}

function clearFileEventFailuresForRoot(
  rootId: string,
  throughRevision = Number.POSITIVE_INFINITY,
): void {
  const prefix = `${rootId}\u0000`;
  for (const [key, failure] of failedFileEvents) {
    if (key.startsWith(prefix) && failure.revision <= throughRevision) {
      failedFileEvents.delete(key);
    }
  }
}

function cancelPendingArchive(rootId: string, relPath: string): void {
  const idx = pendingArchives.findIndex(
    (p) => p.rootId === rootId && p.relPath === relPath,
  );
  if (idx === -1) return;
  clearTimeout(pendingArchives[idx].timer);
  pendingArchives.splice(idx, 1);
}

/** @internal test helper */
export function _resetPendingArchives(): void {
  for (const p of pendingArchives) clearTimeout(p.timer);
  pendingArchives.length = 0;
}

export interface ExternalMountSourceExpectation {
  readonly sourceUri: string;
  /** Omit during preflight when the DB may legitimately be ahead of write-back. */
  readonly content?: string;
}

async function verifyExternalMountSourcesOnDisk(
  targets: ReadonlySet<string>,
  expectations: readonly ExternalMountSourceExpectation[],
): Promise<void> {
  const expectedByUri = new Map<string, ExternalMountSourceExpectation>();
  for (const expectation of expectations) {
    if (expectedByUri.has(expectation.sourceUri)) {
      throw new Error(
        `Multiple persisted Scenes share an external source: ${expectation.sourceUri}`,
      );
    }
    expectedByUri.set(expectation.sourceUri, expectation);
  }
  const targetsByRoot = new Map<
    string,
    Array<{ key: string; relPath: string }>
  >();
  for (const key of targets) {
    const separator = key.indexOf("\u0000");
    const rootId = key.slice(0, separator);
    const relPath = key.slice(separator + 1);
    targetsByRoot.set(rootId, [
      ...(targetsByRoot.get(rootId) ?? []),
      { key, relPath },
    ]);
  }

  for (const [rootId, rootTargets] of targetsByRoot) {
    const scan = await mountApi.scanMount(rootId);
    const filesByPath = new Map(scan.files.map((file) => [file.relPath, file]));
    const directoryPaths = new Set(scan.dirs.map((dir) => dir.relPath));
    for (const target of rootTargets) {
      const sourceUri = buildSourceUri(rootId, target.relPath);
      const expectation = expectedByUri.get(sourceUri);
      if (expectation) {
        const file = filesByPath.get(target.relPath);
        if (!file) throw new Error(`External source is missing: ${sourceUri}`);
        if (expectation.content === undefined) continue;
        const [diskHash, persistedHash] = await Promise.all([
          hashForDiskContent(file.content),
          hashForNode({ content: expectation.content }),
        ]);
        if (!persistedHash || diskHash !== persistedHash) {
          throw new Error(
            `External source differs from its persisted Scene: ${sourceUri}`,
          );
        }
        continue;
      }

      if (target.relPath === ".mount") {
        for (const file of scan.files) {
          if (!expectedByUri.has(buildSourceUri(rootId, file.relPath))) {
            throw new Error(
              `External mount contains an unpersisted source: ${file.relPath}`,
            );
          }
        }
        continue;
      }
      if (!directoryPaths.has(target.relPath)) {
        throw new Error(`External source path is missing: ${sourceUri}`);
      }
      const descendantPrefix = `${target.relPath.replace(/\/+$/, "")}/`;
      for (const file of scan.files) {
        if (
          file.relPath.startsWith(descendantPrefix) &&
          !expectedByUri.has(buildSourceUri(rootId, file.relPath))
        ) {
          throw new Error(
            `External folder contains an unpersisted source: ${file.relPath}`,
          );
        }
      }
    }
  }
}

/** Wait for pre-existing watcher work touching the selected source files. */
export async function settleExternalMountMutationsForSourceUris(
  sourceUris: readonly string[],
  expectations?: readonly ExternalMountSourceExpectation[],
): Promise<void> {
  const targets = new Set<string>();
  for (const sourceUri of sourceUris) {
    const key = sourceUriPathKey(sourceUri);
    if (!key) throw new Error(`External source URI is invalid: ${sourceUri}`);
    targets.add(key);
  }
  if (targets.size === 0) return;
  const targetRoots = new Set(
    [...targets].map((target) => rootWideKeyForPathKey(target)),
  );

  for (let round = 0; round < MAX_FILE_EVENT_DRAIN_ROUNDS; round += 1) {
    const active = [...activeFileEvents.entries()]
      .filter(([, tracked]) => tracked.isAuthorityCurrent())
      .map(([task, tracked], index) => ({
        task,
        tracked,
        index,
        affectsTargets: keysAffectTargets(tracked.keys, targets),
        roots: new Set(
          [...tracked.keys].map((key) => rootWideKeyForPathKey(key)),
        ),
      }));
    const lastMatchingIndexByRoot = new Map<string, number>();
    for (const entry of active) {
      if (!entry.affectsTargets) continue;
      for (const root of entry.roots) {
        if (targetRoots.has(root))
          lastMatchingIndexByRoot.set(root, entry.index);
      }
    }
    const pending = active.filter((entry) =>
      [...entry.roots].some(
        (root) =>
          targetRoots.has(root) &&
          entry.index <= (lastMatchingIndexByRoot.get(root) ?? -1),
      ),
    );
    if (pending.length > 0) {
      if (
        pending.some(
          ({ tracked, affectsTargets }) =>
            affectsTargets && tracked.observedDuringNarrativeSnapshot,
        )
      ) {
        throw new Error(
          "An external source changed during narrative snapshot creation",
        );
      }
      for (const { tracked } of pending) {
        tracked.grantQuiescencePermit();
      }
      const failures = (
        await Promise.all(
          pending.map(async ({ task, tracked, affectsTargets }) => {
            try {
              await task;
              return undefined;
            } catch (error) {
              return affectsTargets && tracked.isAuthorityCurrent()
                ? error
                : undefined;
            }
          }),
        )
      ).filter((error) => error !== undefined);
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          "One or more external source mutations failed",
        );
      }
      continue;
    }

    const stickyFailures = [
      ...new Set(
        [...failedFileEvents.entries()]
          .filter(
            ([key, failure]) =>
              failure.isAuthorityCurrent() &&
              keysAffectTargets(new Set([key]), targets),
          )
          .map(([, failure]) => failure),
      ),
    ];
    if (stickyFailures.length > 0) {
      throw new AggregateError(
        stickyFailures.map((failure) => failure.error),
        "One or more external source mutations previously failed",
      );
    }

    const archivePending = pendingArchives.some((archive) =>
      keysAffectTargets(
        new Set([externalPathKey(archive.rootId, archive.relPath)]),
        targets,
      ),
    );
    if (archivePending) {
      throw new Error(
        "An external source removal is still inside the rename window",
      );
    }

    const hasUnresolvedConflict = useExternalRootStore
      .getState()
      .conflicts.some((conflict) =>
        keysAffectTargets(
          new Set([externalPathKey(conflict.rootId, conflict.relPath)]),
          targets,
        ),
      );
    if (hasUnresolvedConflict) {
      throw new Error("An external source has an unresolved conflict");
    }
    if (expectations) {
      await verifyExternalMountSourcesOnDisk(targets, expectations);
    }
    return;
  }

  throw new Error("External source mutations did not reach quiescence");
}

/** @internal test helper */
export function _resetRecentDeletes(): void {
  recentDeletes.length = 0;
}

export async function loadRootsFromSettings(
  projectId = getCurrentProjectId(),
): Promise<ExternalRoot[]> {
  const raw = await getProjectSetting(projectId, EXTERNAL_ROOTS_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as ExternalRoot[];
  } catch {
    return [];
  }
}

export async function saveRootsToSettings(
  roots: ExternalRoot[],
  projectId = getCurrentProjectId(),
): Promise<void> {
  await setProjectSetting(projectId, EXTERNAL_ROOTS_KEY, JSON.stringify(roots));
}

// Boot fires this 2x (App.tsx StrictMode double-effect) plus 1x from
// reloadProjectData during loadProject. All three race past the
// `previous = []` snapshot, skip the unregister loop, and collide at
// registerMount with "overlaps with existing root: <self>". Dedup
// concurrent calls for the same project; chain across projects so a
// rapid switch still re-inits after the prior project's init drains.
interface ExternalMountInitializationScope {
  projectId: string;
  workspaceOpenRevision: number | undefined;
  workspacePath: string | null;
  authorityToken: number;
  previousRoots: ExternalRoot[];
}

class ExternalMountAuthoritySupersededError extends Error {
  constructor() {
    super("External mount authority was superseded");
    this.name = "ExternalMountAuthoritySupersededError";
  }
}

type MountAuthorityGuard = () => boolean;

let mountAuthorityToken = 0;
const rootAuthorityTokens = new Map<string, number>();

interface CapturedMountAuthority {
  projectId: string;
  token: number;
  workspaceOpenRevision: number | undefined;
  isCurrent: MountAuthorityGuard;
}

function assertMountAuthorityCurrent(isCurrent: MountAuthorityGuard): void {
  if (!isCurrent()) throw new ExternalMountAuthoritySupersededError();
}

function captureMountAuthority(rootId?: string): CapturedMountAuthority | null {
  const projectId = getCurrentProjectId();
  const token = mountAuthorityToken;
  const workspace = getCurrentWorkspaceIdentity();
  if (
    rootId !== undefined &&
    token !== 0 &&
    rootAuthorityTokens.get(rootId) !== token
  ) {
    return null;
  }
  const isCurrent = () => {
    if (token !== mountAuthorityToken || getCurrentProjectId() !== projectId) {
      return false;
    }
    if (
      rootId !== undefined &&
      token !== 0 &&
      rootAuthorityTokens.get(rootId) !== token
    ) {
      return false;
    }
    const currentWorkspace = getCurrentWorkspaceIdentity();
    return workspace === null
      ? currentWorkspace === null
      : currentWorkspace?.path === workspace.path &&
          currentWorkspace.openRevision === workspace.openRevision;
  };
  return {
    projectId,
    token,
    workspaceOpenRevision: workspace?.openRevision,
    isCurrent,
  };
}

/** @internal test helper */
export function _resetMountAuthorityForTests(): void {
  mountAuthorityToken = 0;
  pendingReplacements.clear();
  rootAuthorityTokens.clear();
  inFlightInit = null;
  _resetPendingArchives();
  recentDeletes.length = 0;
  activeFileEvents.clear();
  fileEventRootChains.clear();
  failedFileEvents.clear();
  fileEventFailureRevision = 0;
}

let inFlightInit: {
  scope: ExternalMountInitializationScope;
  promise: Promise<void>;
} | null = null;

export interface InitializeExternalMountsOptions {
  projectId?: string;
  workspaceOpenRevision?: number;
}

export async function initializeExternalMounts(
  options: InitializeExternalMountsOptions = {},
): Promise<void> {
  const projectId = options.projectId ?? getCurrentProjectId();
  const currentWorkspace = getCurrentWorkspaceIdentity();
  const workspaceOpenRevision =
    options.workspaceOpenRevision ?? currentWorkspace?.openRevision;
  const desiredScope = {
    projectId,
    workspaceOpenRevision,
    workspacePath:
      currentWorkspace !== null &&
      currentWorkspace.openRevision === workspaceOpenRevision
        ? currentWorkspace.path
        : null,
  };
  if (
    inFlightInit &&
    inFlightInit.scope.projectId === desiredScope.projectId &&
    inFlightInit.scope.workspaceOpenRevision ===
      desiredScope.workspaceOpenRevision &&
    inFlightInit.scope.workspacePath === desiredScope.workspacePath
  ) {
    return inFlightInit.promise;
  }
  const scope: ExternalMountInitializationScope = {
    ...desiredScope,
    authorityToken: ++mountAuthorityToken,
    previousRoots: useExternalRootStore.getState().roots,
  };
  // A newly accepted scope synchronously revokes every watcher callback and
  // delayed archive owned by the prior Workspace before either init resumes.
  _resetPendingArchives();
  recentDeletes.length = 0;
  pendingReplacements.clear();
  rootAuthorityTokens.clear();
  useExternalRootStore.setState({
    roots: [],
    missingRoots: [],
    isInitialized: false,
    conflicts: [],
    mutedWrites: [],
  });
  const previousInit = inFlightInit?.promise;
  const entry: {
    scope: ExternalMountInitializationScope;
    promise: Promise<void>;
  } = {
    scope,
    promise: Promise.resolve(),
  };
  entry.promise = (async () => {
    if (previousInit) await previousInit.catch(() => {});
    try {
      await withExternalTreeRefresh(() => doInitializeExternalMounts(scope));
    } finally {
      if (inFlightInit === entry) inFlightInit = null;
    }
  })();
  inFlightInit = entry;
  return entry.promise;
}

async function doInitializeExternalMounts(
  scope: ExternalMountInitializationScope,
): Promise<void> {
  const { projectId } = scope;
  const isCurrent = () => isInitializationMutationScopeCurrent(scope);
  const previous = scope.previousRoots;
  forgetDiskContents();
  for (const root of previous) {
    assertMountAuthorityCurrent(isCurrent);
    try {
      await mountApi.unregisterMount(root.id);
      assertMountAuthorityCurrent(isCurrent);
    } catch (err) {
      if (err instanceof ExternalMountAuthoritySupersededError) throw err;
      // ignore stale watchers
    }
  }

  const missing: ExternalRoot[] = [];
  const replacedTitles: string[] = [];
  let treeMayHaveChanged = false;
  try {
    assertMountAuthorityCurrent(isCurrent);
    const roots = await loadRootsFromSettings(projectId);
    assertMountAuthorityCurrent(isCurrent);
    useExternalRootStore.getState().setRoots(roots);
    for (const root of roots) {
      // Reconciliation may create, update, restore, or archive Tree rows.
      // Conservatively refresh once after all roots instead of trying to infer
      // whether every individual disk comparison was a no-op.
      treeMayHaveChanged = true;
      assertMountAuthorityCurrent(isCurrent);
      let scan: ScanResult;
      try {
        beginDiskScan();
        scan = await mountApi.registerMount(root.id, root.path, root.label);
        if (!isCurrent()) {
          try {
            await mountApi.unregisterMount(root.id);
          } catch {
            // Best effort: the target scope will establish its own watchers.
          }
          throw new ExternalMountAuthoritySupersededError();
        }
        rootAuthorityTokens.set(root.id, scope.authorityToken);
      } catch (err) {
        if (err instanceof ExternalMountAuthoritySupersededError) throw err;
        debugLog.error(
          "ExternalMount",
          `register failed: ${root.path}`,
          errorDetail(err),
        );
        missing.push(root);
        continue;
      }
      try {
        await reconcileRoot(root, scan, projectId, isCurrent, replacedTitles);
      } catch (err) {
        if (err instanceof ExternalMountAuthoritySupersededError) throw err;
        debugLog.error(
          "ExternalMount",
          `reconcile failed: ${root.label}`,
          errorDetail(err),
        );
        toast.error(
          i18next.t("externalMount.toast.reconcileFailed", {
            label: root.label,
          }),
        );
      }
    }
  } catch (err) {
    // loadRootsFromSettings が失敗しても unscoped boot
    // の UI 初期化を永久に止めないよう、下の finally で最終 tree reload と
    // mountInitialized の判定まで進める。tab restore は tree hydration と
    // project/workspace authority を別途証明できた場合だけ実行する。
    if (!(err instanceof ExternalMountAuthoritySupersededError)) {
      debugLog.error("ExternalMount", "initialize failed", errorDetail(err));
    }
  } finally {
    await finalizeExternalMountInitialization(
      scope,
      missing,
      treeMayHaveChanged,
    );
    if (isCurrent()) announceReplacedScenes(replacedTitles);
  }
}

async function finalizeExternalMountInitialization(
  scope: ExternalMountInitializationScope,
  missing: ExternalRoot[],
  treeMayHaveChanged: boolean,
): Promise<void> {
  if (!isInitializationMutationScopeCurrent(scope)) return;
  const { projectId, workspaceOpenRevision } = scope;
  useExternalRootStore.getState().setMissingRoots(missing);
  // The final tree hydration and tab restore form one project/workspace
  // authority boundary. React mount timing must not decide which node IDs
  // are valid for persisted tabs.
  const hydratedTree = useTreeStore.getState();
  let treeHydrated =
    !treeMayHaveChanged &&
    hydratedTree.projectId === projectId &&
    hydratedTree.hydratedProjectId === projectId &&
    hydratedTree.hydratedWorkspaceOpenRevision ===
      (workspaceOpenRevision ?? null);
  if (!treeHydrated) {
    try {
      await useTreeStore
        .getState()
        .reloadTreeOrThrow(projectId, workspaceOpenRevision);
      treeHydrated = true;
    } catch (err) {
      debugLog.error("ExternalMount", "loadTree failed", errorDetail(err));
    }
  }
  const scopeCurrent = treeHydrated && isInitializationScopeCurrent(scope);
  // Legacy/unscoped boot has no revision proof, but must still release the
  // mount UI even on failure. Explicit lifecycle work may publish this
  // global flag only while its captured Project/Workspace is still current.
  if (workspaceOpenRevision === undefined || scopeCurrent) {
    useExternalRootStore.getState().setInitialized(true);
  }
  if (!scopeCurrent) return;

  const treeState = useTreeStore.getState();
  const validNodeIds = new Set<string>();
  for (const node of treeState.nodes) {
    if (node.nodeType === "scene" || node.nodeType === "note") {
      validNodeIds.add(node.id);
    }
  }
  const applied = await useTabStore
    .getState()
    .loadTabState(projectId, validNodeIds, (snapshot) => {
      if (!isInitializationScopeCurrent(scope)) return false;
      const restoredSceneId = getPersistedActiveSceneId(snapshot);
      if (restoredSceneId && validNodeIds.has(restoredSceneId)) {
        useTreeStore.getState().setActiveScene(restoredSceneId);
      }
      return isInitializationScopeCurrent(scope);
    });
  if (applied && isInitializationScopeCurrent(scope)) {
    useTabStore.getState().initAutoSave(projectId);
  }
}

function isInitializationMutationScopeCurrent(
  scope: ExternalMountInitializationScope,
): boolean {
  if (
    scope.authorityToken !== mountAuthorityToken ||
    getCurrentProjectId() !== scope.projectId
  ) {
    return false;
  }
  const currentWorkspace = getCurrentWorkspaceIdentity();
  if (scope.workspaceOpenRevision === undefined) {
    return currentWorkspace === null;
  }
  if (scope.workspacePath !== null) {
    return (
      currentWorkspace?.path === scope.workspacePath &&
      currentWorkspace.openRevision === scope.workspaceOpenRevision
    );
  }
  return (
    currentWorkspace === null ||
    currentWorkspace.openRevision === scope.workspaceOpenRevision
  );
}

function isInitializationScopeCurrent(
  scope: ExternalMountInitializationScope,
): boolean {
  if (
    !isInitializationMutationScopeCurrent(scope) ||
    scope.workspaceOpenRevision === undefined
  ) {
    return false;
  }
  const treeState = useTreeStore.getState();
  if (
    treeState.projectId !== scope.projectId ||
    treeState.hydratedProjectId !== scope.projectId ||
    treeState.hydratedWorkspaceOpenRevision !== scope.workspaceOpenRevision
  ) {
    return false;
  }
  const currentWorkspace = getCurrentWorkspaceIdentity();
  if (scope.workspacePath !== null) {
    return (
      currentWorkspace?.path === scope.workspacePath &&
      currentWorkspace.openRevision === scope.workspaceOpenRevision
    );
  }
  return (
    currentWorkspace === null ||
    currentWorkspace.openRevision === scope.workspaceOpenRevision
  );
}

export async function addExternalMount(
  path: string,
  label?: string,
): Promise<void> {
  return runTreeTopologyMutation(() =>
    withExternalTreeRefresh(() => addExternalMountWithAuthority(path, label)),
  );
}

async function addExternalMountWithAuthority(
  path: string,
  label?: string,
): Promise<void> {
  const authority = captureMountAuthority();
  if (!authority) return;
  const { projectId, isCurrent } = authority;
  const id = crypto.randomUUID();
  const resolvedLabel = label ?? basename(path);
  const root: ExternalRoot = { id, path, label: resolvedLabel };
  beginDiskScan();
  const scan = await mountApi.registerMount(id, path, resolvedLabel);
  if (!isCurrent()) {
    try {
      await mountApi.unregisterMount(id);
    } catch {
      // Best-effort cleanup of the watcher created for a superseded scope.
    }
    return;
  }
  assertMountAuthorityCurrent(isCurrent);
  rootAuthorityTokens.set(id, authority.token);
  const roots = [...(await loadRootsFromSettings(projectId)), root];
  assertMountAuthorityCurrent(isCurrent);
  await saveRootsToSettings(roots, projectId);
  assertMountAuthorityCurrent(isCurrent);
  useExternalRootStore.getState().addRoot(root);
  await reconcileRoot(root, scan, projectId, isCurrent);
  assertMountAuthorityCurrent(isCurrent);
  await useTreeStore
    .getState()
    .loadTree(projectId, authority.workspaceOpenRevision);
  assertMountAuthorityCurrent(isCurrent);
  toast.success(
    i18next.t("externalMount.toast.mounted", { label: resolvedLabel }),
  );
}

export async function removeExternalMount(rootId: string): Promise<void> {
  return runTreeTopologyMutation(() =>
    withExternalTreeRefresh(() => removeExternalMountWithAuthority(rootId)),
  );
}

function hasMountConflict(rootId: string, documents: DocumentKey[]): boolean {
  return (
    useExternalRootStore
      .getState()
      .conflicts.some((c) => c.rootId === rootId) ||
    documents.some(({ id }) => hasExternalEditConflictForId(id))
  );
}

async function prepareMountRemoval(
  rootId: string,
  { projectId, token, isCurrent }: CapturedMountAuthority,
  missing: boolean,
) {
  const chainKey = rootFileEventChainKey(rootId, token);
  const prefix = rootPrefix(rootId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Mount removal timed out")),
      REMOVE_PREFLIGHT_MS,
    );
  });
  // 待ち時間は全体で共有し、期限後に決着した保存から次の処理を始めない。
  const wait = <T>(task: Promise<T>) => Promise.race([task, timeout]);
  const waitForEvents = async () => {
    let pending = fileEventRootChains.get(chainKey);
    while (pending) {
      await wait(pending);
      assertMountAuthorityCurrent(isCurrent);
      pending = fileEventRootChains.get(chainKey);
    }
    // 待ち列は次の通知を受け付けるため、処理結果は別に記録される。
    for (const [key, failure] of failedFileEvents) {
      if (key.startsWith(`${rootId}\u0000`) && failure.isAuthorityCurrent()) {
        throw failure.error;
      }
    }
  };
  const readTargets = async () => {
    await waitForEvents();
    assertMountAuthorityCurrent(isCurrent);
    const nodes = (await wait(listAllNodes(projectId))).filter((node) =>
      node.sourceUri?.startsWith(prefix),
    );
    const documents: DocumentKey[] = nodes
      .filter((node) => node.nodeType === "scene")
      .map(({ id }) => ({ kind: "tree", id, storage: "file" }));
    return { nodes, documents };
  };
  try {
    if (inFlightInit) await wait(inFlightInit.promise);
    const { documents } = await readTargets();
    assertMountAuthorityCurrent(isCurrent);
    const sceneIds = documents.map(({ id }) => id);
    if (hasMountConflict(rootId, documents)) return null;
    try {
      await wait(awaitCoordinatedDocumentMutationsForDocuments(documents));
      assertMountAuthorityCurrent(isCurrent);
      await wait(
        Promise.all(
          documents.map((key) => settleEditorStickyMutations(projectId, key)),
        ),
      );
      assertMountAuthorityCurrent(isCurrent);
      if (hasMountConflict(rootId, documents)) return null;
      await wait(
        Promise.all(sceneIds.map((id) => flushAutoSavesForEntity("tree", id))),
      );
      assertMountAuthorityCurrent(isCurrent);
      await wait(Promise.all(sceneIds.map(awaitPendingSceneWriteStrict)));
      // 自動保存の間に届いた外部変更も、書き出し前に競合かどうか確かめる。
      await waitForEvents();
      assertMountAuthorityCurrent(isCurrent);
      if (hasMountConflict(rootId, documents)) return null;
      // 登録できていないフォルダへは書き出さず、DB への保存までを待つ。
      if (!missing) await wait(flushWriteBacksForScenes(sceneIds));
    } catch {
      assertMountAuthorityCurrent(isCurrent);
      return null;
    }
    // 保存中に監視から加わった行と、書き出し後の同期時刻を含める。
    return await readTargets();
  } finally {
    clearTimeout(timer);
  }
}

async function removeExternalMountWithAuthority(rootId: string): Promise<void> {
  // 起動時に登録できなかった root には監視の世代がない。解除だけ作品と作業場で判定する。
  const missing = useExternalRootStore
    .getState()
    .missingRoots.some((r) => r.id === rootId);
  const authority = captureMountAuthority(missing ? undefined : rootId);
  if (!authority) throw new ExternalMountAuthoritySupersededError();
  const { token, isCurrent } = authority;
  const ready = await prepareMountRemoval(rootId, authority, missing);
  assertMountAuthorityCurrent(isCurrent);
  // 登録できていないフォルダは書き出せないので、DB への保存だけを条件にする。
  const hasDraft = missing ? hasUnsavedSceneEdit : hasLocalSceneDraft;
  if (
    !ready ||
    hasMountConflict(rootId, ready.documents) ||
    ready.documents.some(
      (key) => hasDraft(key.id) || hasPendingCoordinatedDocumentMutation(key),
    )
  ) {
    toast.error(i18next.t("externalMount.toast.unsavedScenes"));
    return;
  }
  if (fileEventRootChains.has(rootFileEventChainKey(rootId, token))) {
    throw new Error("External mount is busy");
  }
  const leases = ready.documents.map(acquireExclusiveDocumentMutationLease);
  try {
    // 監視の停止中に届いた通知も、同じフォルダの解除が終わってから判定する。
    const removal = detachMount(rootId, ready.nodes, authority, missing);
    extendRootFileEventChain(rootId, token, removal);
    await removal;
  } finally {
    for (const lease of leases) lease.release();
  }
}

async function detachMount(
  rootId: string,
  nodes: TreeNodeLite[],
  { projectId, workspaceOpenRevision, isCurrent }: CapturedMountAuthority,
  missing: boolean,
): Promise<void> {
  assertMountAuthorityCurrent(isCurrent);
  const marker = nodes.find(
    (node) =>
      node.nodeType === "folder" &&
      node.sourceUri === buildMountFolderUri(rootId),
  );
  let recorded = false;
  let failure: { error: unknown; value: string | null } | undefined;
  try {
    // 利用できないと示した root でも登録が残っている場合に備え、解除は常に試す。
    try {
      await mountApi.unregisterMount(rootId);
    } catch (error) {
      if (!missing) throw error;
    }
    assertMountAuthorityCurrent(isCurrent);
    if (marker) {
      await detachMountFolder(marker.id);
    } else if (nodes.length > 0) {
      await detachThroughTemporaryFolder(rootId, projectId, isCurrent);
    } else {
      // 対象の行が 1 件もなければ、監視の停止と登録の削除だけを行う。
      const raw = await getProjectSetting(projectId, EXTERNAL_ROOTS_KEY);
      assertMountAuthorityCurrent(isCurrent);
      const roots: ExternalRoot[] = JSON.parse(raw ?? "[]");
      await saveRootsToSettings(
        roots.filter((r) => r.id !== rootId),
        projectId,
      );
      // 設定の書込みが変更の記録も行う。
      recorded = true;
    }
  } catch (error) {
    assertMountAuthorityCurrent(isCurrent);
    // 確定後に応答だけ受け取れない場合もある。再登録の判断には永続設定を使う。
    let recovery: { root: ExternalRoot; scan: ScanResult } | undefined;
    try {
      const raw = await getProjectSetting(projectId, EXTERNAL_ROOTS_KEY);
      assertMountAuthorityCurrent(isCurrent);
      const roots: ExternalRoot[] = JSON.parse(raw ?? "[]");
      const root = roots.find((r) => r.id === rootId);
      if (root) {
        useExternalRootStore.getState().setRoots(roots);
        if (!missing) {
          beginDiskScan();
          const scan = await mountApi.registerMount(
            root.id,
            root.path,
            root.label,
          );
          if (!isCurrent()) await mountApi.unregisterMount(root.id);
          else recovery = { root, scan };
        }
      } else {
        failure = { error, value: raw };
      }
    } catch (restoreError) {
      if (isCurrent()) {
        const store = useExternalRootStore.getState();
        const root = store.roots.find((r) => r.id === rootId);
        if (root && !store.missingRoots.some((r) => r.id === rootId)) {
          store.setMissingRoots([...store.missingRoots, root]);
        }
      }
      throw new AggregateError([error, restoreError], "Mount recovery failed", {
        cause: restoreError,
      });
    }
    if (recovery) {
      try {
        await reconcileRoot(recovery.root, recovery.scan, projectId, isCurrent);
      } finally {
        if (isCurrent()) {
          await useTreeStore
            .getState()
            .reloadTreeOrThrow(projectId, workspaceOpenRevision);
        }
      }
    }
    if (!failure) throw error;
  }
  assertMountAuthorityCurrent(isCurrent);
  useExternalRootStore.setState((state) => ({
    roots: state.roots.filter((r) => r.id !== rootId),
    missingRoots: state.missingRoots.filter((r) => r.id !== rootId),
  }));
  clearFileEventFailuresForRoot(rootId);
  if (missing) {
    // 解除が確定した後で、書き出し先のない予約を外す。
    await Promise.all(
      nodes
        .filter((node) => node.nodeType === "scene")
        .map((node) => cancelWriteBack(node.id)),
    );
  }
  try {
    const value = failure
      ? failure.value
      : await getProjectSetting(projectId, EXTERNAL_ROOTS_KEY);
    assertMountAuthorityCurrent(isCurrent);
    if (value !== null && !recorded) {
      recordProjectSettingChange(projectId, EXTERNAL_ROOTS_KEY, value);
    }
    if (failure) throw failure.error;
  } finally {
    if (isCurrent()) {
      try {
        await useTreeStore
          .getState()
          .reloadTreeOrThrow(projectId, workspaceOpenRevision);
        assertMountAuthorityCurrent(isCurrent);
        await Promise.all(
          nodes
            .flatMap(({ id }) => treeStickyKeys(id))
            .map((key) => reloadLoadedEditorStickies(projectId, key)),
        );
        assertMountAuthorityCurrent(isCurrent);
      } finally {
        if (isCurrent()) rootAuthorityTokens.delete(rootId);
      }
    }
  }
  toast.success(i18next.t("externalMount.toast.removed"));
}

async function detachMountFolder(folderId: string): Promise<void> {
  const result = await updateNode(folderId, {
    sourceUri: null,
    sourceMtime: null,
    archivedAt: null,
  });
  if (!result) throw new Error("Mount folder not found");
}

/** 印の章がなく場面の行が残る時は、解除の間だけ章を用意する。 */
async function detachThroughTemporaryFolder(
  rootId: string,
  projectId: string,
  isCurrent: MountAuthorityGuard,
): Promise<void> {
  const { roots, missingRoots } = useExternalRootStore.getState();
  const root = [...roots, ...missingRoots].find((r) => r.id === rootId);
  const allNodes = await listAllNodes(projectId);
  assertMountAuthorityCurrent(isCurrent);
  const folder = mountFolderData(
    { id: rootId, label: root?.label ?? rootId },
    projectId,
    allNodes,
  );
  try {
    await createNode(folder);
    assertMountAuthorityCurrent(isCurrent);
    await detachMountFolder(folder.id);
  } finally {
    // 章の削除は配下ごと消すため、空の時だけ消す。
    const nodes = await listAllNodes(projectId);
    if (
      nodes.some((n) => n.id === folder.id) &&
      !nodes.some((n) => n.parentId === folder.id)
    ) {
      await deleteNode(folder.id, projectId);
    }
  }
}

function mountFolderData(
  root: Pick<ExternalRoot, "id" | "label">,
  projectId: string,
  allNodes: TreeNodeLite[],
) {
  return {
    id: crypto.randomUUID(),
    projectId,
    nodeType: "folder" as const,
    title: root.label,
    sortOrder: nextSortOrder(allNodes, null),
    parentId: null,
    sourceUri: buildMountFolderUri(root.id),
  };
}

function rootPrefix(rootId: string): string {
  return `external-root://${rootId}/`;
}

function externalFileParentId(
  relPath: string,
  mountFolderId: string,
  folderIds: ReadonlyMap<string, string>,
): string {
  const parentRel = dirname(relPath);
  return parentRel == null
    ? mountFolderId
    : (folderIds.get(parentRel) ?? mountFolderId);
}

function scanAllowsArchive(
  rootId: string,
  nodes: Awaited<ReturnType<typeof listAllNodes>>,
  paths: ReadonlySet<string>,
): boolean {
  let total = 0;
  let unseen = 0;
  for (const node of nodes) {
    if (node.nodeType !== "scene" || !node.sourceUri) continue;
    const source = parseSourceUri(node.sourceUri);
    if (source?.rootId !== rootId || source.relPath === ".mount") continue;
    if (paths.size === 0) return false;
    if (node.archivedAt) continue;
    total++;
    if (!paths.has(source.relPath)) unseen++;
  }
  return unseen < 2 || unseen * 2 < total;
}

async function confirmedAbsent(
  rootId: string,
  relPath: string,
  isCurrent: MountAuthorityGuard,
): Promise<boolean> {
  // 走査は読めないファイルも省く。個別確認で明示された不在だけを採用する。
  const absent = (error: unknown) =>
    error instanceof Error &&
    error.message === "ENOENT: failed to resolve external path";
  assertMountAuthorityCurrent(isCurrent);
  try {
    await mountApi.getExternalFileMtime(rootId, relPath);
    return false;
  } catch (error) {
    if (!absent(error)) return false;
  }
  assertMountAuthorityCurrent(isCurrent);
  try {
    await mountApi.readExternalFile(rootId, relPath);
    return false;
  } catch (error) {
    return absent(error);
  }
}

// 完全一致を先に確保し、表記をそろえて一対一になるパスだけを本文比較より先に結ぶ。
// 表示中の行を先に対応させ、残るパスに保管中の行を canBindArchived の時だけ結ぶ。
async function reconcilePathSpellings(
  rootId: string,
  nodes: Awaited<ReturnType<typeof listAllNodes>>,
  nodeType: "scene" | "folder",
  paths: ReadonlySet<string>,
  isCurrent: MountAuthorityGuard,
  canBindArchived: (
    nodeId: string,
    path: string,
  ) => Promise<boolean> = async () => true,
): Promise<void> {
  const prefix = rootPrefix(rootId);
  const keyOf = (path: string) => path.normalize("NFC").toLowerCase();
  const taken = new Set([".mount"]);
  for (const archived of [false, true]) {
    const candidates = new Map<string, number | null>();
    for (const [index, node] of nodes.entries()) {
      if (
        node.nodeType !== nodeType ||
        Boolean(node.archivedAt) !== archived ||
        !node.sourceUri?.startsWith(prefix)
      )
        continue;
      const path = node.sourceUri.slice(prefix.length);
      if (path === ".mount") continue;
      if (paths.has(path)) {
        taken.add(path);
        continue;
      }
      const key = keyOf(path);
      candidates.set(key, candidates.has(key) ? null : index);
    }
    if (!candidates.size) continue;
    const matches = new Map<number, string | null>();
    for (const path of paths) {
      if (taken.has(path)) continue;
      const index = candidates.get(keyOf(path));
      if (index == null) continue;
      matches.set(index, matches.has(index) ? null : path);
    }
    for (const [index, path] of matches) {
      if (!path) continue;
      const node = nodes[index];
      if (archived && !(await canBindArchived(node.id, path))) continue;
      const name = basename(path);
      const patch = {
        sourceUri: buildSourceUri(rootId, path),
        ...(nodeType === "scene"
          ? {
              title: titleFromFilename(name),
              sortOrder: sortOrderForFilename(path),
            }
          : { title: name }),
      };
      assertMountAuthorityCurrent(isCurrent);
      await updateNode(node.id, patch);
      assertMountAuthorityCurrent(isCurrent);
      if (nodeType === "scene" && node.sourceUri) {
        moveDiskContent(node.id, node.sourceUri, patch.sourceUri);
      }
      nodes[index] = { ...node, ...patch };
      taken.add(path);
    }
  }
}

function announceReplacedScenes(titles: readonly string[]): void {
  if (!titles.length) return;
  toast.info(
    titles.length === 1
      ? i18next.t("externalMount.missingScenes.returnedOne", {
          title: titles[0],
        })
      : i18next.t("externalMount.missingScenes.returnedMany", {
          count: titles.length,
        }),
  );
}

async function reconcileRoot(
  root: ExternalRoot,
  scan: ScanResult,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  batch?: string[],
): Promise<void> {
  const replacedTitles = batch ?? [];
  const createdSceneIds: string[] = [];
  try {
    await reconcileRootFiles(
      root,
      scan,
      projectId,
      isCurrent,
      replacedTitles,
      createdSceneIds,
    );
  } finally {
    // 新しい場面の言及は、照合を終えた後の 1 回の走査で揃える。
    if (createdSceneIds.length > 0) scheduleMentionBackfill(projectId);
    if (!batch && isCurrent()) announceReplacedScenes(replacedTitles);
  }
}

async function reconcileRootFiles(
  root: ExternalRoot,
  scan: ScanResult,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  replacedTitles: string[],
  createdSceneIds: string[],
): Promise<void> {
  const failureRevisionAtStart = fileEventFailureRevision;
  assertMountAuthorityCurrent(isCurrent);
  const allNodes = await listAllNodes(projectId);
  assertMountAuthorityCurrent(isCurrent);
  const prefix = rootPrefix(root.id);

  const mountFolderUri = buildMountFolderUri(root.id);
  let mountFolder = allNodes.find((n) => n.sourceUri === mountFolderUri);
  if (!mountFolder) {
    assertMountAuthorityCurrent(isCurrent);
    mountFolder = await createNode(mountFolderData(root, projectId, allNodes));
    assertMountAuthorityCurrent(isCurrent);
  }

  const diskPaths = new Set(scan.files.map((file) => file.relPath));
  const diskFolderPaths = new Set(scan.dirs.map((dir) => dir.relPath));
  const canArchive = scanAllowsArchive(root.id, allNodes, diskPaths);
  await reconcilePathSpellings(
    root.id,
    allNodes,
    "folder",
    diskFolderPaths,
    isCurrent,
  );
  await reconcilePathSpellings(
    root.id,
    allNodes,
    "scene",
    diskPaths,
    isCurrent,
    async (nodeId, path) => {
      const content = await loadSceneContent(nodeId);
      assertMountAuthorityCurrent(isCurrent);
      const file = scan.files.find((candidate) => candidate.relPath === path);
      return file !== undefined && isSameBody(content, file.content);
    },
  );
  assertMountAuthorityCurrent(isCurrent);
  const dbByUri = await buildDbByUriMap(
    allNodes,
    prefix,
    mountFolderUri,
    isCurrent,
    (uri) => canArchive && diskPaths.has(uri.slice(prefix.length)),
  );
  assertMountAuthorityCurrent(isCurrent);

  const folderIds = await ensureFolderTree(
    root,
    scan,
    mountFolder.id,
    allNodes,
    projectId,
    isCurrent,
  );
  assertMountAuthorityCurrent(isCurrent);
  for (const folder of allNodes) {
    if (
      !canArchive ||
      folder.nodeType !== "folder" ||
      folder.archivedAt ||
      !folder.sourceUri?.startsWith(prefix) ||
      folder.sourceUri === mountFolderUri
    ) {
      continue;
    }
    const parsed = parseSourceUri(folder.sourceUri);
    if (!parsed || diskFolderPaths.has(parsed.relPath)) continue;
    if (!(await confirmedAbsent(root.id, parsed.relPath, isCurrent))) continue;
    assertMountAuthorityCurrent(isCurrent);
    await softArchiveNode(folder.id);
    assertMountAuthorityCurrent(isCurrent);
  }

  // Boot-time rename detection via normalized-markdown content hash.
  // scan.files[].contentHash は disk の生 markdown を直接 SHA-256 したもので、
  // pmJsonToMarkdown を通った後の正規化形と一致しないため使えない (round-trip
  // drift: trailing newline 付加、段落間空行の縮退など)。disk 側も hashForDiskContent
  // で同じ pmJsonToMarkdown 経路を通してから比較する。
  const diskOnly = scan.files.filter(
    (f) => !dbByUri.has(buildSourceUri(root.id, f.relPath)),
  );
  const dbOnly = [...dbByUri.entries()].filter(
    ([uri, node]) =>
      (canArchive || diskOnly.length > 0) &&
      !node.archivedAt &&
      !diskPaths.has(uri.slice(prefix.length)),
  );

  const diskHashByPath = new Map<string, string>();
  for (const f of diskOnly) {
    assertMountAuthorityCurrent(isCurrent);
    diskHashByPath.set(f.relPath, await hashForDiskContent(f.content));
    assertMountAuthorityCurrent(isCurrent);
  }

  // listAllNodes は content を返さない軽量 projection (H4) なので、rename 検知
  // ハッシュの対象 (DB にあって disk に無い少数ノード) だけ本文をバッチロードして
  // hashForNode に注入する。
  const dbOnlyContents = await loadSceneContents(dbOnly.map(([, n]) => n.id));
  assertMountAuthorityCurrent(isCurrent);

  for (const [uri, node] of dbOnly) {
    assertMountAuthorityCurrent(isCurrent);
    const parsed = parseSourceUri(uri);
    if (!parsed) continue;
    const content = dbOnlyContents.get(node.id);
    const nodeHash =
      content !== undefined ? await hashForNode({ content }) : null;
    assertMountAuthorityCurrent(isCurrent);
    const match =
      nodeHash != null
        ? diskOnly.find((f) => diskHashByPath.get(f.relPath) === nodeHash)
        : undefined;
    if (match) {
      const newUri = buildSourceUri(root.id, match.relPath);
      const parentId = externalFileParentId(
        match.relPath,
        mountFolder.id,
        folderIds,
      );
      assertMountAuthorityCurrent(isCurrent);
      await updateNode(node.id, {
        sourceUri: newUri,
        title: titleFromFilename(basename(match.relPath)),
        sourceMtime: match.mtime,
        parentId,
        sortOrder: sortOrderForFilename(match.relPath),
      });
      assertMountAuthorityCurrent(isCurrent);
      diskOnly.splice(diskOnly.indexOf(match), 1);
      dbByUri.delete(uri);
      dbByUri.set(newUri, { ...node, sourceUri: newUri });
    } else if (
      canArchive &&
      (await confirmedAbsent(root.id, parsed.relPath, isCurrent)) &&
      !hasLocalSceneDraft(node.id) &&
      !hasReloadConflict(node.id)
    ) {
      assertMountAuthorityCurrent(isCurrent);
      await softArchiveNode(node.id);
      assertMountAuthorityCurrent(isCurrent);
    }
  }

  // Boot reconciliation compares the canonical PM documents in one body read
  // batch. Metadata-only mtime/title drift must not emit a body mutation (or a
  // new timelapse segment) when disk and DB already describe the same doc.
  const existingFileIds = scan.files
    .map((file) => dbByUri.get(buildSourceUri(root.id, file.relPath))?.id)
    .filter((id): id is string => id !== undefined);
  const existingFileContents = await loadSceneContents(existingFileIds);
  assertMountAuthorityCurrent(isCurrent);

  for (const file of scan.files) {
    assertMountAuthorityCurrent(isCurrent);
    const uri = buildSourceUri(root.id, file.relPath);
    const existing = dbByUri.get(uri);
    const parentId = externalFileParentId(
      file.relPath,
      mountFolder.id,
      folderIds,
    );
    let knownContent = existingFileContents.get(existing?.id ?? "");
    if (existing?.archivedAt) {
      const unarchived = await unarchiveSceneForFile(
        existing.id,
        uri,
        file,
        projectId,
        isCurrent,
        knownContent,
      );
      if (!unarchived) {
        recordKeptArchive(root.id, file.relPath, isCurrent);
        continue;
      }
      if (unarchived.replaced) replacedTitles.push(existing.title);
      // 本文を保存し直した後なので、下の取り込みは読み直す。
      knownContent = undefined;
    }
    if (existing) {
      if (existing.parentId !== parentId) {
        assertMountAuthorityCurrent(isCurrent);
        await updateNode(existing.id, {
          parentId,
          sortOrder: sortOrderForFilename(file.relPath),
        });
        assertMountAuthorityCurrent(isCurrent);
      }
      await syncFileCache(
        existing.id,
        uri,
        file,
        projectId,
        isCurrent,
        knownContent,
        false,
        existing.sourceMtime,
      );
    } else {
      await upsertSceneFromFile(
        root,
        file,
        mountFolder.id,
        folderIds,
        projectId,
        isCurrent,
        replacedTitles,
        createdSceneIds,
      );
    }
    assertMountAuthorityCurrent(isCurrent);
  }
  clearFileEventFailuresForRoot(root.id, failureRevisionAtStart);
}

async function hashForNode(node: { content: string }): Promise<string | null> {
  try {
    const markdown = pmJsonToMarkdown(node.content);
    return await contentHash(markdown);
  } catch {
    return null;
  }
}

/**
 * Compute a rename-detection hash from raw disk Markdown that survives the
 * `markdown → pmjson → markdown` round-trip drift (段落間空行の縮退、末尾改行の
 * 付加、リストマーカーの差異など)。`hashForNode` と同じ正規化経路を通すので、
 * 同一内容のファイルがどちらの起点でも同じハッシュになる。Rust 側 scan が返す
 * 生 markdown の SHA-256 (= `scan.files[].contentHash`) はリネーム判定には使えない。
 */
export async function hashForDiskContent(content: string): Promise<string> {
  const pmJson = JSON.stringify(markdownToPmJson(content));
  const normalized = pmJsonToMarkdown(pmJson);
  return contentHash(normalized);
}

/** @internal Exported for unit tests. */
export async function hashForNodeContent(
  content: string,
): Promise<string | null> {
  return hashForNode({ content });
}

async function ensureFolderTree(
  root: ExternalRoot,
  scan: ScanResult,
  mountFolderId: string,
  allNodes: Awaited<ReturnType<typeof listAllNodes>>,
  projectId: string,
  isCurrent: MountAuthorityGuard,
): Promise<Map<string, string>> {
  const folderIds = new Map<string, string>();
  const sortedDirs = [...scan.dirs].sort((a, b) =>
    a.relPath.localeCompare(b.relPath),
  );

  for (const dir of sortedDirs) {
    assertMountAuthorityCurrent(isCurrent);
    const uri = buildSourceUri(root.id, dir.relPath);
    const parentRel = dirname(dir.relPath);
    const parentId =
      parentRel == null
        ? mountFolderId
        : (folderIds.get(parentRel) ?? mountFolderId);
    let node = allNodes.find((n) => n.sourceUri === uri);
    if (!node) {
      node = await createNode({
        id: crypto.randomUUID(),
        projectId,
        nodeType: "folder",
        title: dir.name,
        sortOrder: nextSortOrder(allNodes, parentId),
        parentId,
        sourceUri: uri,
      });
      assertMountAuthorityCurrent(isCurrent);
      allNodes.push(node);
    } else if (node.archivedAt || node.parentId !== parentId) {
      assertMountAuthorityCurrent(isCurrent);
      await updateNode(node.id, { archivedAt: null, parentId });
      assertMountAuthorityCurrent(isCurrent);
      node = { ...node, archivedAt: null, parentId };
    }
    folderIds.set(dir.relPath, node.id);
  }
  return folderIds;
}

/** @internal Exported for unit tests. */
export async function buildDbByUriMap(
  allNodes: Awaited<ReturnType<typeof listAllNodes>>,
  prefix: string,
  mountFolderUri: string,
  isCurrent: MountAuthorityGuard = () => true,
  canArchiveDuplicate: (uri: string) => boolean = () => true,
): Promise<Map<string, Awaited<ReturnType<typeof listAllNodes>>[number]>> {
  const candidates = allNodes.filter(
    (n) =>
      n.nodeType === "scene" &&
      n.sourceUri?.startsWith(prefix) &&
      n.sourceUri !== mountFolderUri,
  );
  const grouped = new Map<string, typeof candidates>();
  for (const node of candidates) {
    const uri = node.sourceUri!;
    const group = grouped.get(uri) ?? [];
    group.push(node);
    grouped.set(uri, group);
  }

  const map = new Map<string, (typeof candidates)[number]>();
  for (const [uri, nodes] of grouped) {
    const active = nodes.filter((n) => !n.archivedAt);
    if (active.length > 1) {
      active.sort((a, b) => compareInstantValues(a.createdAt, b.createdAt));
      for (const dup of active.slice(1)) {
        if (
          !canArchiveDuplicate(uri) ||
          hasLocalSceneDraft(dup.id) ||
          hasReloadConflict(dup.id)
        )
          continue;
        assertMountAuthorityCurrent(isCurrent);
        await softArchiveNode(dup.id);
        assertMountAuthorityCurrent(isCurrent);
      }
    }
    const preferred =
      active[0] ??
      nodes
        .slice()
        .sort((a, b) => compareInstantValues(a.createdAt, b.createdAt))[0];
    if (preferred) map.set(uri, preferred);
  }
  return map;
}

async function upsertSceneFromFile(
  root: ExternalRoot,
  file: ScannedFile,
  mountFolderId: string,
  folderIds: Map<string, string>,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  replacedTitles: string[],
  createdSceneIds: string[],
): Promise<void> {
  assertMountAuthorityCurrent(isCurrent);
  const uri = buildSourceUri(root.id, file.relPath);
  const existing = await findNodeByUri(uri, projectId, isCurrent);
  if (existing) {
    if (existing.archivedAt) {
      const unarchived = await unarchiveSceneForFile(
        existing.id,
        uri,
        file,
        projectId,
        isCurrent,
      );
      if (!unarchived) {
        recordKeptArchive(root.id, file.relPath, isCurrent);
        return;
      }
      if (unarchived.replaced) replacedTitles.push(existing.title);
    }
    await syncFileCache(
      existing.id,
      uri,
      file,
      projectId,
      isCurrent,
      undefined,
      false,
      existing.sourceMtime,
    );
    return;
  }

  const parentId = externalFileParentId(file.relPath, mountFolderId, folderIds);
  const pmJson = JSON.stringify(markdownToPmJson(file.content));
  const nodeId = crypto.randomUUID();
  assertMountAuthorityCurrent(isCurrent);
  const node = await createNode(
    {
      id: nodeId,
      projectId,
      nodeType: "scene",
      title: titleFromFilename(basename(file.relPath)),
      sortOrder: sortOrderForFilename(file.relPath),
      parentId,
      sourceUri: uri,
      sourceMtime: file.mtime,
      content: pmJson,
    },
    {
      timelapseDocumentIdentity: {
        projectId,
        domain: "editor",
        entityType: "scene",
        entityId: nodeId,
        storage: "file",
      },
    },
  );
  createdSceneIds.push(node.id);
  rememberDiskContent(node.id, uri, file.content);
  assertMountAuthorityCurrent(isCurrent);
  scheduleCommittedSceneIndex(node.id);
}

const fileDocumentKey = (nodeId: string): DocumentKey => ({
  kind: "tree",
  id: nodeId,
  storage: "file",
});

/** DB に保存し終えていない入力がある。`except` の画面の下書きは数えない。 */
function hasUnsavedSceneEdit(
  nodeId: string,
  except?: ReadonlySet<string>,
): boolean {
  const documentKey = fileDocumentKey(nodeId);
  return (
    useEditorSessionStore.getState().isDocumentDirty(documentKey) ||
    hasPendingOrFailedAutoSaveForDocument(documentKey, false, except) ||
    hasRetainedRecoveryDraftForDocument(documentKey, except)
  );
}

/** アプリに保存していない（または書き戻していない）入力がある。 */
function hasLocalSceneDraft(nodeId: string): boolean {
  return hasUnsavedSceneEdit(nodeId) || hasPendingWriteBack(nodeId);
}

/**
 * ファイルの変更を取り込む前に、どちらにするか選んでもらう入力がある。作者がファイルの
 * 内容を選んだ時に持っていた下書きは数えない（次に開いた時に選べるように、持ったままにする）。
 */
function hasEditAgainstFile(nodeId: string): boolean {
  return (
    hasUnsavedSceneEdit(
      nodeId,
      draftsKeptByFileChoice(fileDocumentKey(nodeId)),
    ) || hasPendingWriteBack(nodeId)
  );
}

/**
 * ディスクの Markdown が DB の本文と同じか。DB の本文を Markdown に往復させた
 * 形でも比べる（末尾の空の段落などは往復で落ちる）。
 */
export function isSameBody(
  persisted: string,
  markdown: string,
  strictLineBreaks = isStrictLineBreaks(),
): boolean {
  const normalized = (md: string) =>
    normalizePmJsonForComparison(
      JSON.stringify(markdownToPmJson(md, strictLineBreaks)),
    );
  const incoming = normalized(markdown);
  if (normalizePmJsonForComparison(persisted) === incoming) return true;
  try {
    return (
      normalized(pmJsonToMarkdown(persisted, strictLineBreaks)) === incoming
    );
  } catch {
    return false;
  }
}

/**
 * 排他を取り、未保存が無ければ取り込む。load は排他の中で呼ぶ。未保存があるか
 * load が null なら、何も書かずに false。
 */
function importUnlessLocalDraft(
  target: { nodeId: string; rootId: string; relPath: string },
  load: () => Promise<{ content: string; mtime: string } | null>,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  workspaceOpenRevision?: number,
  onContentReplaced?: () => void,
): Promise<boolean> {
  const { nodeId, rootId, relPath } = target;
  return runExclusiveDocumentMutation(
    { kind: "tree", id: nodeId, storage: "file" },
    async ({ markAuthoritativeMutation }) => {
      assertMountAuthorityCurrent(isCurrent);
      // A local save may have been issued just before the lease and be waiting
      // in either the document coordinator or lower per-scene DB chain. Wait
      // for both, then re-check. Its file-backed OUT draft is the durable
      // signal that automatic IN must yield to a conflict.
      await awaitPendingSceneContentWrite(nodeId);
      assertMountAuthorityCurrent(isCurrent);
      if (hasEditAgainstFile(nodeId)) return false;
      const incoming = await load();
      assertMountAuthorityCurrent(isCurrent);
      if (!incoming) return false;
      // 「破棄」で捨てた書き戻しの後は、DB の本文と違う file を取り込まず、競合にする。
      // 本文を読む await の間に入った下書きも、取り込む前にもう一度確かめる。
      if (hasDiscardedWriteBack(nodeId)) {
        const persisted = await loadSceneContent(nodeId);
        assertMountAuthorityCurrent(isCurrent);
        if (
          hasEditAgainstFile(nodeId) ||
          !isSameBody(persisted, incoming.content)
        ) {
          return false;
        }
      }
      await applyExternalContent(
        nodeId,
        rootId,
        relPath,
        incoming.content,
        incoming.mtime,
        projectId,
        isCurrent,
        workspaceOpenRevision,
        () => {
          markAuthoritativeMutation();
          onContentReplaced?.();
        },
      );
      return true;
    },
    // 書いた時は applyExternalContent が markAuthoritativeMutation を呼ぶ。
    { didMutate: () => false },
  );
}

/**
 * 本文を版の履歴に、自動の整理の対象にならない "manual" の版として残す。最新の版が
 * 同じ本文の時は版が増えないので、取り込む本文の版を挟んでから残す。
 */
async function keepArchivedBody(
  nodeId: string,
  body: string,
  incoming: string,
  projectId: string,
): Promise<boolean> {
  const scope = captureWorkspaceWriteScope(projectId);
  const save = (content: string, snapshotType: "auto" | "manual") =>
    writeRevision(scope, "revision_create", {
      entityType: "scene",
      entityId: nodeId,
      content,
      snapshotType,
    });
  try {
    const first = await save(body, "manual");
    if (!first) return false;
    if (first.created) return true;
    if (!(await save(incoming, "auto"))) return false;
    return (await save(body, "manual"))?.created === true;
  } catch (error) {
    debugLog.warn("ExternalMount", "revision failed", errorDetail(error));
    return false;
  }
}

// 本文保存後に保管解除だけが失敗しても、同じ起動中の再試行で知らせる。本文は保持しない。
const pendingReplacements = new Map<string, string>();

/**
 * 保管中の場面を、同じパスの file に合わせて表示中にする。本文が違う時は、前の本文を
 * 版の履歴に残し、file の本文の保存が済んでから保管を外す。途中で失敗した場面は
 * 保管のままで、次の照合でもう一度扱う。false は保管を外していない。
 */
async function unarchiveSceneForFile(
  nodeId: string,
  uri: string,
  file: ScannedFile,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  knownPersistedContent?: string,
): Promise<false | { replaced: boolean }> {
  assertMountAuthorityCurrent(isCurrent);
  const persisted = knownPersistedContent ?? (await loadSceneContent(nodeId));
  assertMountAuthorityCurrent(isCurrent);
  if (!isSameBody(persisted, file.content)) {
    if (hasReloadConflict(nodeId) || hasEditAgainstFile(nodeId)) return false;
    if (persisted !== "{}") {
      const incoming = JSON.stringify(markdownToPmJson(file.content));
      if (!(await keepArchivedBody(nodeId, persisted, incoming, projectId)))
        return false;
      assertMountAuthorityCurrent(isCurrent);
    }
    await syncFileCache(
      nodeId,
      uri,
      file,
      projectId,
      isCurrent,
      persisted,
      true,
    );
  }
  // 本文が同じ時も含めて、待っている間に出た入力や競合があれば保管のままにする。
  if (hasReloadConflict(nodeId) || hasEditAgainstFile(nodeId)) return false;
  await updateNode(nodeId, { archivedAt: null, sourceMtime: file.mtime });
  assertMountAuthorityCurrent(isCurrent);
  const replaced = pendingReplacements.get(nodeId) === uri;
  pendingReplacements.delete(nodeId);
  return { replaced };
}

/** 表示にできなかった保管中の場面を、そのパスの失敗として残す。 */
function recordKeptArchive(
  rootId: string,
  relPath: string,
  isCurrent: MountAuthorityGuard,
): void {
  recordFileEventFailure(
    new Set([externalPathKey(rootId, relPath)]),
    new Error("Archived scene was not updated from its file"),
    isCurrent,
  );
}

async function syncFileCache(
  nodeId: string,
  uri: string,
  file: ScannedFile,
  projectId: string,
  isCurrent: MountAuthorityGuard = () => true,
  knownPersistedContent?: string,
  replaceBody = false,
  syncedMtime: string | null = null,
): Promise<void> {
  // 前に取り込んだか書いた内容のままの時と、競合に答える前は、DB に何も書かない。
  // 保管中の本文と違う file は、前の内容のままでも取り込む。
  if (hasReloadConflict(nodeId)) return;
  // 「破棄」で捨てた書き戻しの後は、前に読んだ内容と同じでも、DB の本文を置き換えず競合にする。
  const discarded = hasDiscardedWriteBack(nodeId);
  if (
    !replaceBody &&
    !discarded &&
    isKnownDiskContent(nodeId, uri, file.content)
  )
    return;
  // 控えの無い最初の照合で、file が前に合わせた時のままか。
  const fileUnchanged =
    !replaceBody && !hasDiskContent(nodeId, uri) && syncedMtime === file.mtime;
  assertMountAuthorityCurrent(isCurrent);
  const persistedContent =
    knownPersistedContent ?? (await loadSceneContent(nodeId));
  assertMountAuthorityCurrent(isCurrent);
  const bodyChanged = !isSameBody(persistedContent, file.content);
  if (discarded && !bodyChanged) forgetDiscardedWriteBack(nodeId);
  const databaseBodyDiffers = bodyChanged && persistedContent !== "{}";
  // file が前のままなら、本文の違いは DB の側の変更。ただし、改行の設定のもう一方の読み方で
  // 同じなら、設定が替わっただけなので、今の設定で取り込み直す。
  const onlyDatabaseChanged =
    fileUnchanged &&
    databaseBodyDiffers &&
    !isSameBody(persistedContent, file.content, !isStrictLineBreaks());
  // 破棄した印があって本文が違う時と、DB の側だけが変わった時は、取り込まず競合にする
  // （下の判定を排他の後に読む形は変えない）。
  let keepsDatabaseBody = (discarded && bodyChanged) || onlyDatabaseChanged;
  const markReplacement = () => {
    if (replaceBody && persistedContent !== "{}" && isCurrent()) {
      pendingReplacements.set(nodeId, uri);
    }
  };
  // 置き換える前の本文を版の履歴に残す（強制終了の後の起動でも取り出せる）。残せない時は
  // 取り込まない。保管中の本文は keepArchivedBody が先に残している。
  if (databaseBodyDiffers && !replaceBody) {
    const kept = await writeRevision(
      captureWorkspaceWriteScope(projectId),
      "revision_create",
      {
        entityType: "scene",
        entityId: nodeId,
        content: persistedContent,
        snapshotType: "auto",
      },
    ).catch((error: unknown) => {
      debugLog.warn("ExternalMount", "revision failed", errorDetail(error));
      return undefined;
    });
    assertMountAuthorityCurrent(isCurrent);
    if (!kept) keepsDatabaseBody = true;
  }
  const parsed = parseSourceUri(uri);
  if (
    bodyChanged &&
    parsed &&
    !keepsDatabaseBody &&
    !hasEditAgainstFile(nodeId) &&
    canScheduleQuiescenceMutation()
  ) {
    const { rootId, relPath } = parsed;
    // 未保存の無い場面は、取り込んで開いている画面に再読込を知らせる。ディスクが
    // 走査の時のままでなければ取り込まず、下の今までの書込みにする。
    const imported = await importUnlessLocalDraft(
      { nodeId, rootId, relPath },
      async () => {
        const latest = await mountApi
          .readExternalFile(rootId, relPath)
          .catch(() => null);
        return latest === file.content
          ? { content: latest, mtime: file.mtime }
          : null;
      },
      projectId,
      isCurrent,
      undefined,
      markReplacement,
    );
    if (imported) return;
  }
  // 排他の中で見つかった下書きも、本文や控えを書き換える前に確認する。
  // 破棄は読みの await の間に起きうるので、印は確認の時にも読み直す（迷ったら競合にする）。
  if (
    bodyChanged &&
    (keepsDatabaseBody ||
      hasDiscardedWriteBack(nodeId) ||
      hasEditAgainstFile(nodeId))
  ) {
    if (!replaceBody && parsed) {
      assertMountAuthorityCurrent(isCurrent);
      useExternalRootStore.getState().enqueueConflict({
        sceneId: nodeId,
        ...parsed,
        incomingContent: file.content,
        incomingMtime: file.mtime,
      });
    }
    return;
  }
  const pmJson = JSON.stringify(markdownToPmJson(file.content));
  const charCount = countSceneBodyCharsFromJson(pmJson);
  if (bodyChanged) {
    await saveSceneContent(nodeId, {
      content: pmJson,
      charCount,
      projectId,
      timelapseDocumentIdentity: {
        projectId,
        domain: "editor",
        entityType: "scene",
        entityId: nodeId,
        storage: "file",
      },
    });
    assertMountAuthorityCurrent(isCurrent);
    scheduleCommittedSceneIndex(nodeId);
    markReplacement();
  }
  await updateNode(nodeId, {
    sourceMtime: file.mtime,
    title: titleFromFilename(basename(file.relPath)),
  });
  assertMountAuthorityCurrent(isCurrent);
  if (bodyChanged) {
    // The body and metadata writes are canonical Native mutations. Query the
    // durable chain tail after both complete; renderer memory can lag a Native
    // append and is not an acceptable replay anchor.
    await rebaselineScenesAtTail(projectId, [nodeId]);
    assertMountAuthorityCurrent(isCurrent);
  }
  rememberDiskContent(nodeId, uri, file.content);
  if (!bodyChanged) scheduleCommittedSceneIndex(nodeId);
}

function normalizePmJsonForComparison(content: string): string | null {
  try {
    const normalize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(normalize);
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, nested]) => [key, normalize(nested)]),
        );
      }
      return value;
    };
    return JSON.stringify(normalize(JSON.parse(content)));
  } catch {
    return null;
  }
}

function sortOrderForFilename(relPath: string): string {
  return basename(relPath).toLowerCase();
}

function nextSortOrder(
  nodes: { parentId: string | null; sortOrder: string }[],
  parentId: string | null,
): string {
  const siblings = nodes.filter((n) => n.parentId === parentId);
  const keys = generateNKeysBetween(
    null,
    null,
    Math.max(siblings.length + 1, 1),
  );
  return keys[keys.length - 1] ?? "a0";
}

async function softArchiveNode(nodeId: string): Promise<void> {
  await updateNode(nodeId, { archivedAt: new Date().toISOString() });
}

export function handleFileEvent(event: FileEvent): Promise<void> {
  const capturedEvent: FileEvent = {
    rootId: event.rootId,
    relPath: event.relPath,
    kind: event.kind,
    ...(typeof event.oldRelPath === "string"
      ? { oldRelPath: event.oldRelPath }
      : {}),
  };
  // Bind the watcher fact to the authority that observed it. A Project or
  // Workspace switch may complete while the event waits behind its lease;
  // that stale fact must not be replayed into the newly opened scope.
  const authority = captureMountAuthority(capturedEvent.rootId);
  if (!authority) return Promise.resolve();
  if (capturedEvent.kind === "changed" || capturedEvent.kind === "added") {
    cancelPendingArchive(capturedEvent.rootId, capturedEvent.relPath);
  } else if (capturedEvent.kind === "renamed") {
    cancelPendingArchive(capturedEvent.rootId, capturedEvent.relPath);
    if (capturedEvent.oldRelPath) {
      cancelPendingArchive(capturedEvent.rootId, capturedEvent.oldRelPath);
    }
  }
  if (
    useExternalRootStore
      .getState()
      .isMuted(capturedEvent.rootId, capturedEvent.relPath)
  ) {
    const mutedBarrier = beginRootFileEvent(
      capturedEvent.rootId,
      authority.token,
      async () => {
        if (!authority.isCurrent()) return;
        if (
          capturedEvent.kind === "changed" ||
          capturedEvent.kind === "added"
        ) {
          cancelPendingArchive(capturedEvent.rootId, capturedEvent.relPath);
        } else if (capturedEvent.kind === "renamed") {
          cancelPendingArchive(capturedEvent.rootId, capturedEvent.relPath);
          if (capturedEvent.oldRelPath) {
            cancelPendingArchive(
              capturedEvent.rootId,
              capturedEvent.oldRelPath,
            );
          }
        }
      },
    );
    extendRootFileEventChain(
      capturedEvent.rootId,
      authority.token,
      mutedBarrier,
    );
    return mutedBarrier;
  }
  const observedDuringNarrativeSnapshot =
    isQuiescenceLeaseActive("narrative-snapshot");
  const failureKeys = new Set(eventPathKeys(capturedEvent));
  const activeKeys = new Set(failureKeys);
  if (capturedEvent.kind === "added" || capturedEvent.kind === "renamed") {
    // Either event can fall back to full-root reconciliation after awaiting a
    // scan. Track that conservative scope from observation so a snapshot
    // cannot pass settlement during the pre-reconcile await window.
    activeKeys.add(externalRootWideKey(capturedEvent.rootId));
  }
  const markRootWide = (): void => {
    // Sticky failure scope is narrower: only a task that actually began a
    // root reconciliation can poison every source path in that root.
    failureKeys.add(externalRootWideKey(capturedEvent.rootId));
  };
  const markFailurePath = (relPath: string): void => {
    failureKeys.add(externalPathKey(capturedEvent.rootId, relPath));
  };
  const tracked = createTrackedFileEvent(
    activeKeys,
    authority.isCurrent,
    observedDuringNarrativeSnapshot,
  );
  let failureRevisionAtStart = fileEventFailureRevision;
  const run = async (): Promise<FileEventReconciliation> => {
    // The event may have waited behind an earlier fact for the same root. Its
    // successful retry must be able to clear a failure emitted by that fact.
    failureRevisionAtStart = fileEventFailureRevision;
    while (!canScheduleQuiescenceMutation()) {
      if (tracked.permitUnderQuiescence) {
        if (!authority.isCurrent()) return { kind: "none" };
        return await schedulePreexistingParticipantMutation(() => {
          tracked.admitted = true;
          return handleFileEventImpl(
            capturedEvent,
            authority,
            markRootWide,
            markFailurePath,
            () => tracked.permitUnderQuiescence,
          );
        });
      }
      const admission = await Promise.race([
        waitForQuiescenceMutationAdmission().then((allowed) => ({
          kind: "admission" as const,
          allowed,
        })),
        tracked.permitSignal.then(() => ({ kind: "permit" as const })),
      ]);
      if (admission.kind === "permit") continue;
      if (!admission.allowed) {
        return { kind: "none" };
      }
    }
    if (!authority.isCurrent()) return { kind: "none" };
    tracked.grantQuiescencePermit();
    tracked.admitted = true;
    return await handleFileEventImpl(
      capturedEvent,
      authority,
      markRootWide,
      markFailurePath,
      () => tracked.permitUnderQuiescence,
    );
  };
  const operation = beginRootFileEvent(
    capturedEvent.rootId,
    authority.token,
    run,
  );
  const task = operation
    .then((reconciled) => {
      if (reconciled.kind === "paths") {
        clearFileEventFailures(reconciled.keys, failureRevisionAtStart);
      } else if (reconciled.kind === "root") {
        clearFileEventFailuresForRoot(
          reconciled.rootId,
          failureRevisionAtStart,
        );
      }
    })
    .catch((error: unknown) => {
      recordFileEventFailure(failureKeys, error, authority.isCurrent);
      throw error;
    });
  extendRootFileEventChain(capturedEvent.rootId, authority.token, task);
  activeFileEvents.set(task, tracked);
  return task.finally(() => {
    activeFileEvents.delete(task);
  });
}

type FileEventReconciliation =
  | { readonly kind: "none" }
  | { readonly kind: "paths"; readonly keys: ReadonlySet<string> }
  | { readonly kind: "root"; readonly rootId: string };

async function handleFileEventImpl(
  event: FileEvent,
  authority: CapturedMountAuthority,
  markRootWide: () => void,
  markFailurePath: (relPath: string) => void,
  isQuiescenceMutationPermitted: () => boolean,
): Promise<FileEventReconciliation> {
  if (useExternalRootStore.getState().isMuted(event.rootId, event.relPath)) {
    return { kind: "none" };
  }

  const root = useExternalRootStore
    .getState()
    .roots.find((r) => r.id === event.rootId);
  if (!root) return { kind: "none" };

  try {
    switch (event.kind) {
      case "changed":
        return (
          (await handleFileChanged(
            root,
            event.relPath,
            authority.projectId,
            authority.isCurrent,
            authority.workspaceOpenRevision,
            isQuiescenceMutationPermitted,
            markRootWide,
            markFailurePath,
          )) ?? { kind: "paths", keys: eventPathKeys(event) }
        );
      case "added":
        return await handleFileAdded(
          root,
          event.relPath,
          authority.projectId,
          authority.isCurrent,
          authority.workspaceOpenRevision,
          markRootWide,
          markFailurePath,
        );
      case "removed":
        await handleFileRemoved(
          root,
          event.relPath,
          authority.projectId,
          authority.isCurrent,
          authority.workspaceOpenRevision,
          authority.token,
        );
        return { kind: "none" };
      case "renamed":
        if (event.oldRelPath) {
          return await handleFileRenamed(
            root,
            event.oldRelPath,
            event.relPath,
            authority.projectId,
            authority.isCurrent,
            authority.workspaceOpenRevision,
            markRootWide,
            markFailurePath,
          );
        }
        return { kind: "none" };
    }
  } catch (err) {
    if (!(err instanceof ExternalMountAuthoritySupersededError)) throw err;
    return { kind: "none" };
  }
}

async function handleFileChanged(
  root: ExternalRoot,
  relPath: string,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  workspaceOpenRevision?: number,
  isQuiescenceMutationPermitted: () => boolean = () => false,
  markRootWide: () => void = () => {},
  markFailurePath: (relPath: string) => void = () => {},
): Promise<FileEventReconciliation | void> {
  assertMountAuthorityCurrent(isCurrent);
  cancelPendingArchive(root.id, relPath);
  const uri = buildSourceUri(root.id, relPath);
  const node = await findNodeByUri(uri, projectId, isCurrent);
  if (!node) return;
  // 保管中の行しか無いパスは、追加の通知と同じく照合で扱う。
  if (node.archivedAt) {
    return await handleFileAdded(
      root,
      relPath,
      projectId,
      isCurrent,
      workspaceOpenRevision,
      markRootWide,
      markFailurePath,
      false,
    );
  }

  const content = await mountApi.readExternalFile(root.id, relPath);
  assertMountAuthorityCurrent(isCurrent);
  const fileMtime = await mountApi.getExternalFileMtime(root.id, relPath);
  assertMountAuthorityCurrent(isCurrent);
  const conflict = {
    sceneId: node.id,
    rootId: root.id,
    relPath,
    incomingContent: content,
    incomingMtime: fileMtime,
  };

  // Fast-path obvious conflicts before acquiring the exact-document lease.
  // A destructive global lifecycle is already draining this authority, so a
  // watcher callback must not start a new import behind it.
  if (
    hasReloadConflict(node.id) ||
    hasEditAgainstFile(node.id) ||
    !canScheduleQuiescenceMutation({
      preexistingDraft: isQuiescenceMutationPermitted(),
    })
  ) {
    assertMountAuthorityCurrent(isCurrent);
    useExternalRootStore.getState().enqueueConflict(conflict);
    return;
  }

  const applied = await importUnlessLocalDraft(
    { nodeId: node.id, rootId: root.id, relPath },
    async () => ({ content, mtime: fileMtime }),
    projectId,
    isCurrent,
    workspaceOpenRevision,
  );
  assertMountAuthorityCurrent(isCurrent);
  if (!applied) {
    assertMountAuthorityCurrent(isCurrent);
    useExternalRootStore.getState().enqueueConflict(conflict);
  }
}

async function applyExternalContent(
  nodeId: string,
  _rootId: string,
  relPath: string,
  markdown: string,
  sourceMtime?: string,
  projectId = getCurrentProjectId(),
  isCurrent: MountAuthorityGuard = () => true,
  workspaceOpenRevision?: number,
  onContentReplaced?: () => void,
): Promise<void> {
  const pmJson = JSON.stringify(markdownToPmJson(markdown));
  const charCount = countSceneBodyCharsFromJson(pmJson);
  assertMountAuthorityCurrent(isCurrent);
  const { contentVersion, contentUpdatedAt } = await saveSceneContent(nodeId, {
    content: pmJson,
    charCount,
    projectId,
    timelapseDocumentIdentity: {
      projectId,
      domain: "editor",
      entityType: "scene",
      entityId: nodeId,
      storage: "file",
    },
  });
  // DB の本文が file の内容になったので、破棄で覚えた違いはもう無い。
  forgetDiscardedWriteBack(nodeId);
  if (isCurrent()) scheduleCommittedSceneIndex(nodeId);
  // Publish the authoritative DB replacement before any fallible metadata,
  // timelapse, tree, mention, or chat side effect. Mounted editors subscribe
  // to this exact file-backed document nonce and will reload the canonical DB
  // body even when a later side effect rejects.
  rememberDiskContent(nodeId, buildSourceUri(_rootId, relPath), markdown);
  onContentReplaced?.();
  publishExternalDocumentReload(
    encodeDocumentKey({
      kind: "tree",
      id: nodeId,
      storage: "file",
    }),
  );
  assertMountAuthorityCurrent(isCurrent);
  const touched = await updateNode(nodeId, {
    sourceMtime: sourceMtime ?? new Date().toISOString(),
  });
  assertMountAuthorityCurrent(isCurrent);
  // External file → app (IN) rewrites scene content in the DB and the live
  // editor reload runs with isApplyingExternalUpdate=true, so no doc.step is
  // recorded. Mark the sync and re-anchor the scene baseline at the chain tail
  // so later edits replay on the imported content (no RangeError).
  //
  // Defensive: this path is reached for file-content events (→ scene nodes),
  // but a folder also carries a sourceUri. change_events.sceneId is a valid FK
  // to ANY tree node (no flush-wedge), yet baselining a folder as an editor
  // scene would be a wasted, never-replayed snapshot — so skip positively-known
  // folders. A brand-new scene not yet in the store still proceeds.
  const knownNode = useTreeStore.getState().nodes?.find((n) => n.id === nodeId);
  if (knownNode?.nodeType !== "folder") {
    assertMountAuthorityCurrent(isCurrent);
    recordChangeEvent({
      domain: "mount",
      opType: "file.import",
      entityType: "scene",
      entityId: nodeId,
      sceneId: nodeId,
      projectId,
      payload: { sceneId: nodeId, charCount },
    });
    await rebaselineScenesAtTail(projectId, [nodeId]);
    assertMountAuthorityCurrent(isCurrent);
  }
  assertMountAuthorityCurrent(isCurrent);
  useTreeStore.getState().setCharCount(nodeId, charCount);
  await useTreeStore.getState().loadTree(projectId, workspaceOpenRevision);
  assertMountAuthorityCurrent(isCurrent);

  // 外部編集の取り込みはトーストを出さない無音イベントなので、
  // SR 利用者へ aria-live で通知する (WCAG 4.1.3)。
  assertMountAuthorityCurrent(isCurrent);
  announce(
    i18next.t("externalMount.a11y.fileImported", {
      name: basename(relPath),
      defaultValue: "外部ファイル「{{name}}」の変更を取り込みました",
    }),
  );

  // file-backed Scene でも schema 非依存の Codex 本文検出と チャット context
  // 再構築は実行する。Mention 拡張のような schema 依存処理は file-backed
  // editor 側で外しているのでここでは扱わない (see fileBackedEditorExtensions.ts)。
  assertMountAuthorityCurrent(isCurrent);
  scheduleBodyMentionScan({
    projectId,
    sceneId: nodeId,
    docJsonStr: pmJson,
    sceneVersion: contentVersion,
    // ファイルの時刻の書込みで進んだ後の値。走査はこの版のままの時だけ書く。
    sceneUpdatedAt: touched?.updatedAt ?? contentUpdatedAt,
  });
  const chatState = useChatStore.getState();
  if (chatState.activeSceneId === nodeId) {
    assertMountAuthorityCurrent(isCurrent);
    await chatState.refreshContextLayers().catch(() => {});
    assertMountAuthorityCurrent(isCurrent);
  }
}

async function handleFileAdded(
  root: ExternalRoot,
  relPath: string,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  workspaceOpenRevision?: number,
  markRootWide: () => void = () => {},
  markFailurePath: (relPath: string) => void = () => {},
  allowRecentRename = true,
): Promise<FileEventReconciliation> {
  assertMountAuthorityCurrent(isCurrent);
  cancelPendingArchive(root.id, relPath);
  let scan: ScanResult;
  let fileHash: string;
  try {
    beginDiskScan();
    scan = await mountApi.scanMount(root.id);
    assertMountAuthorityCurrent(isCurrent);
    const scannedFile = scan.files.find((file) => file.relPath === relPath);
    if (!scannedFile) return { kind: "none" };
    fileHash = await hashForDiskContent(scannedFile.content);
    assertMountAuthorityCurrent(isCurrent);
  } catch (error) {
    markRootWide();
    throw error;
  }
  const file = scan.files.find((f) => f.relPath === relPath);
  if (!file) return { kind: "none" };

  // recentDeletes は handleFileRemoved 側で hashForNode (pmJsonToMarkdown 経路)
  // で計算しているので、disk 側も同じ正規化経路の hashForDiskContent で揃える。
  const recent = recentDeletes.find(
    (d) =>
      d.rootId === root.id &&
      d.contentHash === fileHash &&
      Date.now() - d.at < RENAME_WINDOW_MS,
  );
  const rootWideFailure = failedFileEvents.get(externalRootWideKey(root.id));
  const requiresRootRecovery =
    rootWideFailure !== undefined && rootWideFailure.isAuthorityCurrent();
  if (recent && allowRecentRename && !requiresRootRecovery) {
    markFailurePath(recent.relPath);
    return await handleFileRenamed(
      root,
      recent.relPath,
      relPath,
      projectId,
      isCurrent,
      workspaceOpenRevision,
      markRootWide,
      markFailurePath,
    );
  }

  markRootWide();
  await withExternalTreeRefresh(async () => {
    await reconcileRoot(root, scan, projectId, isCurrent);
    assertMountAuthorityCurrent(isCurrent);
    await useTreeStore.getState().loadTree(projectId, workspaceOpenRevision);
    assertMountAuthorityCurrent(isCurrent);
  });
  return { kind: "root", rootId: root.id };
}

async function handleFileRemoved(
  root: ExternalRoot,
  relPath: string,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  workspaceOpenRevision?: number,
  authorityToken = 0,
): Promise<void> {
  assertMountAuthorityCurrent(isCurrent);
  const uri = buildSourceUri(root.id, relPath);
  const node = await findNodeByUri(uri, projectId, isCurrent);
  if (!node) return;

  // handleFileAdded 側で hashForDiskContent と比較するので、削除側も同じ正規化
  // 経路 (hashForNode) で計算する。parse 不能なら rename 候補から除外。
  // findNodeByUri (listAllNodes) の行は content を持たないため単発ロードで注入。
  const hash = await hashForNode({
    content: await loadSceneContent(node.id),
  });
  assertMountAuthorityCurrent(isCurrent);
  if (hash) {
    recentDeletes.push({
      rootId: root.id,
      relPath,
      contentHash: hash,
      at: Date.now(),
    });
  }

  const isDirty = useEditorSessionStore
    .getState()
    .dirtyDocumentIds.has(node.id);
  if (isDirty) {
    toast.warning(i18next.t("externalMount.toast.fileDeletedExternally"));
    return;
  }

  // Atomic saves (delete temp + rename) emit removed before added/changed.
  // Defer archive so tabs and tree nodes stay stable through the window.
  cancelPendingArchive(root.id, relPath);
  const capturedUri = uri;
  // 同じ登録先で待ち時間の重なる通知には、保留の判断だけを共有する。
  const batch = pendingArchives.find((p) => p.rootId === root.id)?.batch ?? {
    held: false,
  };
  const timer = setTimeout(() => {
    cancelPendingArchive(root.id, relPath);
    const keys = new Set([externalPathKey(root.id, relPath)]);
    const tracked = createTrackedFileEvent(
      keys,
      isCurrent,
      isQuiescenceLeaseActive("narrative-snapshot"),
    );
    let failureRevisionAtStart = fileEventFailureRevision;
    const archiveTask = beginRootFileEvent(
      root.id,
      authorityToken,
      async (): Promise<boolean> => {
        while (!canScheduleQuiescenceMutation()) {
          if (tracked.permitUnderQuiescence) {
            if (!isCurrent()) return false;
            return await schedulePreexistingParticipantMutation(() => {
              tracked.admitted = true;
              return executeDeferredArchive();
            });
          }
          const admission = await Promise.race([
            waitForQuiescenceMutationAdmission().then((allowed) => ({
              kind: "admission" as const,
              allowed,
            })),
            tracked.permitSignal.then(() => ({ kind: "permit" as const })),
          ]);
          if (admission.kind === "permit") continue;
          if (!admission.allowed) return false;
        }
        if (!isCurrent()) return false;
        tracked.grantQuiescencePermit();
        tracked.admitted = true;
        return await executeDeferredArchive();
      },
    );
    async function executeDeferredArchive(): Promise<boolean> {
      failureRevisionAtStart = fileEventFailureRevision;
      try {
        if (!isCurrent() || batch.held) return false;
        const nodes = await listAllNodes(projectId);
        assertMountAuthorityCurrent(isCurrent);
        const still = pickBySourceUri(nodes, capturedUri);
        if (!still || still.archivedAt) return true;
        const scan = await mountApi.scanMount(root.id);
        assertMountAuthorityCurrent(isCurrent);
        const paths = new Set(scan.files.map((file) => file.relPath));
        if (!scanAllowsArchive(root.id, nodes, paths)) {
          batch.held = true;
          return false;
        }
        if (paths.has(relPath)) return false;
        if (!(await confirmedAbsent(root.id, relPath, isCurrent))) return false;
        assertMountAuthorityCurrent(isCurrent);
        if (hasLocalSceneDraft(still.id) || hasReloadConflict(still.id))
          return false;
        await softArchiveNode(still.id);
        assertMountAuthorityCurrent(isCurrent);
        await useTreeStore
          .getState()
          .loadTree(projectId, workspaceOpenRevision);
        assertMountAuthorityCurrent(isCurrent);
        // dirty 経路と違いトーストを出さないため SR へ通知 (WCAG 4.1.3)。
        announce(
          i18next.t("externalMount.a11y.fileArchived", {
            name: basename(relPath),
            defaultValue:
              "外部で削除されたファイル「{{name}}」をアーカイブしました",
          }),
        );
        return true;
      } catch (err) {
        batch.held = true;
        if (!(err instanceof ExternalMountAuthoritySupersededError)) throw err;
        return false;
      }
    }
    const completedArchiveTask = archiveTask
      .then((reconciled) => {
        if (reconciled) {
          clearFileEventFailures(keys, failureRevisionAtStart);
        }
      })
      .catch((error: unknown) => {
        recordFileEventFailure(keys, error, isCurrent);
        throw error;
      });
    extendRootFileEventChain(root.id, authorityToken, completedArchiveTask);
    activeFileEvents.set(completedArchiveTask, tracked);
    void completedArchiveTask
      .catch((error: unknown) => {
        debugLog.error(
          "ExternalMount",
          "Deferred external archive failed",
          errorDetail(error),
        );
      })
      .finally(() => activeFileEvents.delete(completedArchiveTask));
  }, RENAME_WINDOW_MS);
  pendingArchives.push({ rootId: root.id, relPath, batch, timer });
}

async function handleFileRenamed(
  root: ExternalRoot,
  oldRelPath: string,
  newRelPath: string,
  projectId: string,
  isCurrent: MountAuthorityGuard,
  workspaceOpenRevision?: number,
  markRootWide: () => void = () => {},
  markFailurePath: (relPath: string) => void = () => {},
): Promise<FileEventReconciliation> {
  assertMountAuthorityCurrent(isCurrent);
  cancelPendingArchive(root.id, oldRelPath);
  cancelPendingArchive(root.id, newRelPath);
  const oldUri = buildSourceUri(root.id, oldRelPath);
  assertMountAuthorityCurrent(isCurrent);
  const nodes = await listAllNodes(projectId);
  assertMountAuthorityCurrent(isCurrent);
  const node = pickBySourceUri(nodes, oldUri);
  // 保管中の行は付け替えず、新しいパスを照合で扱う。
  if (!node || node.archivedAt) {
    return await handleFileAdded(
      root,
      newRelPath,
      projectId,
      isCurrent,
      workspaceOpenRevision,
      markRootWide,
      markFailurePath,
      false,
    );
  }
  const newUri = buildSourceUri(root.id, newRelPath);
  let parentId = node.parentId;
  if (dirname(oldRelPath) !== dirname(newRelPath)) {
    const newParentRel = dirname(newRelPath);
    const newParentUri =
      newParentRel === null
        ? buildMountFolderUri(root.id)
        : buildSourceUri(root.id, newParentRel);
    const newParent = nodes.find(
      (candidate) =>
        candidate.nodeType === "folder" &&
        candidate.sourceUri === newParentUri &&
        !candidate.archivedAt,
    );
    if (!newParent) {
      return await handleFileAdded(
        root,
        newRelPath,
        projectId,
        isCurrent,
        workspaceOpenRevision,
        markRootWide,
        markFailurePath,
        false,
      );
    }
    parentId = newParent.id;
  }
  assertMountAuthorityCurrent(isCurrent);
  await updateNode(node.id, {
    sourceUri: newUri,
    title: titleFromFilename(basename(newRelPath)),
    parentId,
    sortOrder: sortOrderForFilename(newRelPath),
  });
  assertMountAuthorityCurrent(isCurrent);
  moveDiskContent(node.id, oldUri, newUri);
  await useTreeStore.getState().loadTree(projectId, workspaceOpenRevision);
  assertMountAuthorityCurrent(isCurrent);
  toast.info(
    i18next.t("externalMount.toast.renamed", {
      title: titleFromFilename(basename(newRelPath)),
    }),
  );
  return {
    kind: "paths",
    keys: new Set([
      externalPathKey(root.id, oldRelPath),
      externalPathKey(root.id, newRelPath),
    ]),
  };
}

/** 同じ sourceUri の行が複数ある時は表示中を選び、無い時だけ保管中を選ぶ。 */
function pickBySourceUri(
  nodes: Awaited<ReturnType<typeof listAllNodes>>,
  uri: string,
) {
  return (
    nodes.find((n) => n.sourceUri === uri && !n.archivedAt) ??
    nodes.find((n) => n.sourceUri === uri)
  );
}

async function findNodeByUri(
  uri: string,
  projectId = getCurrentProjectId(),
  isCurrent: MountAuthorityGuard = () => true,
) {
  assertMountAuthorityCurrent(isCurrent);
  const nodes = await listAllNodes(projectId);
  assertMountAuthorityCurrent(isCurrent);
  return pickBySourceUri(nodes, uri);
}

/** @internal Exported for unit tests. */
export { applyExternalContent, confirmedAbsent };

/** 開いている画面の入力を捨てる。閉じた画面の下書きは、次に開いた時に選べるように持つ。 */
function discardOpenEdits(documentKey: DocumentKey): void {
  const kept = discardRegisteredDocumentDrafts(documentKey);
  discardOpenAutoSavesForDocument(documentKey, kept);
}

export async function resolveReloadConflict(
  choice: "keep-local" | "reload",
): Promise<void> {
  const conflict = useExternalRootStore.getState().conflicts[0];
  if (!conflict) return;
  const { sceneId, rootId, relPath, incomingContent } = conflict;
  const uri = buildSourceUri(rootId, relPath);
  const isPending = () =>
    useExternalRootStore.getState().conflicts.includes(conflict);
  // 答えた競合だけを外す（答えている間に置き換わった新しい競合は残す）。
  const settle = () =>
    useExternalRootStore.setState((s) => ({
      conflicts: s.conflicts.filter((c) => c !== conflict),
    }));
  if (choice === "reload") {
    if (!canScheduleQuiescenceMutation()) return;
    const documentKey: DocumentKey = {
      kind: "tree",
      id: sceneId,
      storage: "file",
    };

    await runExclusiveDocumentMutation(
      documentKey,
      async ({ markAuthoritativeMutation }) => {
        const refreshConflict = async (disk: string) => {
          const incomingMtime = await mountApi.getExternalFileMtime(
            rootId,
            relPath,
          );
          if (isPending()) {
            useExternalRootStore.getState().enqueueConflict({
              ...conflict,
              incomingContent: disk,
              incomingMtime,
            });
          }
        };
        // 表示した本文と違えば、書き戻し予約も下書きも残す。
        const disk = await mountApi.readExternalFile(rootId, relPath);
        if (disk !== incomingContent) return refreshConflict(disk);

        await awaitPendingSceneContentWrite(sceneId);
        // 復旧用の本文を読めない場合は、元の予約を取り消さない。
        const pendingContent = hasPendingWriteBack(sceneId)
          ? await loadSceneContent(sceneId)
          : undefined;
        let latest: string;
        let writtenMtime: string | undefined;
        let written = false;
        try {
          await cancelWriteBack(sceneId);
          await awaitPendingSceneContentWrite(sceneId);
          await cancelWriteBack(sceneId);

          // 取消しを待つ間の変更を拾い、照合から書込み開始までは await を挟まない。
          latest = await mountApi.readExternalFile(rootId, relPath);
          if (latest === incomingContent) {
            useExternalRootStore.getState().mutePath(rootId, relPath);
            writtenMtime = await mountApi.writeExternalFile(
              rootId,
              relPath,
              incomingContent,
              latest,
            );
            written = true;
          }
        } catch (error) {
          if (
            error instanceof IpcInvokeError &&
            error.code === "EXTERNAL_MOUNT_WRITE_CONFLICT"
          ) {
            toast.error(i18next.t("externalMount.toast.writeConflict"));
          }
          throw error;
        } finally {
          if (!written && pendingContent !== undefined) {
            scheduleWriteBack(sceneId, uri, pendingContent);
          }
        }
        if (!written) return refreshConflict(latest);

        let databaseReplaced = false;
        try {
          await applyExternalContent(
            sceneId,
            rootId,
            relPath,
            incomingContent,
            writtenMtime,
            getCurrentProjectId(),
            () => true,
            undefined,
            () => {
              databaseReplaced = true;
              markAuthoritativeMutation();
              // file を選んだので、ビートの未保存の編集も本文と一緒に捨てる。
              discardBeatEdits(sceneId);
            },
          );
        } catch (error) {
          if (databaseReplaced) {
            discardOpenEdits(documentKey);
          } else if (pendingContent !== undefined) {
            scheduleWriteBack(sceneId, uri, pendingContent);
          }
          throw error;
        }
        discardOpenEdits(documentKey);
      },
      { didMutate: () => false },
    );
    settle();
    return;
  }
  // 書き出しの予約まで競合を保ち、その間のマウント解除を止める。
  await awaitPendingSceneContentWrite(sceneId);
  if (!isPending()) return;
  const content = await loadSceneContent(sceneId);
  if (!isPending()) return;
  if (content !== "{}") {
    acceptDiskContent(sceneId, uri, incomingContent);
    scheduleWriteBack(sceneId, uri, content);
  }
  settle();
}
