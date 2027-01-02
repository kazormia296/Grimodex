import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  markStart,
  markEnd,
  recordCounter,
  recordSerializedByteCounter,
} from "@/lib/perfLog";
import { countSceneBodyChars } from "@/features/editor/charCountForBody";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import {
  beatDocFromJson,
  beatDocOf,
  recordUnplacedBeatBasis,
  trackBodySave,
} from "@/features/editor/beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import {
  saveSceneContentInner,
  type DerivedPreviews,
} from "@/features/tree/api";
import { serializeSceneWrite } from "@/features/tree/pendingSceneWrites";
import { useTreeStore } from "@/features/tree/treeStore";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { scheduleWriteBack } from "@/features/external-mount/writeBack";
import { saveAuthorshipSpans } from "@/features/attribution/api";
import {
  getSceneForeshadowBaseVersions,
  saveForeshadowAnchors,
} from "@/features/foreshadow/saveAnchors";
import {
  publishAuthoritativeForeshadowRows,
  setForeshadowBodyWriter,
} from "@/features/foreshadow/authoritativeRows";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import { saveAnnotationAnchors } from "@/features/post-effect/syncAnnotations";
import { extractBeatMentions } from "@/features/editor/beat/extractBeatMentions";
import { upsertSceneBeatMentions } from "@/features/editor/beat/mentionApi";
import { extractBeatPovOverrides } from "@/features/editor/beat/extractBeatPovOverrides";
import { upsertSceneBeatPovOverrides } from "@/features/editor/beat/beatPovCacheApi";
import { useChatStore } from "@/features/chat/chatStore";
import { scheduleCommittedSceneIndex } from "@/features/semantic-search/sceneIndexAfterSave";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import { isVersionConflictError } from "@/lib/versionConflict";
import { isElectron } from "@/lib/shell";
import {
  deriveSceneAiRatio,
  deriveSceneBodySnapshot,
} from "./sceneBodySnapshot";
import {
  applyProseStageWithSceneBody,
  revertProseStageWithSceneBody,
  saveSceneBodyBundle,
  type SaveSceneBodyBundlePayload,
  type SaveSceneBodyBundleResult,
} from "./sceneBodyBundleApi";
import {
  SCENE_BODY_NOT_DISPATCHED,
  type CanDispatchSceneBody,
  type SceneBodyNotDispatched,
} from "./sceneBodyDispatch";
import {
  saveSceneBodyBundleWithRetry,
  type SceneBodyBaseline,
} from "./sceneBodySaveRetry";
import { bumpMatrixDataVersion } from "@/features/matrix/matrixDataVersion";
import { listCodexMatchTargets } from "@/features/codex/api";
import {
  readBodyMentionFingerprint,
  recordBodyMentionScans,
} from "@/features/codex/bodyMentionIndexState";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import { rescanMatcherGuard } from "@/features/codex/mentionRescanSource";
import { upsertSceneBodyMentions } from "@/features/editor/beat/bodyMentionApi";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { publishSceneBodyCommit } from "@/lib/sceneBodyCommitRegistry";
import {
  nextTreeNodeMutationTimestamp,
  publishTreeNodeMutation,
} from "@/lib/treeNodeMutationRegistry";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { IpcInvokeError, isIpcLifecycleCancellation } from "@/lib/tauri";
import { scheduleEditorAnalysisTask } from "@/lib/editorAnalysisScheduler";
import {
  getRecorderSessionId,
  recordChangeEvent,
} from "@/features/timelapse/recorder";
import { getTimelapseGenesisDegradation } from "@/features/timelapse/genesisBarrier";
import {
  runOrdinaryTimelapseBodyReplacement,
  runTimelapseBodyWrite,
  runTimelapseEditorBodyWrite,
  runOrdinaryTimelapseMutation,
  type TimelapseDocumentIdentity,
} from "@/features/timelapse/bodyWriteMode";
import type {
  TimelapseCoverageProof,
  TimelapseDocumentRef,
} from "@/features/timelapse/documentCoverage";
import type { RemovedForeshadowMarks } from "@/../electron/shared/removedForeshadowMarks";

export interface BodyMentionScanRequest {
  projectId: string;
  sceneId: string;
  docJsonStr: string;
  sceneVersion: number;
  sceneUpdatedAt: string;
}

export interface PersistedSceneBody {
  contentJson: string;
  contentVersion: number;
  contentUpdatedAt: string;
  rebasedBaseVersion?: number;
  proseReverted?: true;
  foreshadowRows: ForeshadowRow[];
  /** この保存で伝えた、消した伏線の印。伝えない保存では付かない。 */
  removedForeshadowMarks?: RemovedForeshadowMarks;
}

