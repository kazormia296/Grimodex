import { create } from "zustand";
import { toast } from "sonner";
import i18next from "i18next";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  listForeshadowsWithLabels,
  createForeshadow,
  deleteForeshadow,
  updateForeshadow,
  listSetups,
  deleteSetup,
  discardOrphanSetup,
  reanchorOrphanSetup,
  reinsertOrphanSetup,
  updateSetup,
  evaluateSetupStrength,
  proposePastSetups,
  createForeshadowSetup,
  auditChapter as auditChapterApi,
  readAiVisibleForeshadowIds,
  detectRelatedCodex,
  type SceneForeshadowInfo,
} from "./api";
import {
  getCreateResultMetadata,
  isCreateResultEntityPresent,
} from "@/lib/createResultMetadata";
import { captureAiOperationAuthority } from "@/features/ai-audit/projectScope";
import { loadSceneContents, loadSceneFull } from "@/features/tree/api";
import {
  blockHiddenNote,
  isNoteExclusionPending,
} from "@/features/tree/noteAiVisibility";
import { isNoteHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import {
  getCurrentProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import { rebaselineScenesAtTail } from "@/features/timelapse/rebaseline";
import { markRangeIn } from "@/features/editor/anchorLoads";
import { saveScene } from "@/features/editor/editorSaveRegistry";
import { listScenesBeforeInReadingOrder } from "@/features/codex/context/sceneTimeIndex";
import {
  UnreadableSceneBodyError,
  withoutSceneBeats,
} from "@/lib/withoutSceneBeats";
import {
  findQuotedRange,
  insertForeshadowText,
  prepareForeshadowBody,
  prepareSetupBody,
  writeForeshadowBody,
  writePayoffBody,
  writeSetupBody,
} from "./foreshadowSceneBody";
import { createRevision } from "@/features/revision/api";
import {
  captureMutationAuthority,
  captureWorkspaceWriteScope,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import type { ProposedSetup } from "./api";
import { safeParseAiEvaluation } from "./types";
import type { AuditCandidate } from "./types";
import { buildForeshadowsWithLabels } from "@/../electron/shared/readDomain/features/foreshadow/readRows";
import { deriveLabel } from "./deriveLabel";
import {
  foreshadowHistoryStep,
  resetForeshadowHistoryStops,
} from "./historyConflict";
import { getActiveEditor } from "@/features/editor/editorProjection";
import { addShownForeshadowSetup } from "@/features/editor/document/shownForeshadowMarks";
import {
  getActiveTreeSceneId,
  listTreeNodes,
  listTreeSceneSummaries,
} from "@/features/tree/treeProjection";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  cancelPendingTrash,
  captureForeshadowDeletion,
} from "@/features/trash-bin/captureHooks";
import { createInFlightTracker } from "@/lib/inFlightTracker";
import { createPendingCreateRequestRegistry } from "@/lib/pendingCreateRequestRegistry";
import { IpcInvokeError } from "@/lib/tauri";
import { getNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { applyUndoJournal } from "@/features/agent-writes/undoJournal";
import type {
  ForeshadowRow,
  ForeshadowSetupRow,
  ForeshadowWithLabel,
} from "./types";
import {
  publishAuthoritativeForeshadowRows,
  setAuthoritativeForeshadowRowsSink,
} from "./authoritativeRows";

export { publishAuthoritativeForeshadowRows } from "./authoritativeRows";

/**
 * Foreshadow undo/redo re-bakes payoff marks by writing scene content directly
 * (`saveSceneContent`) and handing off the persisted body to any live editor.
 * Both bypass the editor's doc.step recording. This is an out-of-band body write. The canonical native scene writer owns the one
 * Change Event; this helper only re-anchors the editor baseline at that chain
 * tail (same treatment as a snapshot restore).
 */
async function recordForeshadowMarkBake(sceneId: string | null): Promise<void> {
  if (!sceneId) return;
  await rebaselineScenesAtTail(getCurrentProjectId(), [sceneId]);
}

interface ForeshadowState {
  items: ForeshadowWithLabel[];
  isLoading: boolean;
  sceneInfoBySceneId: Record<string, SceneForeshadowInfo>;

  /** 各伏線の非孤立 Setup シーン ID (load 時に構築・レーダーが使用)。 */
  setupScenesByForeshadowId: Record<string, string[]>;

  /** Setup rows keyed by foreshadowId; populated on demand. */
  setupsByForeshadowId: Record<string, ForeshadowSetupRow[]>;

  load: (
    projectId: string,
    options?: { propagateError?: boolean; isCurrent?: () => boolean },
  ) => Promise<void>;
  /** Clear project-owned rows and derived caches before a reload. */
  resetForProject: () => void;
  create: (
    data: Pick<ForeshadowRow, "projectId" | "title" | "intent" | "loadBearing">,
  ) => Promise<ForeshadowWithLabel>;
  update: (
    id: string,
    patch: Parameters<typeof updateForeshadow>[1],
    projectId: string,
  ) => Promise<ForeshadowRow | undefined>;
  remove: (id: string) => Promise<void>;
  loadSetups: (foreshadowId: string) => Promise<void>;
  removeSetup: (setupId: string, foreshadowId: string) => Promise<void>;
  reanchorSetup: (setupId: string, foreshadowId: string) => Promise<void>;
  reinsertSetup: (setupId: string, foreshadowId: string) => Promise<void>;
  evaluateSetup: (setupId: string, foreshadowId: string) => Promise<void>;
  evaluatingSetupIds: Set<string>;

  /** Phase 3: propose setups from AI */
  proposeResults: Record<string, ProposedSetup[]>;
  proposingForForeshadowIds: Set<string>;
  proposeSetups: (foreshadowId: string) => Promise<void>;
  adoptProposedSetup: (
    foreshadowId: string,
    candidateIdx: number,
  ) => Promise<void>;
  adoptInsertedNewSetup: (
    foreshadowId: string,
    candidateIdx: number,
  ) => Promise<void>;

  /** Phase 3: chapter audit */
  auditingChapterIds: Set<string>;
  auditResults: Record<string, AuditCandidate[]>;
  /** 直近の監査で、本文を読み取れずに渡さなかった場面の名前。 */
  auditUnreadableScenes: Record<string, string[]>;
  auditChapter: (chapterId: string) => Promise<void>;
}

const foreshadowLoadTracker = createInFlightTracker();
let foreshadowLoadGeneration = 0;
const foreshadowHistoryVersions = new Map<string, number>();

function foreshadowHistoryKey(projectId: string, id: string): string {
  return `${projectId}\0${id}`;
}

function loadedForeshadowVersion(id: string): number {
  const row = useForeshadowStore
    .getState()
    .items.find((item) => item.id === id);
  if (!row)
    throw new Error(`Foreshadow ${id} must be reloaded before editing setups`);
  return row.version;
}

function setForeshadowHistoryVersion(
  row: Pick<ForeshadowRow, "id" | "projectId" | "version">,
): void {
  foreshadowHistoryVersions.set(
    foreshadowHistoryKey(row.projectId, row.id),
    row.version,
  );
}

function getForeshadowHistoryVersion(
  projectId: string,
  id: string,
  fallback: number,
): number {
  return (
    foreshadowHistoryVersions.get(foreshadowHistoryKey(projectId, id)) ??
    fallback
  );
}
const pendingForeshadowCreates =
  createPendingCreateRequestRegistry<Parameters<typeof createForeshadow>[0]>();

function shouldRetainPendingForeshadowCreate(error: unknown): boolean {
  return error instanceof IpcInvokeError && error.outcome === "unknown";
}

/**
 * 呼んだ時の Workspace を捕捉し、今の作品が `projectId` のままかを返す。保存の
 * 続きが作品の切替をまたいだら、一覧と全体の履歴には入れない（DB の行は残す）。
 */
function foreshadowScope(projectId: string): () => boolean {
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  return () => isCurrentMutationAuthority(authority);
}

function foreshadowAiScope(projectId: string) {
  const revision = getProjectRevision();
  const inScope = foreshadowScope(projectId);
  const isCurrent = () => inScope() && getProjectRevision() === revision;
  // 保存値での判定後に始まった除外も、一度外して戻した除外も、送出時に止める。
  const hiddenNotes = () =>
    new Map(
      listTreeNodes()
        .filter(isNoteHiddenFromAi)
        .map((n) => [n.id, n.updatedAt]),
    );
  let hiddenBeforeRead = hiddenNotes();
  // 本文の保存も更新時刻を進めるため、保存の後、可視性を読む前に控え直す。
  const saveBeforeRead = async (sceneId: string) => {
    await saveScene(sceneId);
    hiddenBeforeRead = hiddenNotes();
  };
  const canSend = () =>
    isCurrent() &&
    !listTreeNodes().some(
      (n) =>
        n.nodeType === "note" &&
        (isNoteExclusionPending(n.id) ||
          (isNoteHiddenFromAi(n) &&
            (!hiddenBeforeRead.has(n.id) ||
              hiddenBeforeRead.get(n.id) !== n.updatedAt))),
    );
  return { isCurrent, canSend, saveBeforeRead };
}

async function visibleForSetupAi(
  { projectId, id }: ForeshadowRow,
  canSend: () => boolean,
) {
  if (!canSend()) throw new Error("send-authority-lost");
  const visible = await readAiVisibleForeshadowIds(projectId);
  if (!canSend()) throw new Error("send-authority-lost");
  if (visible.has(id)) return true;
  const key = "foreshadow.store.setupsHidden";
  toast.info(i18next.t(key), { id: key });
  return false;
}

function swallowForeshadowLoadFailure(promise: Promise<void>): Promise<void> {
  return promise.catch(() => undefined);
}

/** 書き込み前に始まった読み込みを待ち、確定後の行を改めて読む。 */
export async function reloadForeshadowsAfterCommit(
  projectId: string,
  isCurrent: () => boolean,
  propagateError = true,
): Promise<void> {
  const previous = foreshadowLoadTracker.peek(projectId);
  if (previous) await swallowForeshadowLoadFailure(previous);
  if (isCurrent()) {
    await useForeshadowStore
      .getState()
      .load(projectId, { propagateError, isCurrent });
  }
}

/**
 * 伏線の作成と更新の段が、再生の版を画面の覚えに進めるための口。覚えが無い時は `before` が undefined を
 * 返し、進めない。
 */
export function foreshadowReplayVersions(projectId: string, id: string) {
  return {
    before: () =>
      foreshadowHistoryVersions.get(foreshadowHistoryKey(projectId, id)),
    settle: (_direction: "undo" | "redo", written: number) =>
      setForeshadowHistoryVersion({ projectId, id, version: written }),
  };
}

export const useForeshadowStore = create<ForeshadowState>()((set, get) => ({
  items: [],
  isLoading: false,
  sceneInfoBySceneId: {},
  setupScenesByForeshadowId: {},
  setupsByForeshadowId: {},
  evaluatingSetupIds: new Set<string>(),
  proposeResults: {},
  proposingForForeshadowIds: new Set<string>(),
  auditingChapterIds: new Set<string>(),
  auditResults: {},
  auditUnreadableScenes: {},

  resetForProject: () => {
    foreshadowLoadGeneration++;
    foreshadowLoadTracker.clear();
    pendingForeshadowCreates.clear();
    foreshadowHistoryVersions.clear();
    resetForeshadowHistoryStops();
    set({
      items: [],
      isLoading: false,
      sceneInfoBySceneId: {},
      setupScenesByForeshadowId: {},
      setupsByForeshadowId: {},
      evaluatingSetupIds: new Set<string>(),
      proposeResults: {},
      proposingForForeshadowIds: new Set<string>(),
      auditingChapterIds: new Set<string>(),
      auditResults: {},
      auditUnreadableScenes: {},
    });
  },

  load: (projectId, options) => {
    const inFlight = foreshadowLoadTracker.peek(projectId);
    if (inFlight) {
      return options?.propagateError
        ? inFlight
        : swallowForeshadowLoadFailure(inFlight);
    }
    const generation = ++foreshadowLoadGeneration;
    const run = (async () => {
      set({ isLoading: true });
      try {
        const { items, sceneInfoBySceneId, setupScenesByForeshadowId } =
          await listForeshadowsWithLabels(projectId);
        if (generation !== foreshadowLoadGeneration) return;
        if (options?.isCurrent && !options.isCurrent()) {
          set({ isLoading: false });
          return;
        }
        set({
          items,
          sceneInfoBySceneId,
          setupScenesByForeshadowId: setupScenesByForeshadowId ?? {},
          isLoading: false,
        });
      } catch (e) {
        if (generation === foreshadowLoadGeneration) {
          set({ isLoading: false });
          if (options?.isCurrent && !options.isCurrent()) return;
          // The list is an own-data-read (O-2), so a D2a refusal (activation
          // stages 2-7, unavailable) is a failure to show, not a silent empty
          // list (Negative (11); DR-DA2B-R5). The previous items stay.
          toast.error(
            i18next.t(
              "foreshadow.store.loadFailed",
              "伏線の読み込みに失敗しました",
            ),
          );
          debugLog.error("ForeshadowStore", "load failed", errorDetail(e));
        }
        throw e;
      }
    })();
    foreshadowLoadTracker.track(projectId, run);
    return options?.propagateError ? run : swallowForeshadowLoadFailure(run);
  },

  create: async (data) => {
    const isCurrent = foreshadowScope(data.projectId);
    const intent = data.intent ?? null;
    const loadBearing = data.loadBearing ?? null;
    const signature = JSON.stringify({
      projectId: data.projectId,
      title: data.title,
      intent,
      loadBearing,
    });
    const pending = pendingForeshadowCreates.acquire(
      `foreshadow:${signature}`,
      signature,
      (id) => ({
        id,
        projectId: data.projectId,
        title: data.title,
        intent,
        notes: null,
        payoffSceneId: null,
        payoffFromPos: null,
        payoffToPos: null,
        payoffConfirmed: false,
        abandoned: false,
        loadBearing,
      }),
    );
    try {
      const row = await createForeshadow(pending.payload);
      pendingForeshadowCreates.release(pending);
      const item: ForeshadowWithLabel = {
        ...row,
        setupCount: 0,
        label: "planned",
      };
      // 以下の一覧と全体の Undo への追加は、途中に await が無い。
      if (!isCreateResultEntityPresent(row) || !isCurrent()) {
        return item;
      }
      setForeshadowHistoryVersion(row);
      if (getCreateResultMetadata(row)?.replayed) {
        // Lost-response retry: publish and record once only when the original
        // response never reached this store. An already-published entity is a
        // complete no-op.
        if (get().items.some((candidate) => candidate.id === item.id)) {
          return item;
        }
        set((s) => ({ items: [item, ...s.items] }));
      } else {
        set((s) => ({ items: [item, ...s.items] }));
      }

      if (!useGlobalHistoryStore.getState().isReplaying) {
        const originalTransactionId =
          getNativeMutationMetadata(row)?.maintenanceTransactionId;
        if (!originalTransactionId) {
          debugLog.error("ForeshadowStore", "create lineage missing");
          return item;
        }
        const cap = { ...row };
        let deleteJournalId: string | undefined;
        const step = foreshadowHistoryStep(cap.id);
        useGlobalHistoryStore.getState().push({
          kind: "foreshadow",
          label: i18next.t("foreshadow.store.historyCreate"),
          async undo() {
            const isCurrent = foreshadowScope(cap.projectId);
            if (deleteJournalId) {
              const journalId = deleteJournalId;
              await step(() => applyUndoJournal(journalId, "redo"));
            } else {
              const receipt = await step(() =>
                deleteForeshadow(
                  cap.id,
                  getForeshadowHistoryVersion(
                    cap.projectId,
                    cap.id,
                    cap.version,
                  ),
                  cap.projectId,
                  { origin: "undo", originalTransactionId },
                ),
              );
              deleteJournalId = receipt.undoJournalId;
              foreshadowHistoryVersions.set(
                foreshadowHistoryKey(cap.projectId, cap.id),
                receipt.version,
              );
            }
            if (!isCurrent()) return;
            set((s) => ({ items: s.items.filter((i) => i.id !== cap.id) }));
          },
          async redo() {
            const isCurrent = foreshadowScope(cap.projectId);
            if (!deleteJournalId) {
              throw new Error("foreshadow create redo has no delete journal");
            }
            const journalId = deleteJournalId;
            await step(() => applyUndoJournal(journalId, "undo"));
            // load は読み込みの世代を進めるので、切替後は呼ばない。
            if (!isCurrent()) return;
            await get().load(cap.projectId, {
              propagateError: true,
              isCurrent,
            });
            if (!isCurrent()) return;
            const restored = get().items.find((item) => item.id === cap.id);
            if (!restored) {
              throw new Error("foreshadow create redo restore is missing");
            }
            setForeshadowHistoryVersion(restored);
          },
        });
      }

      return item;
    } catch (e) {
      if (!shouldRetainPendingForeshadowCreate(e)) {
        pendingForeshadowCreates.release(pending);
      }
      toast.error(
        i18next.t("foreshadow.store.createFailed", "伏線の作成に失敗しました"),
      );
      debugLog.error("ForeshadowStore", "create failed", errorDetail(e));
      throw e;
    }
  },

  update: async (id, patch, projectId) => {
    const isCurrent = foreshadowScope(projectId);
    const item = get().items.find((i) => i.id === id);
    if (!item) {
      debugLog.error("ForeshadowStore", `update target not loaded: ${id}`);
      return;
    }
    const undoPatch: typeof patch = {};
    const payoffSceneId =
      patch.payoffSceneId === null ? item.payoffSceneId : null;

    let updated: ForeshadowRow | undefined;
    try {
      const body = payoffSceneId
        ? await prepareForeshadowBody(payoffSceneId, projectId)
        : undefined;
      const before = get().items.find((i) => i.id === id) ?? item;
      const restoreField = <K extends keyof typeof undoPatch>(key: K) => {
        const previous: (typeof undoPatch)[K] = before[key];
        // 履歴では、保存前の行で欠けていた値も null として復元する。
        undoPatch[key] = previous ?? (null as (typeof undoPatch)[K]);
      };
      (Object.keys(patch) as (keyof typeof patch)[]).forEach(restoreField);

      updated = await updateForeshadow(id, patch, before.version, projectId);
      setForeshadowHistoryVersion(updated);
      if (body) await writePayoffBody(body, updated);

      // load は読み込みの世代を進めるので、切替後は呼ばない。
      if (isCurrent()) await get().load(projectId, { isCurrent });
    } catch (e) {
      toast.error(
        i18next.t("foreshadow.store.updateFailed", "伏線の更新に失敗しました"),
      );
      debugLog.error("ForeshadowStore", "update failed", errorDetail(e));
      // 行を書いた後の失敗では、続きの書込みが使う版を返す。
      return updated;
    }

    if (!isCurrent() || useGlobalHistoryStore.getState().isReplaying) {
      return updated;
    }
    const mutationMetadata = getNativeMutationMetadata(updated);
    const originalTransactionId = mutationMetadata?.maintenanceTransactionId;
    const undoJournalId = mutationMetadata?.undoJournalId;
    if (!originalTransactionId || !undoJournalId) {
      throw new Error("foreshadow update did not return complete undo lineage");
    }

    // 開いている場面には復元した mark を保存する。閉じた場面では DB の伏線行から
    // 次回のロード時に loadForeshadowAnchors が mark を復元する。
    // 取り消し・やり直しは今の本文の印だけを変えるので、版を履歴に固定しない。
    let undoBaseVersion = updated.version;
    let redoBaseVersion: number | undefined;
    const step = foreshadowHistoryStep(id);
    useGlobalHistoryStore.getState().push({
      kind: "foreshadow",
      label: i18next.t("foreshadow.store.historyUpdate"),
      async undo() {
        const isCurrent = foreshadowScope(projectId);
        const body = payoffSceneId
          ? await step(() => prepareForeshadowBody(payoffSceneId, projectId))
          : undefined;
        const restored = await step(() =>
          updateForeshadow(
            id,
            undoPatch,
            getForeshadowHistoryVersion(projectId, id, undoBaseVersion),
            projectId,
            { origin: "undo", originalTransactionId, undoJournalId },
          ),
        );
        redoBaseVersion = restored.version;
        setForeshadowHistoryVersion(restored);
        // 切替後の本文の書込みは版の衝突として断られるので、呼ばない。
        if (!isCurrent()) return;
        if (body) await writePayoffBody(body, restored);
        if (!isCurrent()) return;
        await get().load(projectId, { isCurrent });
      },
      async redo() {
        const isCurrent = foreshadowScope(projectId);
        if (redoBaseVersion === undefined) {
          throw new Error("foreshadow redo has no authoritative baseVersion");
        }
        const body = payoffSceneId
          ? await step(() => prepareForeshadowBody(payoffSceneId, projectId))
          : undefined;
        const fallbackVersion = redoBaseVersion;
        const reapplied = await step(() =>
          updateForeshadow(
            id,
            patch,
            getForeshadowHistoryVersion(projectId, id, fallbackVersion),
            projectId,
            { origin: "redo", originalTransactionId, undoJournalId },
          ),
        );
        undoBaseVersion = reapplied.version;
        setForeshadowHistoryVersion(reapplied);
        if (!isCurrent()) return;
        if (body) await writePayoffBody(body, reapplied);
        if (!isCurrent()) return;
        await get().load(projectId, { isCurrent });
      },
    });
    return updated;
  },

  remove: async (id) => {
    const before = get().items.find((i) => i.id === id);
    if (!before) {
      debugLog.error("ForeshadowStore", `delete target not loaded: ${id}`);
      return;
    }
    const isCurrent = foreshadowScope(before.projectId);
    let deleteReceipt: Awaited<ReturnType<typeof deleteForeshadow>>;
    try {
      deleteReceipt = await deleteForeshadow(
        id,
        before.version,
        before.projectId,
      );
      foreshadowHistoryVersions.set(
        foreshadowHistoryKey(before.projectId, before.id),
        deleteReceipt.version,
      );
      set((s) => ({ items: s.items.filter((i) => i.id !== id) }));
    } catch (e) {
      toast.error(
        i18next.t("foreshadow.store.deleteFailed", "伏線の削除に失敗しました"),
      );
      debugLog.error("ForeshadowStore", "remove failed", errorDetail(e));
      return;
    }

    if (useGlobalHistoryStore.getState().isReplaying) return;

    // Trash 連携: foreshadow の削除をゴミ箱にキャプチャ。
    // setup 行は CASCADE で消えるが復元時には再生できないため payload には含めない。
    const trashTempId = `trash-foreshadow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${before.id}`;
    captureForeshadowDeletion({
      projectId: before.projectId,
      foreshadow: before,
      tempId: trashTempId,
    });

    // 切替後は、全体の履歴に入れない。
    if (!isCurrent()) return;

    // The protected delete journal owns the complete aggregate snapshot, so
    // every replay restores setups, payoffs, support edges, and Codex links.
    const cap = { ...before };
    const step = foreshadowHistoryStep(cap.id);
    useGlobalHistoryStore.getState().push({
      kind: "foreshadow",
      label: i18next.t("foreshadow.store.historyDelete"),
      async undo() {
        const isCurrent = foreshadowScope(cap.projectId);
        await step(() => {
          // 1500ms 以内 Ctrl+Z 吸収: trash 保留を cancel
          cancelPendingTrash(trashTempId);
          return applyUndoJournal(deleteReceipt.undoJournalId, "undo");
        });
        if (!isCurrent()) return;
        await get().load(cap.projectId, { propagateError: true, isCurrent });
        if (!isCurrent()) return;
        const restored = get().items.find((item) => item.id === cap.id);
        if (!restored) {
          throw new Error("foreshadow delete undo restore is missing");
        }
        setForeshadowHistoryVersion(restored);
      },
      async redo() {
        const isCurrent = foreshadowScope(cap.projectId);
        await step(() => applyUndoJournal(deleteReceipt.undoJournalId, "redo"));
        if (!isCurrent()) return;
        set((s) => ({ items: s.items.filter((i) => i.id !== cap.id) }));
      },
    });
  },

  loadSetups: async (foreshadowId) => {
    try {
      const rows = await listSetups(foreshadowId);
      set((s) => ({
        setupsByForeshadowId: {
          ...s.setupsByForeshadowId,
          [foreshadowId]: rows,
        },
      }));
    } catch (e) {
      debugLog.error("ForeshadowStore", "loadSetups failed", errorDetail(e));
    }
  },

  removeSetup: async (setupId, foreshadowId) => {
    try {
      // 取り消しで付き直した印が未保存なら、先に保存して native に見せる。
      const setup = get().setupsByForeshadowId[foreshadowId]?.find(
        (row) => row.id === setupId,
      );
      if (setup) await saveScene(setup.sceneId);
      const row = await discardOrphanSetup(
        setupId,
        loadedForeshadowVersion(foreshadowId),
      );
      if (row) publishAuthoritativeForeshadowRows([row]);
      set((s) => {
        const current = s.setupsByForeshadowId[foreshadowId] ?? [];
        return {
          setupsByForeshadowId: {
            ...s.setupsByForeshadowId,
            [foreshadowId]: current.filter((r) => r.id !== setupId),
          },
        };
      });
    } catch (e) {
      toast.error(
        i18next.t(
          "foreshadow.store.deleteSetupFailed",
          "Setupの削除に失敗しました",
        ),
      );
      debugLog.error("ForeshadowStore", "removeSetup failed", errorDetail(e));
      await get().loadSetups(foreshadowId);
    }
  },

  reanchorSetup: async (setupId, foreshadowId) => {
    const editor = getActiveEditor();
    const activeSceneId = getActiveTreeSceneId();
    if (!editor || !activeSceneId) {
      toast.error(
        i18next.t(
          "foreshadow.store.reanchorNoEditor",
          "再アンカーするには編集中のシーンを開いてください",
        ),
      );
      return;
    }
    const { doc, selection } = editor.state;
    const range = markRangeIn(doc, selection.from, selection.to);
    if (!range) {
      toast.error(
        i18next.t(
          "foreshadow.store.reanchorNoSelection",
          "再アンカーする範囲を選択してください",
        ),
      );
      return;
    }

    const { from, to } = range;
    try {
      const row = await reanchorOrphanSetup(
        setupId,
        {
          sceneId: activeSceneId,
          fromPos: from,
          toPos: to,
        },
        loadedForeshadowVersion(foreshadowId),
      );
      if (row) publishAuthoritativeForeshadowRows([row]);

      const setups = get().setupsByForeshadowId[foreshadowId] ?? [];
      const nextSetups = setups.map((s) =>
        s.id === setupId
          ? {
              ...s,
              sceneId: activeSceneId,
              fromPos: from,
              toPos: to,
              isOrphan: false,
              updatedAt: new Date(),
            }
          : s,
      );

      const resolved = nextSetups.find((s) => s.id === setupId);
      if (resolved) {
        editor
          .chain()
          .setTextSelection({ from, to })
          .setMark("foreshadowSetup", {
            setupId: resolved.id,
            foreshadowId: resolved.foreshadowId,
            baseVersion: row?.version ?? loadedForeshadowVersion(foreshadowId),
          })
          .run();
        addShownForeshadowSetup(editor, resolved.id);
      }

      set((s) => {
        const activeSetups = nextSetups.filter((x) => !x.isOrphan);
        const activeCount = activeSetups.length;
        const anyWeak = activeSetups.some((x) => {
          const ev = safeParseAiEvaluation(x.aiReasoning);
          const eff = x.strength ?? ev?.careful?.strength ?? x.aiStrength;
          return eff === "subtle";
        });
        return {
          setupsByForeshadowId: {
            ...s.setupsByForeshadowId,
            [foreshadowId]: nextSetups,
          },
          items: s.items.map((item) =>
            item.id === foreshadowId
              ? {
                  ...item,
                  setupCount: activeCount,
                  label: deriveLabel(item, activeCount, anyWeak),
                }
              : item,
          ),
        };
      });
    } catch (e) {
      toast.error(
        i18next.t(
          "foreshadow.store.reanchorFailed",
          "Setupの再アンカーに失敗しました",
        ),
      );
      debugLog.error("ForeshadowStore", "reanchorSetup failed", errorDetail(e));
    }
  },

  reinsertSetup: async (setupId, foreshadowId) => {
    const editor = getActiveEditor();
    const activeSceneId = getActiveTreeSceneId();
    if (!editor || !activeSceneId) {
      toast.error(
        i18next.t(
          "foreshadow.store.reinsertNoEditor",
          "再挿入するには編集中のシーンを開いてください",
        ),
      );
      return;
    }
    const { doc, selection } = editor.state;
    const range = markRangeIn(doc, selection.from, selection.to);
    if (!range) {
      toast.error(
        i18next.t(
          "foreshadow.store.reinsertNoSelection",
          "再挿入する範囲を選択してください",
        ),
      );
      return;
    }

    const { from, to } = range;
    try {
      const inserted = await reinsertOrphanSetup(
        setupId,
        {
          sceneId: activeSceneId,
          fromPos: from,
          toPos: to,
        },
        loadedForeshadowVersion(foreshadowId),
      );
      publishAuthoritativeForeshadowRows([inserted.foreshadow]);
      editor
        .chain()
        .setTextSelection({ from, to })
        .setMark("foreshadowSetup", {
          setupId: inserted.setup.id,
          foreshadowId: inserted.setup.foreshadowId,
          baseVersion: inserted.foreshadow.version,
        })
        .run();
      addShownForeshadowSetup(editor, inserted.setup.id);

      const setups = get().setupsByForeshadowId[foreshadowId] ?? [];
      const nextSetups = setups
        .filter((s) => s.id !== setupId)
        .concat([
          { ...inserted.setup, fromPos: from, toPos: to, isOrphan: false },
        ]);

      set((s) => {
        const activeSetups = nextSetups.filter((x) => !x.isOrphan);
        const activeCount = activeSetups.length;
        const anyWeak = activeSetups.some((x) => {
          const ev = safeParseAiEvaluation(x.aiReasoning);
          const eff = x.strength ?? ev?.careful?.strength ?? x.aiStrength;
          return eff === "subtle";
        });
        return {
          setupsByForeshadowId: {
            ...s.setupsByForeshadowId,
            [foreshadowId]: nextSetups,
          },
          items: s.items.map((item) =>
            item.id === foreshadowId
              ? {
                  ...item,
                  setupCount: activeCount,
                  label: deriveLabel(item, activeCount, anyWeak),
                }
              : item,
          ),
        };
      });
    } catch (e) {
      toast.error(
        i18next.t(
          "foreshadow.store.reinsertFailed",
          "Setupの再挿入に失敗しました",
        ),
      );
      debugLog.error("ForeshadowStore", "reinsertSetup failed", errorDetail(e));
    }
  },

  evaluateSetup: async (setupId, foreshadowId) => {
    const { items, setupsByForeshadowId, evaluatingSetupIds } = get();
    const item = items.find((f) => f.id === foreshadowId);
    const setup = setupsByForeshadowId[foreshadowId]?.find(
      (s) => s.id === setupId,
    );
    if (!item || !setup || setup.isOrphan || evaluatingSetupIds.has(setupId))
      return;
    const { isCurrent, canSend, saveBeforeRead } = foreshadowAiScope(
      item.projectId,
    );
    try {
      const operation = captureAiOperationAuthority(
        item.projectId,
        "foreshadow_evaluate_setup_strength",
      );
      set((s) => ({
        evaluatingSetupIds: new Set([...s.evaluatingSetupIds, setupId]),
      }));
      if (!canSend()) throw new Error("send-authority-lost");
      const { sceneId } = setup;
      await saveBeforeRead(sceneId);
      if (!(await visibleForSetupAi(item, canSend))) return;
      if (await blockHiddenNote(sceneId)) return;
      const body = await loadSceneFull(sceneId);
      if (body.projectId !== item.projectId || !canSend())
        throw new Error("send-authority-lost");
      const evaluation = await evaluateSetupStrength(
        {
          setupId,
          sceneId,
          content: body.content,
          foreshadowIntent: item.intent ?? "",
        },
        operation,
        canSend,
      );
      if (!isCurrent()) return;
      if (!evaluation) throw new Error("missing-setup-evaluation");

      const row = await updateSetup(
        setupId,
        {
          aiStrength: evaluation.careful.strength,
          aiReasoning: JSON.stringify(evaluation),
          lastEvaluatedAt: new Date(),
        },
        loadedForeshadowVersion(foreshadowId),
      );
      if (!isCurrent()) return;
      publishAuthoritativeForeshadowRows([row]);

      set((s) => {
        const current = s.setupsByForeshadowId[foreshadowId] ?? [];
        const nextSetups = current.map((row) =>
          row.id === setupId
            ? {
                ...row,
                aiStrength: evaluation.careful.strength,
                aiReasoning: JSON.stringify(evaluation),
                lastEvaluatedAt: new Date(),
                updatedAt: new Date(),
              }
            : row,
        );
        const activeSetups = nextSetups.filter((x) => !x.isOrphan);
        const activeCount = activeSetups.length;
        const anyWeak = activeSetups.some((x) => {
          const ev = safeParseAiEvaluation(x.aiReasoning);
          const eff = x.strength ?? ev?.careful?.strength ?? x.aiStrength;
          return eff === "subtle";
        });
        return {
          setupsByForeshadowId: {
            ...s.setupsByForeshadowId,
            [foreshadowId]: nextSetups,
          },
          items: s.items.map((item) =>
            item.id === foreshadowId
              ? {
                  ...item,
                  setupCount: activeCount,
                  label: deriveLabel(item, activeCount, anyWeak),
                }
              : item,
          ),
        };
      });
    } catch (e) {
      if (!isCurrent()) return;
      toast.error(
        i18next.t(
          "foreshadow.store.evaluateFailed",
          "AI評価の取得に失敗しました",
        ),
      );
      debugLog.error("ForeshadowStore", "evaluateSetup failed", errorDetail(e));
    } finally {
      set((s) => {
        const next = new Set(s.evaluatingSetupIds);
        next.delete(setupId);
        return { evaluatingSetupIds: next };
      });
    }
  },

  proposeSetups: async (foreshadowId) => {
    if (get().proposingForForeshadowIds.has(foreshadowId)) return;
    const foreshadow = get().items.find((i) => i.id === foreshadowId);
    if (!foreshadow?.payoffSceneId) {
      toast.error(
        i18next.t(
          "foreshadow.store.proposeNoPayoff",
          "Setup を提案するには回収シーンを先に設定してください",
        ),
      );
      return;
    }

    const { isCurrent, canSend, saveBeforeRead } = foreshadowAiScope(
      foreshadow.projectId,
    );
    try {
      const operation = captureAiOperationAuthority(
        foreshadow.projectId,
        "foreshadow_propose_past_setups",
      );
      set((s) => ({
        proposingForForeshadowIds: new Set([
          ...s.proposingForForeshadowIds,
          foreshadowId,
        ]),
      }));

      // DB content を読む前に、編集中シーンの debounce 未 flush 保存を確定させる
      // (ChatPanel.handleSend と同じ仕組み)。
      if (!canSend()) throw new Error("send-authority-lost");
      const activeSceneId = getActiveTreeSceneId();
      if (activeSceneId) await saveBeforeRead(activeSceneId);
      if (!(await visibleForSetupAi(foreshadow, canSend))) return;

      // 回収場面より前の場面は読む順（木の DFS 順）で決める。sortOrder は親ごとの
      // fractional index で、章をまたぐ文字列比較には使えない。
      // 回収場面が読む順に無い（archived・孤児）ときは空になる。
      const sceneNodes = listScenesBeforeInReadingOrder(
        listTreeNodes(),
        foreshadow.payoffSceneId,
      );

      if (await blockHiddenNote(foreshadow.payoffSceneId)) return;
      const selectedSceneNodes = sceneNodes.slice(0, 30);
      // 平文化の module を待つ間に本文が古くならないよう、読み込んでから本文を読む。
      const { prosemirrorToSceneText, prosemirrorToText } =
        await import("@/lib/prosemirror");
      const sceneIds = [
        ...selectedSceneNodes.map((scene) => scene.id),
        foreshadow.payoffSceneId,
      ];
      const sceneContents = await loadSceneContents(sceneIds);
      if (sceneIds.some((id) => !sceneContents.has(id)))
        throw new Error("missing-scene-content");
      const pastScenes = selectedSceneNodes.map((scene, idx) => {
        const bodyText = prosemirrorToText(sceneContents.get(scene.id)!);
        return {
          sceneId: scene.id,
          title: scene.title,
          excerpt: bodyText.slice(0, 3000),
          orderIndex: idx + 1,
        };
      });

      const payoffContent = sceneContents.get(foreshadow.payoffSceneId)!;
      const payoffText = prosemirrorToSceneText(payoffContent);

      // hidden の判定は回収の場面（payoffSceneId）の Phase 解決後で行う。
      const relatedCodex = await detectRelatedCodex(
        [payoffText, ...pastScenes.map((s) => s.excerpt)].join("\n"),
        { sceneIds: [foreshadow.payoffSceneId] },
      );

      if (!canSend()) throw new Error("send-authority-lost");
      if (await blockHiddenNote(foreshadow.payoffSceneId)) return;
      const results = await proposePastSetups(
        {
          intent: foreshadow.intent ?? foreshadow.title,
          payoffSceneId: foreshadow.payoffSceneId,
          payoffExcerpt: payoffText.slice(0, 1000),
          pastScenes,
          relatedCodex,
        },
        operation,
        canSend,
      );
      if (!isCurrent()) return;

      set((s) => ({
        proposeResults: { ...s.proposeResults, [foreshadowId]: results },
      }));
    } catch (e) {
      if (!isCurrent()) return;
      toast.error(
        i18next.t(
          "foreshadow.store.proposeFailed",
          "Setup 提案の取得に失敗しました",
        ),
      );
      debugLog.error("ForeshadowStore", "proposeSetups failed", errorDetail(e));
    } finally {
      set((s) => {
        const next = new Set(s.proposingForForeshadowIds);
        next.delete(foreshadowId);
        return { proposingForForeshadowIds: next };
      });
    }
  },

  adoptProposedSetup: async (foreshadowId, candidateIdx) => {
    const candidates = get().proposeResults[foreshadowId] ?? [];
    const candidate = candidates[candidateIdx];
    if (!candidate) return;

    if (candidate.fromPosHint == null || candidate.toPosHint == null) {
      toast.error(
        i18next.t(
          "foreshadow.store.adoptNoPosition",
          "AI が位置情報を返しませんでした。シーンを開いて手動で設定してください",
        ),
      );
      return;
    }

    const setupId = crypto.randomUUID();
    const setupPayload = {
      id: setupId,
      foreshadowId,
      sceneId: candidate.sceneId,
      fromPos: candidate.fromPosHint,
      toPos: candidate.toPosHint,
      kind: "designated_existing" as const,
      strength: candidate.predictedStrength,
      aiStrength: candidate.predictedStrength,
      aiReasoning: null,
      attribution: "ai" as const,
      aiRationale: candidate.rationale,
      lastEvaluatedAt: null,
      isOrphan: false,
    };

    const { sceneId, existingExcerpt } = candidate;
    const projectId = getCurrentProjectId();
    // 引用した文が本文にあれば、行をその位置で作り、本文にも印を付ける。
    const adopt = async (
      step: <T>(write: () => Promise<T>) => Promise<T> = (write) => write(),
      requestId = setupId,
    ) => {
      const body = existingExcerpt
        ? await step(() => prepareSetupBody(sceneId, projectId))
        : null;
      const range =
        body &&
        findQuotedRange(body, existingExcerpt!, {
          from: setupPayload.fromPos,
          to: setupPayload.toPos,
        });
      const { foreshadow } = await step(() =>
        createForeshadowSetup(
          range
            ? { ...setupPayload, fromPos: range.from, toPos: range.to }
            : setupPayload,
          loadedForeshadowVersion(foreshadowId),
          requestId,
        ),
      );
      publishAuthoritativeForeshadowRows([foreshadow]);
      if (range) {
        // 行はもうあるので、本文に書けなくても採用は済んでいる。印は、次に開いた時に
        // 行の位置へ付く。
        await writeSetupBody(body, foreshadow, setupId, range).catch((e) =>
          debugLog.error(
            "ForeshadowStore",
            "adoptProposedSetup mark failed",
            errorDetail(e),
          ),
        );
      }
      await get().loadSetups(foreshadowId);
    };

    try {
      await adopt();

      set((s) => ({
        proposeResults: {
          ...s.proposeResults,
          [foreshadowId]: (s.proposeResults[foreshadowId] ?? []).filter(
            (_, i) => i !== candidateIdx,
          ),
        },
      }));
    } catch (e) {
      toast.error(
        i18next.t("foreshadow.store.adoptFailed", "採用に失敗しました"),
      );
      debugLog.error(
        "ForeshadowStore",
        "adoptProposedSetup failed",
        errorDetail(e),
      );
      return;
    }

    if (useGlobalHistoryStore.getState().isReplaying) return;

    const capCandidate = { ...candidate };
    const capIdx = candidateIdx;
    const step = foreshadowHistoryStep(foreshadowId);
    useGlobalHistoryStore.getState().push({
      kind: "foreshadow",
      label: i18next.t("foreshadow.store.historyAdoptSetup"),
      async undo() {
        const body = await step(() => prepareSetupBody(sceneId, projectId));
        const row = await step(() =>
          deleteSetup(setupId, loadedForeshadowVersion(foreshadowId)),
        );
        if (row) {
          publishAuthoritativeForeshadowRows([row]);
          await writeSetupBody(body, row, setupId);
        }
        await get().loadSetups(foreshadowId);
        // Restore candidate to proposeResults at original index
        set((s) => {
          const list = [...(s.proposeResults[foreshadowId] ?? [])];
          list.splice(capIdx, 0, capCandidate);
          return {
            proposeResults: { ...s.proposeResults, [foreshadowId]: list },
          };
        });
      },
      async redo() {
        // 伏線の版が変わっているので、最初の採用の再送とは別の要求にする。
        await adopt(step, crypto.randomUUID());
        set((s) => ({
          proposeResults: {
            ...s.proposeResults,
            [foreshadowId]: (s.proposeResults[foreshadowId] ?? []).filter(
              (c) => c !== capCandidate,
            ),
          },
        }));
      },
    });
  },

  adoptInsertedNewSetup: async (foreshadowId, candidateIdx) => {
    // The scene's project (the setup is created in the current project) and
    // the workspace at the start of the adoption (DR-DA2B-R3).
    const revisionScope = captureWorkspaceWriteScope(getCurrentProjectId());
    const editor = getActiveEditor();
    const activeSceneId = getActiveTreeSceneId();

    const candidate = get().proposeResults[foreshadowId]?.[candidateIdx];
    if (!candidate || candidate.kind !== "inserted_new") return;

    if (!editor || !activeSceneId) {
      toast.error(
        i18next.t(
          "foreshadow.store.adoptNoEditor",
          "採用するには対象シーンを開いてください",
        ),
      );
      return;
    }

    if (activeSceneId !== candidate.sceneId) {
      toast.error(
        i18next.t(
          "foreshadow.store.adoptWrongScene",
          "候補のシーンを開いてから採用してください",
        ),
      );
      return;
    }

    const suggestedText = candidate.suggestedText ?? "";
    if (!suggestedText) return;

    let committed;
    try {
      const body = await prepareForeshadowBody(
        activeSceneId,
        revisionScope.projectId,
        undefined,
        editor,
      );
      // Snapshot the scene's document BEFORE the insert so undo can restore.
      const state = body.state!;
      const before = state.doc;
      const { from } = state.selection;
      const setupPayload = {
        id: crypto.randomUUID(),
        foreshadowId,
        sceneId: activeSceneId,
        fromPos: from,
        toPos: from + suggestedText.length,
        kind: "inserted_new" as const,
        strength: candidate.predictedStrength,
        aiStrength: candidate.predictedStrength,
        aiReasoning: null,
        attribution: "ai" as const,
        aiRationale: candidate.rationale,
        lastEvaluatedAt: null,
        isOrphan: false,
      };

      // Pre-create DB record with AI metadata before inserting text.
      // The saveForeshadowAnchors UPSERT will only update fromPos/toPos — metadata is preserved.
      const created = await createForeshadowSetup(
        setupPayload,
        loadedForeshadowVersion(foreshadowId),
      );
      publishAuthoritativeForeshadowRows([created.foreshadow]);

      const after = insertForeshadowText(editor, state, suggestedText, {
        setupId: setupPayload.id,
        foreshadowId,
        baseVersion: created.foreshadow.version,
      });

      // Sync mark positions to DB (UPSERT preserves AI metadata)
      // Persist scene content and record a revision
      // 挿入した文は選んだままにする。
      const saved = await writeForeshadowBody(
        body,
        after,
        [created.foreshadow],
        true,
        { from, to: from + suggestedText.length },
      );
      committed = { setupPayload, before, after, version: saved.version };
      await createRevision({
        scope: revisionScope,
        entityType: "scene",
        entityId: activeSceneId,
        content: saved.contentJson,
        snapshotType: "auto",
      });

      await get().loadSetups(foreshadowId);

      set((s) => ({
        proposeResults: {
          ...s.proposeResults,
          [foreshadowId]: (s.proposeResults[foreshadowId] ?? []).filter(
            (_, i) => i !== candidateIdx,
          ),
        },
      }));

      toast.success(i18next.t("foreshadow.store.adoptDone", "採用しました"));
    } catch (e) {
      toast.error(
        i18next.t("foreshadow.store.adoptFailed", "採用に失敗しました"),
      );
      debugLog.error(
        "ForeshadowStore",
        "adoptInsertedNewSetup failed",
        errorDetail(e),
      );
      return;
    }

    const { setupPayload, before, after } = committed;
    let sceneVersion = committed.version;
    if (useGlobalHistoryStore.getState().isReplaying) return;

    const capCandidate = { ...candidate };
    const capIdx = candidateIdx;
    const capSceneId = activeSceneId;

    const step = foreshadowHistoryStep(foreshadowId);
    useGlobalHistoryStore.getState().push({
      kind: "foreshadow",
      label: i18next.t("foreshadow.store.historyAdoptSetupInsert"),
      async undo() {
        const body = await step(() =>
          prepareForeshadowBody(
            capSceneId,
            revisionScope.projectId,
            sceneVersion,
          ),
        );
        const row = await step(() =>
          deleteSetup(setupPayload.id, loadedForeshadowVersion(foreshadowId)),
        );
        if (row) publishAuthoritativeForeshadowRows([row]);
        sceneVersion = (
          await writeForeshadowBody(body, before, row ? [row] : [])
        ).version;
        await recordForeshadowMarkBake(capSceneId);
        await get().loadSetups(foreshadowId);
        set((s) => {
          const list = [...(s.proposeResults[foreshadowId] ?? [])];
          list.splice(capIdx, 0, capCandidate);
          return {
            proposeResults: { ...s.proposeResults, [foreshadowId]: list },
          };
        });
      },
      async redo() {
        const body = await step(() =>
          prepareForeshadowBody(
            capSceneId,
            revisionScope.projectId,
            sceneVersion,
          ),
        );
        const created = await step(() =>
          createForeshadowSetup(
            setupPayload,
            loadedForeshadowVersion(foreshadowId),
            crypto.randomUUID(),
          ),
        );
        publishAuthoritativeForeshadowRows([created.foreshadow]);
        sceneVersion = (
          await writeForeshadowBody(body, after, [created.foreshadow])
        ).version;
        await recordForeshadowMarkBake(capSceneId);
        await get().loadSetups(foreshadowId);
        set((s) => ({
          proposeResults: {
            ...s.proposeResults,
            [foreshadowId]: (s.proposeResults[foreshadowId] ?? []).filter(
              (c) => c !== capCandidate,
            ),
          },
        }));
      },
    });
  },

  auditChapter: async (chapterId) => {
    if (get().auditingChapterIds.has(chapterId)) return;
    const projectId = getCurrentProjectId();
    const { isCurrent, canSend, saveBeforeRead } = foreshadowAiScope(projectId);
    try {
      const operation = captureAiOperationAuthority(
        projectId,
        "foreshadow_audit_chapter",
      );
      set((s) => ({
        auditingChapterIds: new Set([...s.auditingChapterIds, chapterId]),
      }));

      // DB content を読む前に、編集中シーンの debounce 未 flush 保存を確定させる
      // (ChatPanel.handleSend と同じ仕組み)。
      const activeSceneId = getActiveTreeSceneId();
      if (activeSceneId) await saveBeforeRead(activeSceneId);

      const nodes = listTreeSceneSummaries();
      const sceneNodes = nodes
        .filter((n) => n.parentId === chapterId)
        .sort((a, b) => (a.sortOrder < b.sortOrder ? -1 : 1));

      // 平文化の module を待つ間に本文が古くならないよう、読み込んでから本文を読む。
      const { prosemirrorToSceneText } = await import("@/lib/prosemirror");
      const sceneContents = await loadSceneContents(
        sceneNodes.map((scene) => scene.id),
      );
      const scenes: Parameters<typeof auditChapterApi>[0]["scenes"] = [];
      const unreadable: string[] = [];
      for (const [orderIndex, scene] of sceneNodes.entries()) {
        // 読み取れない場面は本文を空にする。空の場面は題名も ID も AI に渡らず、
        // 名前を見せてよいかの判定には章の全部の場面が残る。
        let content = "";
        try {
          // 監査は読者の読む本文だけを見る。ビートの構成メモは外す。
          content = await withoutSceneBeats(sceneContents.get(scene.id) ?? "");
        } catch (error) {
          if (!(error instanceof UnreadableSceneBodyError)) throw error;
          unreadable.push(scene.title);
        }
        scenes.push({
          sceneId: scene.id,
          title: scene.title,
          bodyText: prosemirrorToSceneText(content),
          orderIndex,
        });
      }

      // 章の中のどれかの場面で hidden（Phase 解決後）なら落とす（作者の印を守る側に倒す）。
      const relatedCodex = await detectRelatedCodex(
        scenes.map((s) => s.bodyText).join("\n"),
        { sceneIds: scenes.map((s) => s.sceneId) },
      );

      if (!canSend()) throw new Error("send-authority-lost");
      const visible = await readAiVisibleForeshadowIds(projectId);
      if (!canSend()) throw new Error("send-authority-lost");
      const existingForeshadows = get()
        .items.filter((f) => f.projectId === projectId && visible.has(f.id))
        .map(({ id, title, intent }) => ({ id, title, intent }));
      const candidates = await auditChapterApi(
        { chapterId, scenes, existingForeshadows, relatedCodex },
        operation,
        canSend,
      );
      if (!isCurrent()) return;

      set((s) => ({
        auditResults: { ...s.auditResults, [chapterId]: candidates },
        auditUnreadableScenes: {
          ...s.auditUnreadableScenes,
          [chapterId]: unreadable,
        },
      }));
    } catch (e) {
      // 作品や作業場を切り替えた後の画面には、前の監査の失敗を出さない。
      if (isCurrent()) {
        toast.error(
          i18next.t("foreshadow.store.auditFailed", "監査に失敗しました"),
        );
      }
      debugLog.error("ForeshadowStore", "auditChapter failed", errorDetail(e));
    } finally {
      set((s) => {
        const next = new Set(s.auditingChapterIds);
        next.delete(chapterId);
        return { auditingChapterIds: next };
      });
    }
  },
}));

/** 表示中の設置の一覧を読み直し、件数と見出しも合わせる。 */
async function reloadShownSetups(foreshadowId: string) {
  await useForeshadowStore.getState().loadSetups(foreshadowId);
  useForeshadowStore.setState((state) => ({
    items: state.items.map((item) =>
      item.id === foreshadowId
        ? buildForeshadowsWithLabels(
            [item],
            state.setupsByForeshadowId[foreshadowId] ?? [],
          )[0]!
        : item,
    ),
  }));
}

setAuthoritativeForeshadowRowsSink((rows, setupsMoved) => {
  for (const row of rows) setForeshadowHistoryVersion(row);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const shown = useForeshadowStore.getState();
  const moved = shown.items.filter(
    (item) =>
      setupsMoved &&
      shown.setupsByForeshadowId[item.id] &&
      byId.get(item.id) &&
      byId.get(item.id)!.version !== item.version,
  );
  useForeshadowStore.setState((state) => ({
    items: state.items.map((item) => {
      const authoritative = byId.get(item.id);
      return authoritative
        ? {
            ...authoritative,
            setupCount: item.setupCount,
            label: item.label,
          }
        : item;
    }),
  }));
  for (const { id } of moved) void reloadShownSetups(id);
});