export interface PersistSceneBodyOptions {
  /** Loaded scene version for editor OCC; omit for authoritative headless writes. */
  baseVersion?: number;
  sceneBodyBaseline?: SceneBodyBaseline;
  /** Maintenance provenance for the Native Change Feed transaction. */
  origin?: "human" | "ai-apply";
  /**
   * Replayable steps for an off-screen mutation. Electron commits these as
   * the canonical Change Event in the same transaction as the scene body.
   */
  timelapseSteps?: readonly unknown[];
  /** Accepted doc.step capability from the loaded editor transaction stream. */
  timelapseDocument?: TimelapseDocumentRef;
  /** Structural scene identity used by replacement fallback. */
  timelapseDocumentIdentity?: TimelapseDocumentIdentity;
  /** Draft admitted before a lifecycle lease began draining autosaves. */
  preexistingDraft?: boolean;
  /**
   * 呼び手が「作者自身の editor の autosave」だと明示する判別子（EAR-1）。
   * 付けると fence も文書 lease も取らず、editor を read-only にしない
   * （recorder の capture hold で doc.step と本文 snapshot の順序を守る）。
   * 既定は「外部の書き換え」で、付け忘れは従来の fence に倒れる。
   * `timelapseDocumentIdentity` が無いときも従来の fence に倒れる
   * （推測した identity では hold の key が step の key と食い違いうるため）。
   */
  writer?: "editor-autosave";
  /** 作者がその画面で消した伏線の印。作者の通常の保存でだけ送る。 */
  removedForeshadowMarks?: RemovedForeshadowMarks;
  /**
   * 未配置ビート（`tree_nodes.unplaced_beats_doc` の値そのもの）。読めない列は原文を
   * 渡し、更新しない。通常は editor の保存は呼ぶ時点の共有の置き場から、
   * 画面を持たない書き手は本文と同じ読みから取る（読み込んでいない場面の置き場は空）。
   */
  unplacedBeatsDoc: string;
  /**
   * この本文が当てた提案（`prose_staging`）の id。Electron の経路だけが見る。
   * 渡すと、本文と提案の確定を同じ transaction で書く（`baseVersion` が要る）。
   */
  proseStagingId?: string;
  proseRevertStagingId?: string;
  beforeStagedProseSend?: () => void;
  canDispatch?: undefined;
}

type GuardedSceneBodyOptions = Omit<PersistSceneBodyOptions, "canDispatch"> & {
  /** 検査の間の失効も含め、一度失効したら以後 true を返さない判定を渡す。 */
  canDispatch: CanDispatchSceneBody;
  proseStagingId?: never;
  beforeStagedProseSend?: never;
};

type SceneCommit =
  | (DerivedPreviews & Omit<PersistedSceneBody, "contentJson">)
  | SceneBodyNotDispatched;

async function revertSceneBody(
  stagingId: string,
  body: SaveSceneBodyBundlePayload & { origin: "human"; baseVersion: number },
  canDispatch?: CanDispatchSceneBody,
): Promise<
  | (SaveSceneBodyBundleResult & { proseReverted?: true })
  | SceneBodyNotDispatched
> {
  try {
    const result = canDispatch
      ? await revertProseStageWithSceneBody(stagingId, body, canDispatch)
      : await revertProseStageWithSceneBody(stagingId, body);
    if (result === SCENE_BODY_NOT_DISPATCHED) return result;
    return { ...result, proseReverted: true };
  } catch (error) {
    // Do not retry a transport rejection: the revert may already have committed.
    if (
      error instanceof IpcInvokeError &&
      (error.outcome !== "failed" || error.cause !== undefined)
    )
      throw error;
    const message = rootCause(error);
    if (
      isVersionConflictError(error) ||
      /scene content conflict|FORESHADOW_VERSION_MISMATCH/.test(message) ||
      !/staging entry is not in accepted status|deferred/.test(message)
    )
      throw error;
    return canDispatch
      ? saveSceneBodyBundle(body, canDispatch)
      : saveSceneBodyBundle(body);
  }
}

/** 読めない形の preview は null。保存済みの列と preview は Native が保持する。 */
function previewOfUnplacedBeatsDoc(unplacedBeatsDoc: string) {
  try {
    return buildUnplacedBeatPreview(JSON.parse(unplacedBeatsDoc));
  } catch {
    return buildUnplacedBeatPreview([]);
  }
}

interface ScheduledBodyMentionScan extends BodyMentionScanRequest {
  workspaceIdentity: WorkspaceIdentity | null;
}

const pendingBodyMentionScans = new Map<string, ScheduledBodyMentionScan>();
const bodyMentionScanTimers = new Map<string, ReturnType<typeof setTimeout>>();
const bodyMentionScanTasks = new Map<string, Promise<void>>();

function isBodyMentionScanAuthoritative(
  request: ScheduledBodyMentionScan,
): boolean {
  if (request.workspaceIdentity) {
    return isCurrentWorkspaceIdentity(request.workspaceIdentity);
  }
  return getCurrentWorkspaceIdentity() === null;
}

type AiRatioRefresh =
  | { kind: "precomputed"; value: number | undefined }
  | { kind: "database" }
  | { kind: "skip" };

interface PostSaveDerivedRefreshRequest {
  sceneId: string;
  projectId: string;
  workspaceIdentity: WorkspaceIdentity | null;
  aiRatio: AiRatioRefresh;
  refreshContextLayers: boolean;
}

function isPostSaveAuthorityCurrent(
  request: PostSaveDerivedRefreshRequest,
): boolean {
  const sameWorkspace = request.workspaceIdentity
    ? isCurrentWorkspaceIdentity(request.workspaceIdentity)
    : getCurrentWorkspaceIdentity() === null;
  return (
    sameWorkspace && useTreeStore.getState().projectId === request.projectId
  );
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Keep non-authoritative projections out of the durable save task. The latest
 * save for a scene replaces a pending refresh, and workspace/project checks
 * prevent a delayed result from publishing after a switch.
 */
function schedulePostSaveDerivedRefresh(
  request: PostSaveDerivedRefreshRequest,
): void {
  const workspaceKey = request.workspaceIdentity
    ? `${request.workspaceIdentity.path}:${request.workspaceIdentity.openRevision}`
    : "browser";
  recordCounter("editor.postSave.derived.scheduled");
  scheduleEditorAnalysisTask({
    key: `derived-save:${workspaceKey}:${request.projectId}:${request.sceneId}`,
    kind: "derived",
    delayMs: 0,
    run: async () => {
      recordCounter("editor.postSave.derived.started");
      try {
        if (!isPostSaveAuthorityCurrent(request)) return;

        if (request.aiRatio.kind !== "skip") {
          markStart("editor.postSave.refreshAiRatio");
          try {
            const treeState = useTreeStore.getState();
            if (request.aiRatio.kind === "precomputed") {
              treeState.setAiRatio(request.sceneId, request.aiRatio.value);
            } else {
              await treeState.refreshAiRatio(request.sceneId);
            }
          } catch {
            // A derived badge refresh must not turn a committed save into an
            // error. The next tree hydration or save refreshes it again.
          } finally {
            markEnd("editor.postSave.refreshAiRatio");
          }
        }

        if (!request.refreshContextLayers) return;
        // Let the AI-ratio store notification and its React subscribers commit
        // before context preparation begins. This is a real event-loop boundary,
        // not merely another Promise microtask.
        await yieldToMainThread();
        if (!isPostSaveAuthorityCurrent(request)) return;
        const chatState = useChatStore.getState();
        if (chatState.activeSceneId !== request.sceneId) return;

        markStart("editor.postSave.refreshContextLayers");
        try {
          await chatState.refreshContextLayers();
        } catch {
          // Context is rebuilt again before send; preserve the committed save.
        } finally {
          markEnd("editor.postSave.refreshContextLayers");
        }
      } finally {
        recordCounter("editor.postSave.derived.settled");
      }
    },
  });
}

async function runBodyMentionScan(sceneId: string): Promise<void> {
  const existing = bodyMentionScanTasks.get(sceneId);
  if (existing) return existing;

  const timer = bodyMentionScanTimers.get(sceneId);
  if (timer) clearTimeout(timer);
  bodyMentionScanTimers.delete(sceneId);
  const current = pendingBodyMentionScans.get(sceneId);
  pendingBodyMentionScans.delete(sceneId);
  if (!current) return;

  const task = (async () => {
    recordCounter("editor.postSave.bodyMention.started");
    markStart("editor.postSave.bodyMention");
    try {
      if (!isBodyMentionScanAuthoritative(current)) return;
      // 作業場の切り替え中は読み取り IPC を追加できない。その前に始めた走査が言及の行を
      // 更新できるよう、項目と世代の読み取りを同時に送る。
      const entriesRead = listCodexMatchTargets(current.projectId);
      const [allEntries, fingerprint] = await Promise.all([
        entriesRead,
        readBodyMentionFingerprint(current.projectId, entriesRead),
      ]);
      if (allEntries.length === 0 || !isBodyMentionScanAuthoritative(current)) {
        return;
      }
      // 補いの走査は場面だけを見るので、ノートは前提を付けずに書く。
      if (
        useTreeStore
          .getState()
          .nodes?.find((node) => node.id === current.sceneId)?.nodeType ===
        "note"
      ) {
        await upsertSceneBodyMentions(
          current.sceneId,
          current.docJsonStr,
          allEntries,
        );
        return;
      }
      // 読んだ後に別の窓が本文か項目を書いていたら、その新しい行を古い結果で置き換えない。
      const revision = {
        version: current.sceneVersion,
        updatedAt: current.sceneUpdatedAt,
      };
      const matcherGuard = rescanMatcherGuard(current.projectId, allEntries);
      await upsertSceneBodyMentions(
        current.sceneId,
        current.docJsonStr,
        allEntries,
        undefined,
        revision,
        matcherGuard,
      );
      if (!isBodyMentionScanAuthoritative(current)) return;
      const recorded = await recordBodyMentionScans(
        current.projectId,
        fingerprint,
        [{ sceneId: current.sceneId, ...revision }],
        matcherGuard,
      );
      // 書かなかった分は、次の保存の走査が控えていなければ、補いの走査を 1 回予約する。
      if (
        !recorded &&
        !pendingBodyMentionScans.has(current.sceneId) &&
        isBodyMentionScanAuthoritative(current)
      ) {
        scheduleMentionBackfill(current.projectId);
      }
    } catch (error) {
      if (
        !isIpcLifecycleCancellation(error) &&
        isBodyMentionScanAuthoritative(current)
      ) {
        debugLog.error(
          "persistSceneBody",
          "upsertSceneBodyMentions failed",
          errorDetail(error),
        );
      }
    } finally {
      recordCounter("editor.postSave.bodyMention.settled");
      markEnd("editor.postSave.bodyMention");
    }
  })();
  bodyMentionScanTasks.set(sceneId, task);
  try {
    await task;
  } finally {
    if (bodyMentionScanTasks.get(sceneId) === task) {
      bodyMentionScanTasks.delete(sceneId);
    }
    if (
      pendingBodyMentionScans.has(sceneId) &&
      !bodyMentionScanTimers.has(sceneId)
    ) {
      bodyMentionScanTimers.set(
        sceneId,
        setTimeout(() => void runBodyMentionScan(sceneId), 0),
      );
    }
  }
}

async function flushBodyMentionScans(): Promise<void> {
  for (;;) {
    for (const timer of bodyMentionScanTimers.values()) clearTimeout(timer);
    bodyMentionScanTimers.clear();
    for (const sceneId of pendingBodyMentionScans.keys()) {
      if (!bodyMentionScanTasks.has(sceneId)) {
        void runBodyMentionScan(sceneId);
      }
    }
    const tasks = [...bodyMentionScanTasks.values()];
    if (tasks.length > 0) await Promise.all(tasks);
    if (
      pendingBodyMentionScans.size === 0 &&
      bodyMentionScanTimers.size === 0 &&
      bodyMentionScanTasks.size === 0
    ) {
      return;
    }
  }
}

/**
 * Coalesce scene-body mention scans without borrowing the Codex panel's
 * filter-dependent collection. The complete project projection is resolved at
 * execution time so live saves and external imports use the same authority.
 */
export function scheduleBodyMentionScan(request: BodyMentionScanRequest): void {
  const { sceneId } = request;
  recordCounter("editor.postSave.bodyMention.scheduled");
  pendingBodyMentionScans.set(sceneId, {
    ...request,
    workspaceIdentity: getCurrentWorkspaceIdentity(),
  });
  if (bodyMentionScanTimers.has(sceneId) || bodyMentionScanTasks.has(sceneId)) {
    return;
  }

  bodyMentionScanTimers.set(
    sceneId,
    setTimeout(() => void runBodyMentionScan(sceneId), 0),
  );
}

/** @internal */
export function _resetBodyMentionScanSchedulerForTests(): void {
  for (const timer of bodyMentionScanTimers.values()) clearTimeout(timer);
  pendingBodyMentionScans.clear();
  bodyMentionScanTimers.clear();
  bodyMentionScanTasks.clear();
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("scene-body-mention-scans"),
  stage: "scoped-mutations",
  flush: flushBodyMentionScans,
  discard: _resetBodyMentionScanSchedulerForTests,
});

/**
 * Persist a scene body document and orchestrate every doc-derived side-effect.
 *
 * This is the single source of truth for "a scene body changed" — extracted
 * verbatim from EditorPane.coreSave's scene branch so that BOTH the live editor
 * and any off-screen / headless writer (e.g. agent auto-apply) run the exact
 * same cascade. Duplicating this logic is what historically caused provenance
 * (`source='ai'`) and cache drift, so all writers must funnel through here.
 *
 * `doc` is the ProseMirror document to persist (the live editor passes
 * `editor.state.doc`; a headless writer passes a `Node.fromJSON(...)` it has
 * mutated). `editor.getJSON()` is equivalent to `doc.toJSON()`, so the doc node
 * alone is sufficient.
 *
 * Side-effects covered: scene content + char_count + beat previews
 * (saveSceneContentInner — content と full-replace cascade は per-scene write
 * チェーンの単一単位として実行される)、file-backed write-back, authorship_spans,
 * foreshadow anchors, post-effect annotation anchors, beat mentions / POV
 * cache, body codex mentions, AI-ratio refresh, chat context-layer refresh,
 * and the debounced semantic re-index. The top-level `editor.coreSave` perf
 * span is owned by the caller, not this function.
 *
 * 値は確定、印は書込みなし（未発行、または未書込みが確定した拒否の後に停止）。
 * 失敗・成否不明は例外。発行後に判定が閉じても、その発行の応答は取り消さない。
 */
export function persistSceneBody(
  id: string,
  doc: ProseMirrorNode,
  options: GuardedSceneBodyOptions,
): Promise<PersistedSceneBody | SceneBodyNotDispatched>;
export function persistSceneBody(
  id: string,
  doc: ProseMirrorNode,
  options: PersistSceneBodyOptions,
): Promise<PersistedSceneBody>;
export async function persistSceneBody(
  id: string,
  doc: ProseMirrorNode,
  options: PersistSceneBodyOptions | GuardedSceneBodyOptions,
): Promise<PersistedSceneBody | SceneBodyNotDispatched> {
  const { canDispatch } = options;
  const { projectId } = useTreeStore.getState();
  const workspaceIdentity = getCurrentWorkspaceIdentity();

  const fileBackedUri = useTreeStore
    .getState()
    .nodes.find((n) => n.id === id)?.sourceUri;
  const isFileBacked = !!fileBackedUri && isFileBackedNode(fileBackedUri);
  const useNativeBundle = isElectron();
  // 書く列が、書く時点の置き場と同じ時だけ、書いた列を基点にする（W10a-1 の R5）。
  // DB の値をそのまま運ぶ書込み（自動反映）は、置き場と違えば基点にしない。
  const writtenBasis = beatDocFromJson(options.unplacedBeatsDoc);
  const basisOnSuccess =
    writtenBasis !== null &&
    writtenBasis === beatDocOf(useUnplacedBeatsStore.getState().getBeats(id))
      ? writtenBasis
      : null;

  let nativeSnapshot: ReturnType<typeof deriveSceneBodySnapshot> | null = null;
  let charCount: number;
  let unplacedBeatsDoc: string;
  let sceneJsonStr: string;
  if (useNativeBundle) {
    markStart("editor.coreSave.deriveSnapshot");
    nativeSnapshot = {
      ...deriveSceneBodySnapshot(doc, [], !isFileBacked),
      unplacedBeatsDoc: options.unplacedBeatsDoc,
      ...previewOfUnplacedBeatsDoc(options.unplacedBeatsDoc),
    };
    markEnd("editor.coreSave.deriveSnapshot");
    charCount = nativeSnapshot.charCount;
    unplacedBeatsDoc = nativeSnapshot.unplacedBeatsDoc;
    sceneJsonStr = nativeSnapshot.contentJson;
  } else {
    // Browser fallback and the frozen Tauri compatibility shell retain the
    // existing per-service path. Electron uses the domain bundle below.
    markStart("editor.coreSave.countChars");
    charCount = countSceneBodyChars(doc);
    markEnd("editor.coreSave.countChars");
    unplacedBeatsDoc = options.unplacedBeatsDoc;
    markStart("editor.coreSave.getJSON");
    sceneJsonStr = JSON.stringify(doc.toJSON());
    markEnd("editor.coreSave.getJSON");
  }
  // Payload size is recorded separately from elapsed serialization time. UTF-8
  // bytes match the bridge/SQLite payload more closely than JavaScript UTF-16
  // code units, especially for the canonical Japanese long-scene fixture.
  recordSerializedByteCounter("editor.coreSave.serializeBytes", sceneJsonStr);

  // content 書き込みと full-replace cascade (authorship / foreshadow /
  // annotation anchors) を **単一のチェーン単位** として実行する。cascade を
  // チェーン外に置くと、並行する persist が非公平 mutex の barge で割り込み
  // 「新 content + 旧 spans」(オフセットずれ = 帰属追跡の破壊、full-replace
  // なので検出不能) が黙って確定しうる (M3 review I1)。チェーン単位の内側では
  // 非チェーンの saveSceneContentInner を使う — 公開 saveSceneContent を呼ぶと
  // 同一チェーンへの自己 await でデッドロックする。file-backed scene は
  // schema 依存 cascade をスキップする既存挙動を維持 (単位は content のみ)。
  const removedForeshadowMarks =
    nativeSnapshot &&
    options.writer === "editor-autosave" &&
    options.origin !== "ai-apply" &&
    options.proseStagingId === undefined &&
    !options.proseRevertStagingId &&
    !isFileBacked
      ? options.removedForeshadowMarks
      : undefined;
  const commitScene = (coverage?: TimelapseCoverageProof) =>
    serializeSceneWrite<SceneCommit>(id, async () => {
      if (canDispatch && !canDispatch()) return SCENE_BODY_NOT_DISPATCHED;
      markStart("editor.coreSave.invokeSave");
      // Generate one authoritative renderer-wide tree token for both the native
      // bundle and the browser fallback. Native must not independently sample
      // wall clock time after the JS monotonic clock has advanced past it.
      const contentUpdatedAt = nextTreeNodeMutationTimestamp();
      const timelapseSteps = getTimelapseGenesisDegradation(projectId)
        ? undefined
        : options.timelapseSteps;
      let previews: DerivedPreviews & {
        rebasedBaseVersion?: number;
        proseReverted?: true;
      };
      let foreshadowRows: ForeshadowRow[] = [];
      if (nativeSnapshot) {
        recordCounter("editor.coreSave.domainIpc");
        const requestId = crypto.randomUUID();
        // 番号は renderer の一覧専用。保存用の payload には含めない。
        const { unplacedBeatIds, ...snapshot } = nativeSnapshot;
        const payload: SaveSceneBodyBundlePayload = {
          ...snapshot,
          foreshadowBaseVersions: {
            ...getSceneForeshadowBaseVersions(id, doc),
            ...nativeSnapshot.foreshadowBaseVersions,
          },
          sceneId: id,
          projectId,
          requestId,
          sessionId: getRecorderSessionId(),
          eventUid: requestId,
          origin: options.origin ?? "human",
          ...(timelapseSteps !== undefined && { timelapseSteps }),
          ...(coverage ? { timelapseDocStepCoverage: coverage } : {}),
          includeSidecars: !isFileBacked,
          updatedAt: contentUpdatedAt,
          ...(options.baseVersion !== undefined && {
            baseVersion: options.baseVersion,
          }),
          ...(removedForeshadowMarks && { removedForeshadowMarks }),
        };
        options.beforeStagedProseSend?.();
        let bundledPreviews;
        if (options.proseStagingId !== undefined) {
          bundledPreviews = await applyProseStageWithSceneBody(
            options.proseStagingId,
            payload,
          );
        } else if (
          options.proseRevertStagingId &&
          !isFileBacked &&
          payload.baseVersion !== undefined
        ) {
          bundledPreviews = await revertSceneBody(
            options.proseRevertStagingId,
            { ...payload, origin: "human", baseVersion: payload.baseVersion },
            canDispatch,
          );
        } else if (options.sceneBodyBaseline) {
          const baseline = options.sceneBodyBaseline;
          bundledPreviews = canDispatch
            ? await saveSceneBodyBundleWithRetry(
                payload,
                baseline,
                workspaceIdentity,
                canDispatch,
              )
            : await saveSceneBodyBundleWithRetry(
                payload,
                baseline,
                workspaceIdentity,
              );
        } else {
          bundledPreviews = canDispatch
            ? await saveSceneBodyBundle(payload, canDispatch)
            : await saveSceneBodyBundle(payload);
        }
        if (bundledPreviews === SCENE_BODY_NOT_DISPATCHED) {
          markEnd("editor.coreSave.invokeSave");
          return bundledPreviews;
        }
        recordCounter(
          "editor.coreSave.dbTransaction",
          bundledPreviews.dbTransactionCount,
        );
        previews = { ...bundledPreviews, unplacedBeatIds };
        foreshadowRows = bundledPreviews.foreshadowRows;
      } else {
        previews = await saveSceneContentInner(id, {
          content: sceneJsonStr,
          ...(writtenBasis !== null && { unplacedBeatsDoc }),
          charCount,
          updatedAt: contentUpdatedAt,
          ...(options.baseVersion !== undefined && {
            baseVersion: options.baseVersion,
          }),
        });
        // The Web Editor compatibility path has no Native transaction that can
        // adopt replay steps. Preserve its existing replay behavior after the
        // fallback domain write; Electron never takes this non-atomic branch.
        if (timelapseSteps !== undefined) {
          recordChangeEvent({
            domain: "editor",
            opType: "doc.step",
            projectId,
            sceneId: id,
            entityType: "scene",
            entityId: id,
            payload: { steps: timelapseSteps },
          });
        }
      }
      // 書いた列を基点にする（W10a-1 の R5）。書いた列が、書く時点の置き場と同じ時だけ。
      if (basisOnSuccess !== null) {
        recordUnplacedBeatBasis(id, previews.contentVersion, basisOnSuccess);
      }
      markEnd("editor.coreSave.invokeSave");
      // Publish immediately after the authoritative content commit, before
      // fallible derived side effects. Chronicle and other read-only consumers
      // must invalidate even when a later authorship/anchor/cache write rejects.
      if (workspaceIdentity && projectId) {
        // The native bundle bypasses tree/api.ts, so publish its authoritative
        // row token here. The Drizzle fallback publishes inside
        // saveSceneContentInner and must not be emitted twice.
        if (nativeSnapshot) {
          publishTreeNodeMutation({
            workspacePath: workspaceIdentity.path,
            workspaceOpenRevision: workspaceIdentity.openRevision,
            projectId,
            nodeId: id,
            updatedAt: previews.contentUpdatedAt,
          });
        }
        publishSceneBodyCommit({
          workspacePath: workspaceIdentity.path,
          openRevision: workspaceIdentity.openRevision,
          projectId,
          sceneId: id,
          contentVersion: previews.contentVersion,
        });
      }
      if (nativeSnapshot && !isFileBacked) {
        // The former POV cache helper bumped this revision after its DB writes.
        // The bundle owns those writes now, so publish once after commit.
        bumpMatrixDataVersion();
      } else if (!nativeSnapshot && !isFileBacked) {
        markStart("editor.coreSave.saveAuthorship");
        await saveAuthorshipSpans(id, doc);
        markEnd("editor.coreSave.saveAuthorship");
        markStart("editor.coreSave.saveForeshadow");
        foreshadowRows = await saveForeshadowAnchors(id, doc);
        markEnd("editor.coreSave.saveForeshadow");
        markStart("editor.coreSave.saveAnnotations");
        await saveAnnotationAnchors(projectId, id, doc);
        markEnd("editor.coreSave.saveAnnotations");

        // Beat-derived caches are whole-set replacements (insert desired rows,
        // then prune stale rows). They must settle inside the same per-scene
        // chain as content: otherwise an older save can finish pruning after a
        // newer save and restore the old mention / POV set.
        markStart("editor.coreSave.extractBeatMentions");
        const beatMentions = extractBeatMentions(doc);
        markEnd("editor.coreSave.extractBeatMentions");
        markStart("editor.coreSave.upsertBeatMentions");
        try {
          await upsertSceneBeatMentions(id, beatMentions);
        } catch (e) {
          debugLog.error(
            "persistSceneBody",
            "upsertSceneBeatMentions failed",
            errorDetail(e),
          );
        } finally {
          markEnd("editor.coreSave.upsertBeatMentions");
        }

        markStart("editor.coreSave.extractBeatPovOverrides");
        const beatPovOverrides = extractBeatPovOverrides(doc);
        markEnd("editor.coreSave.extractBeatPovOverrides");
        markStart("editor.coreSave.upsertBeatPovOverrides");
        try {
          await upsertSceneBeatPovOverrides(id, beatPovOverrides);
        } catch (e) {
          debugLog.error(
            "persistSceneBody",
            "upsertSceneBeatPovOverrides failed",
            errorDetail(e),
          );
        } finally {
          markEnd("editor.coreSave.upsertBeatPovOverrides");
        }
      }
      publishAuthoritativeForeshadowRows(foreshadowRows, true);
      return { ...previews, foreshadowRows };
    });
  const documentIdentity: TimelapseDocumentIdentity =
    options.timelapseDocumentIdentity ?? {
      projectId,
      domain: "editor",
      entityType: "scene",
      entityId: id,
      storage: isFileBacked ? "file" : "database",
    };
  // The author's diff already blocks editing while its replay steps are committed.
  const isManualProseApply =
    options.proseStagingId !== undefined &&
    options.writer === "editor-autosave" &&
    options.origin !== "ai-apply";
  const didCommit = (value: SceneCommit) => value !== SCENE_BODY_NOT_DISPATCHED;
  const callbacks = {
    commit: commitScene,
    project: async (value: SceneCommit): Promise<SceneCommit> => value,
    ...(canDispatch && {
      beforeFlush: () =>
        canDispatch()
          ? undefined
          : ({ committed: SCENE_BODY_NOT_DISPATCHED } as const),
      didCommit,
    }),
  };
  const committedScene = nativeSnapshot
    ? options.timelapseSteps !== undefined && !isManualProseApply
      ? runOrdinaryTimelapseBodyReplacement(
          {
            projectId,
            documentIdentity,
            ...(options.preexistingDraft ? { preexistingDraft: true } : {}),
          },
          callbacks,
        )
      : options.writer === "editor-autosave" &&
          options.timelapseDocumentIdentity
        ? runTimelapseEditorBodyWrite(
            {
              projectId,
              allowDegraded: true,
              documentIdentity,
              ...(options.preexistingDraft ? { preexistingDraft: true } : {}),
            },
            callbacks,
          )
        : options.timelapseDocument
          ? runTimelapseBodyWrite(
              {
                projectId,
                allowDegraded: true,
                coverageReceipt: options.timelapseDocument,
                documentIdentity,
                content: sceneJsonStr,
                ...(options.preexistingDraft ? { preexistingDraft: true } : {}),
              },
              callbacks,
            )
          : runOrdinaryTimelapseBodyReplacement(
              {
                projectId,
                documentIdentity,
                ...(options.preexistingDraft ? { preexistingDraft: true } : {}),
              },
              callbacks,
            )
    : runOrdinaryTimelapseMutation(
        projectId,
        commitScene,
        canDispatch
          ? { preexistingDraft: options.preexistingDraft, didCommit }
          : options.preexistingDraft
            ? { preexistingDraft: true }
            : undefined,
      );
  trackBodySave(id, committedScene);
  const committed = await committedScene;
  if (committed === SCENE_BODY_NOT_DISPATCHED) return committed;
  const {
    placedBeatPreview,
    unplacedBeatPreview,
    unplacedBeatIds,
    contentVersion,
    contentUpdatedAt,
    rebasedBaseVersion,
    proseReverted,
    foreshadowRows,
  } = committed;
  scheduleCommittedSceneIndex(id);
  if (fileBackedUri && isFileBacked) {
    markStart("editor.save.finalize");
    try {
      scheduleWriteBack(id, fileBackedUri, sceneJsonStr);
      useTreeStore.getState().setCharCount(id, charCount);

      // file-backed Scene でも schema 非依存の Codex 本文検出とチャット
      // context 再構築は実行する。他の schema 依存処理
      // (authorship/foreshadow/annotation/sceneBeat/aiRatio) は
      // file-backed editor 拡張で外しているため空打ちになるのでスキップ。
      scheduleBodyMentionScan({
        projectId,
        sceneId: id,
        docJsonStr: sceneJsonStr,
        sceneVersion: contentVersion,
        sceneUpdatedAt: contentUpdatedAt,
      });
      if (useChatStore.getState().activeSceneId === id) {
        schedulePostSaveDerivedRefresh({
          sceneId: id,
          projectId,
          workspaceIdentity,
          aiRatio: { kind: "skip" },
          refreshContextLayers: true,
        });
      }
    } finally {
      markEnd("editor.save.finalize");
    }
    return {
      contentJson: sceneJsonStr,
      contentVersion,
      contentUpdatedAt,
      foreshadowRows,
    };
  }

  markStart("editor.save.finalize");
  try {
    markStart("editor.coreSave.treeMirror");
    useTreeStore.getState().setNodePreview(id, {
      placed: placedBeatPreview ?? null,
      ...(writtenBasis !== null && {
        unplaced: unplacedBeatPreview ?? null,
        unplacedBeatIds,
      }),
    });
    markEnd("editor.coreSave.treeMirror");
    // Deferred body-mention scan — does not block the save response
    scheduleBodyMentionScan({
      projectId,
      sceneId: id,
      docJsonStr: sceneJsonStr,
      sceneVersion: contentVersion,
      sceneUpdatedAt: contentUpdatedAt,
    });
    schedulePostSaveDerivedRefresh({
      sceneId: id,
      projectId,
      workspaceIdentity,
      aiRatio: nativeSnapshot
        ? { kind: "precomputed", value: deriveSceneAiRatio(nativeSnapshot) }
        : { kind: "database" },
      refreshContextLayers: useChatStore.getState().activeSceneId === id,
    });
  } finally {
    markEnd("editor.save.finalize");
  }
  return {
    contentJson: sceneJsonStr,
    contentVersion,
    contentUpdatedAt,
    ...(rebasedBaseVersion !== undefined && { rebasedBaseVersion }),
    ...(proseReverted && { proseReverted }),
    foreshadowRows,
    ...(removedForeshadowMarks && { removedForeshadowMarks }),
  };
}

setForeshadowBodyWriter(persistSceneBody);
