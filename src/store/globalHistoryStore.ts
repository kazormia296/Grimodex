import { create } from "zustand";
import i18next from "i18next";
import { toast } from "sonner";
import { isVersionConflictError } from "@/lib/versionConflict";
import { CodexEntryWriteUnverifiedError } from "@/features/codex/entryExclusion";
import { PhaseEntryWriteUnverifiedError } from "@/features/codex/phaseExclusion";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { isBlockingConfirmOpen } from "@/lib/blockingConfirm";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import {
  CODEX_HISTORY_CONTENT_ADDED,
  hasIpcErrorCode,
  isUnknownIpcOutcomeError,
} from "@/lib/ipcOutcome";
import { isChatNavigationBlocked } from "@/lib/chatNavigationGuard";
import {
  notifyTreePlacementFailure,
  pendingTreeMove,
  runTreePlacement,
  TreePlacementRefused,
} from "@/application/tree/treePlacement";
import { TreeTopologyMutationBlockedError } from "@/application/tree/treeTopologyMutationRegistry";

type AsyncFn = () => Promise<void>;

export type HistoryKind =
  | "scenes"
  | "codex"
  | "map"
  | "snippets"
  | "pins"
  | "phase"
  | "tags"
  | "foreshadow"
  | "plot"
  | "chronicle"
  | "editor";

export interface HistoryCommand {
  /** 表示中の場面を切り替えない、作者の移動だけに付ける。 */
  treeMove?: true;
  kind: HistoryKind;
  label: string;
  /**
   * Stable backend operation identity. Retrying an idempotent write returns
   * the original undo journal id; keep that replay from adding the same
   * command to history twice.
   */
  operationId?: string;
  /**
   * Stable operation identities represented by a compound command.
   * `runAsTransaction` derives this from its collected commands.
   */
  operationIds?: readonly string[];
  /** Entity id for per-entry invalidation on external writes. */
  entityId?: string;
  /**
   * Every entity owned by a composite command. An external write to any one of
   * these targets invalidates the whole command rather than leaving a replay
   * closure whose mixed OCC snapshot is already stale.
   */
  affectedEntities?: readonly {
    kind: HistoryKind;
    entityId: string;
  }[];
  /** Exact editor document affected by the command, when one exists. */
  documentKey?: DocumentKey;
  /**
   * Keep this command on its source stack when replay hits a version conflict,
   * so a failed CAS does not consume the user's undo/redo entry. Without it the
   * command is dropped and announced.
   */
  retainOnVersionConflict?: boolean;
  undo: AsyncFn;
  redo: AsyncFn;
}

const MAX_HISTORY = 50;
const MAX_SEEN_OPERATION_IDS = 4096;
/**
 * Session/project-scoped replay registry. Project lifecycle calls `clear()`,
 * which resets this alongside both stacks. IDs deliberately survive normal
 * stack eviction and per-entity invalidation.
 */
const seenOperationIds = new Set<string>();
/** 外部の書込みで段を除いた回数。積んだ後に除いた段を、外す時に再び載せないために使う。 */
let invalidationEpoch = 0;
/** 積んだ時に空にした redo の段と、その時の除外の回数。段を外す時に future へ再び載せる。 */
const futureClearedByPush = new WeakMap<
  HistoryCommand,
  { future: HistoryCommand[]; epoch: number }
>();
const pendingHistoryReplays = new Set<Promise<void>>();

function commandOperationIds(command: HistoryCommand): string[] {
  return [
    ...(command.operationId ? [command.operationId] : []),
    ...(command.operationIds ?? []),
  ].filter((id, index, ids) => id.length > 0 && ids.indexOf(id) === index);
}

function rememberOperationIds(ids: readonly string[]): void {
  for (const id of ids) {
    seenOperationIds.add(id);
  }
  while (seenOperationIds.size > MAX_SEEN_OPERATION_IDS) {
    const oldest = seenOperationIds.values().next().value as string | undefined;
    if (oldest === undefined) break;
    seenOperationIds.delete(oldest);
  }
}

/** 積んだことのある操作か、stacks の段の操作と重なるか。 */
function isDuplicateOperation(
  ids: readonly string[],
  stacks: readonly HistoryCommand[],
): boolean {
  return ids.some(
    (id) =>
      seenOperationIds.has(id) ||
      stacks.some((entry) => commandOperationIds(entry).includes(id)),
  );
}

function removeCommandByIdentity(
  stack: HistoryCommand[],
  command: HistoryCommand,
  findFromEnd: boolean,
): HistoryCommand[] | null {
  const index = findFromEnd
    ? stack.lastIndexOf(command)
    : stack.indexOf(command);
  if (index < 0) return null;
  return [...stack.slice(0, index), ...stack.slice(index + 1)];
}

async function runTrackedHistoryReplay(replay: AsyncFn): Promise<void> {
  let pending: Promise<void>;
  try {
    // Invoke synchronously so a lifecycle boundary cannot appear between the
    // scheduling gate and registration of the resulting persistence task.
    pending = Promise.resolve(replay());
  } catch (error) {
    pending = Promise.reject(error);
  }
  pendingHistoryReplays.add(pending);
  try {
    await pending;
  } finally {
    pendingHistoryReplays.delete(pending);
  }
}

async function awaitPendingHistoryReplays(): Promise<void> {
  const failures: unknown[] = [];
  while (pendingHistoryReplays.size > 0) {
    const results = await Promise.allSettled([...pendingHistoryReplays]);
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "One or more history replays failed");
  }
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("global-history-replays"),
  stage: "scoped-mutations",
  flush: awaitPendingHistoryReplays,
});

/**
 * Conflict surfacer registered by the concurrency layer (externalWriteFeed).
 * Kept OUT of this low-level store on purpose: importing tabStore /
 * externalWriteStore here forms a module-init cycle with projectStore→treeStore
 * (treeStore's createStore calls getCurrentProjectId(), which reads
 * useProjectStore before it is initialized → TDZ ReferenceError). Dependency
 * injection via registration keeps globalHistoryStore free of feature-store
 * imports. When no handler is registered, conflict surfacing is a no-op.
 * Commands opt into retaining their source-stack entry with
 * `retainOnVersionConflict`; other commands keep the legacy drop-on-conflict
 * behavior.
 */
let undoConflictHandler: ((cmd: HistoryCommand) => void) | null = null;

export function setUndoConflictHandler(
  handler: ((cmd: HistoryCommand) => void) | null,
): void {
  undoConflictHandler = handler;
}

function surfaceUndoConflict(cmd: HistoryCommand): void {
  undoConflictHandler?.(cmd);
}

/**
 * 版の衝突で段が履歴から無くなる時の知らせ。toast と文は登録する側
 * （externalWriteFeed）が持つ。`retainOnVersionConflict` の段は残るので呼ばない。
 */
let historyDropHandler: ((cmd: HistoryCommand) => void) | null = null;

export function setHistoryDropHandler(
  handler: ((cmd: HistoryCommand) => void) | null,
): void {
  historyDropHandler = handler;
}

function isUnverifiedCodexWrite(error: unknown): boolean {
  return (
    error instanceof CodexEntryWriteUnverifiedError ||
    error instanceof PhaseEntryWriteUnverifiedError
  );
}

/** 失敗で履歴を全部消した時の、error と段の名前。呼び手の知らせに使う。 */
const clearedByFailure = new WeakMap<object, string>();

function markHistoryCleared(error: unknown, cmd: HistoryCommand): void {
  if (typeof error === "object" && error !== null) {
    // 名前の扱いで失敗して、元の error を別の error にしない。
    clearedByFailure.set(error, String(cmd.label ?? "").trim());
  }
}

/** この失敗で履歴が全部消えたなら、失敗した段の名前（空もある）を返す。 */
export function historyClearedLabel(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? clearedByFailure.get(error)
    : undefined;
}

/**
 * 段が自分で理由を知らせる時は、投げる error に `historyNoticeHandled: true`
 * を付ける。段の外し方（残る指定を含む）は変えず、上の共通の知らせと、衝突の
 * 見せ方（帯・読み直し）を出さない。読み直しが要る時は段が自分で行う。
 */
function isHistoryNoticeHandled(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { historyNoticeHandled?: unknown }).historyNoticeHandled === true
  );
}

/**
 * やり直しを断った段より後ろのやり直しが、その段が通った前提の時は、投げる
 * error に `historyDropsLaterRedo: true` を付ける。段と一緒に後ろも捨てる。
 */
function isLaterRedoDropped(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { historyDropsLaterRedo?: unknown }).historyDropsLaterRedo ===
      true
  );
}

/**
 * 衝突の見せ方（帯・読み直し）だけを出さない時は、投げる error に
 * `historyConflictSurfaceSkipped: true` を付ける。共通の知らせは出る。
 */
function isHistoryConflictSurfaceSkipped(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { historyConflictSurfaceSkipped?: unknown })
      .historyConflictSurfaceSkipped === true
  );
}

/**
 * Pending-navigation guard injected by the inline-AI layer (pendingGuard). Same
 * dependency-injection rationale as {@link setUndoConflictHandler}: this
 * low-level store must not import feature stores (inlineAiStore) directly or it
 * forms a module-init cycle. When registered and it returns `true`, undo/redo is
 * vetoed — replaying history while an inline-AI diff is pending would rebuild the
 * active editor doc out from under the un-accepted generated text (data loss).
 * Unregistered → always allowed.
 */
let replayGuard: (() => boolean) | null = null;

export function setHistoryReplayGuard(guard: (() => boolean) | null): void {
  replayGuard = guard;
}

let replayHoldCount = 0;

/** 先行する再生が使う変更枠は、保持を取得してから取ること。 */
export function acquireHistoryReplayHold(): Promise<() => void> {
  return new Promise((resolve) => {
    const acquire = () => {
      replayHoldCount++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        replayHoldCount--;
      });
    };
    if (!useGlobalHistoryStore.getState().isReplaying) return acquire();
    const unsubscribe = useGlobalHistoryStore.subscribe(({ isReplaying }) => {
      if (isReplaying) return;
      unsubscribe();
      acquire();
    });
  });
}

/**
 * Explicit sink for one compound user operation. Feature mutations receive
 * this object as an argument; ambient global state is deliberately forbidden
 * because an `await` yields to unrelated UI events.
 */
export interface HistoryCollector {
  push: (cmd: HistoryCommand) => void;
}

interface HistoryState {
  past: HistoryCommand[];
  future: HistoryCommand[];
  canUndo: boolean;
  canRedo: boolean;
  isReplaying: boolean;
  /**
   * 移動の再生中だけ持つ、道具の段の保留の列。push は列に入れたら true（operationId の
   * 重複は false）、discard は列の同じ段（identity）だけを外す。再生の後に受付順で積む。
   */
  duringMove?: {
    push(entry: HistoryCommand): boolean;
    discard(entry: HistoryCommand): void;
    invalidate(matches: (entry: HistoryCommand) => boolean): void;
  };
  /** 段へ積んだら true。再生中・operationId の重複で無視した時は false。 */
  push: (cmd: HistoryCommand) => boolean;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  clear: () => void;
  /**
   * 積んだ段を、同じ段（identity）だけ past から外す。ほかの段には触れない。段の
   * operationId は忘れ、同じ操作の再試行で積み直せる。積んだ時に空にした redo は、
   * 外す段が past の末尾で、その後に段の除外も段の追加も無かった時だけ future へ再び載せる。
   * 移動の再生中に保留している段は列から外す。移動以外の再生中は何もしない。
   */
  discard: (cmd: HistoryCommand) => void;
  /** Drop history entries targeting an entity after external mutation. */
  invalidateForEntity: (kind: HistoryKind, entityId: string) => void;
  invalidateKind: (kind: HistoryKind) => void;
  /**
   * Run `fn` collecting every `push` it triggers into ONE composite history
   * entry labelled by `meta`. Undo replays the collected undos in reverse
   * order; redo replays the redos forward. Zero pushes → nothing is recorded;
   * any number of pushes → exactly one entry. Use for a single user action that
   * fans out into multiple store mutations.
   */
  runAsTransaction: (
    meta: {
      kind: HistoryKind;
      label: string;
      entityId?: string;
      /**
       * 完了時にこの述語が false を返したら合成エントリを commit しない（破棄）。
       * 例: 非同期 bulk 操作中にプロジェクトが切り替わった場合、旧プロジェクトの
       * 行を参照する undo クロージャを新プロジェクトの履歴へ載せない XPROJ ガード。
       */
      shouldCommit?: () => boolean;
    },
    fn: (collector: HistoryCollector) => Promise<void>,
  ) => Promise<void>;
}

function blocked(cmd: HistoryCommand): boolean {
  if (!canScheduleQuiescenceMutation()) {
    if (cmd.treeMove) notifyTreePlacementFailure();
    return true;
  }
  return (
    isBlockingConfirmOpen() ||
    !!replayGuard?.() ||
    (!cmd.treeMove && isChatNavigationBlocked())
  );
}

/** 移動の再生と独立して確定した道具の段は、再生後に受付順で積む。 */
function startReplay(cmd: HistoryCommand) {
  let entries: HistoryCommand[] = [];
  const duringMove: HistoryState["duringMove"] = cmd.treeMove
    ? {
        push(entry) {
          const { past, future } = useGlobalHistoryStore.getState();
          const stacks = [...past, ...future, ...entries];
          if (isDuplicateOperation(commandOperationIds(entry), stacks)) {
            return false;
          }
          entries.push(entry);
          return true;
        },
        discard(entry) {
          entries = entries.filter((held) => held !== entry);
        },
        invalidate(matches) {
          entries = entries.filter((entry) => !matches(entry));
        },
      }
    : undefined;
  useGlobalHistoryStore.setState({ isReplaying: true, duringMove });
  return () => {
    if (
      !duringMove ||
      useGlobalHistoryStore.getState().duringMove !== duringMove
    )
      return;
    useGlobalHistoryStore.setState({ duringMove: undefined });
    for (const entry of entries) useGlobalHistoryStore.getState().push(entry);
  };
}

function inPlacementOrder(
  direction: "undo" | "redo",
  replay: AsyncFn,
): AsyncFn {
  return async () => {
    const { past, future, isReplaying } = useGlobalHistoryStore.getState();
    if (isReplaying || replayHoldCount > 0) return;
    const cmd = direction === "undo" ? past.at(-1) : future[0];
    const pending = pendingTreeMove();
    if (!pending && !cmd?.treeMove) return replay();
    if (!canScheduleQuiescenceMutation()) return notifyTreePlacementFailure();
    try {
      await runTreePlacement("replay", async () => {
        if (!pending || (await pending)) await replay();
      });
    } catch (error) {
      if (error instanceof TreePlacementRefused) {
        return notifyTreePlacementFailure();
      }
      throw error;
    }
  };
}

export const useGlobalHistoryStore = create<HistoryState>()((set, get) => ({
  past: [],
  future: [],
  canUndo: false,
  canRedo: false,
  isReplaying: false,

  push(cmd) {
    // Safety net: ignore pushes triggered during undo/redo replay so that
    // a missing call-site guard cannot corrupt the timeline. Call sites
    // should still guard themselves to skip building closures on the no-op
    // path (defense in depth).
    if (get().isReplaying) return false;
    const operationIds = commandOperationIds(cmd);
    if (isDuplicateOperation(operationIds, [...get().past, ...get().future])) {
      return false;
    }
    rememberOperationIds(operationIds);
    const { future: clearedFuture } = get();
    if (clearedFuture.length > 0) {
      futureClearedByPush.set(cmd, {
        future: clearedFuture,
        epoch: invalidationEpoch,
      });
    }
    set((state) => {
      const past = [...state.past, cmd].slice(-MAX_HISTORY);
      return { past, future: [], canUndo: true, canRedo: false };
    });
    return true;
  },

  discard(cmd) {
    const { isReplaying, duringMove } = get();
    // 移動以外の再生中は、再生している段の行き先を保つため何もしない。移動の再生は
    // 道具の段を扱わないので、その間は保留の列と past の段を外せる。
    if (isReplaying && !duringMove) return;
    duringMove?.discard(cmd);
    const newPast = removeCommandByIdentity(get().past, cmd, true);
    if (newPast === null) return;
    for (const id of commandOperationIds(cmd)) seenOperationIds.delete(id);
    // 積んだ時に空にした redo は、外す段が past の末尾で、その後に段の除外も段の追加も
    // 無かった時だけ future へ再び載せる。後から段が積まれていれば時間の順が変わるので載せない。
    const cleared = futureClearedByPush.get(cmd);
    futureClearedByPush.delete(cmd);
    const wasLast = get().past[get().past.length - 1] === cmd;
    const future =
      cleared &&
      wasLast &&
      cleared.epoch === invalidationEpoch &&
      get().future.length === 0
        ? cleared.future
        : get().future;
    set({
      past: newPast,
      future,
      canUndo: newPast.length > 0,
      canRedo: future.length > 0,
    });
  },

  undo: inPlacementOrder("undo", async () => {
    const cmd = get().past.at(-1);
    if (!cmd || blocked(cmd)) return;
    const finish = startReplay(cmd);
    let versionConflict = false;
    let contentAdded = false;
    let keepEntry = false;
    let droppedByConflict = false;
    let noticeHandled = false;
    let unverified = false;
    try {
      await runTrackedHistoryReplay(cmd.undo);
    } catch (err) {
      if (
        err instanceof TreePlacementRefused ||
        err instanceof TreeTopologyMutationBlockedError
      ) {
        keepEntry = true;
        notifyTreePlacementFailure();
      } else if (hasIpcErrorCode(err, CODEX_HISTORY_CONTENT_ADDED)) {
        contentAdded = true;
        toast.error(i18next.t("codex.history.createUndoContentAdded"));
      } else if (hasIpcErrorCode(err, "PLOT_PLANS_UNREADABLE")) {
        // 読めなかった予定は書き換えない。段を進めず、履歴をそのまま残す。
        keepEntry = true;
        throw err;
      } else if (hasIpcErrorCode(err, "NEX_EXISTENCE_SYNC_FAILED")) {
        // Native rolled the whole replay back (SRD/1 HK3). Checked before the
        // version-conflict wording; the entry keeps its requestId for a retry.
        keepEntry = true;
        throw err;
      } else if (isVersionConflictError(err)) {
        versionConflict = true;
        noticeHandled = isHistoryNoticeHandled(err);
        if (!noticeHandled && !isHistoryConflictSurfaceSkipped(err))
          surfaceUndoConflict(cmd);
      } else if (isUnknownIpcOutcomeError(err)) {
        // The native write may already have committed. Keep the exact command
        // closure reachable so the user can retry with its retained requestId.
        keepEntry = true;
        throw err;
      } else if (isUnverifiedCodexWrite(err)) {
        unverified = true;
      } else {
        get().clear();
        markHistoryCleared(err, cmd);
        throw err;
      }
    } finally {
      set((state) => {
        if (state.isReplaying === false) return state;
        if (keepEntry) {
          return { ...state, isReplaying: false };
        }
        if (versionConflict || contentAdded || unverified) {
          if (versionConflict && cmd.retainOnVersionConflict) {
            // 残る段でも、再生中に外の書込みが先に除いていれば無くなっている。
            droppedByConflict = !state.past.includes(cmd);
            return { ...state, isReplaying: false };
          }
          // 再生中に外の書込みが先に除いた場合も、この段は無くなる。
          droppedByConflict = versionConflict;
          const newPast = removeCommandByIdentity(state.past, cmd, true);
          if (newPast === null) {
            return {
              ...state,
              canUndo: state.past.length > 0,
              canRedo: state.future.length > 0,
              isReplaying: false,
            };
          }
          return {
            past: newPast,
            future: state.future,
            canUndo: newPast.length > 0,
            canRedo: state.future.length > 0,
            isReplaying: false,
          };
        }
        const newPast = removeCommandByIdentity(state.past, cmd, true);
        if (newPast === null) {
          return {
            ...state,
            canUndo: state.past.length > 0,
            canRedo: state.future.length > 0,
            isReplaying: false,
          };
        }
        const newFuture = [cmd, ...state.future];
        return {
          past: newPast,
          future: newFuture,
          canUndo: newPast.length > 0,
          canRedo: true,
          isReplaying: false,
        };
      });
      finish();
      if (droppedByConflict && !noticeHandled) historyDropHandler?.(cmd);
    }
  }),

  redo: inPlacementOrder("redo", async () => {
    const cmd = get().future[0];
    if (!cmd || blocked(cmd)) return;
    const finish = startReplay(cmd);
    let versionConflict = false;
    let contentAdded = false;
    let keepEntry = false;
    let droppedByConflict = false;
    let noticeHandled = false;
    let dropLaterRedo = false;
    let unverified = false;
    try {
      await runTrackedHistoryReplay(cmd.redo);
    } catch (err) {
      if (
        err instanceof TreePlacementRefused ||
        err instanceof TreeTopologyMutationBlockedError
      ) {
        keepEntry = true;
        notifyTreePlacementFailure();
      } else if (hasIpcErrorCode(err, CODEX_HISTORY_CONTENT_ADDED)) {
        contentAdded = true;
        toast.error(i18next.t("codex.history.deleteRedoContentAdded"));
      } else if (hasIpcErrorCode(err, "PLOT_PLANS_UNREADABLE")) {
        // 読めなかった予定は書き換えない。段を進めず、履歴をそのまま残す。
        keepEntry = true;
        throw err;
      } else if (hasIpcErrorCode(err, "NEX_EXISTENCE_SYNC_FAILED")) {
        // Native rolled the whole replay back (SRD/1 HK3). Checked before the
        // version-conflict wording; the entry keeps its requestId for a retry.
        keepEntry = true;
        throw err;
      } else if (isVersionConflictError(err)) {
        versionConflict = true;
        noticeHandled = isHistoryNoticeHandled(err);
        dropLaterRedo = isLaterRedoDropped(err);
        if (!noticeHandled && !isHistoryConflictSurfaceSkipped(err))
          surfaceUndoConflict(cmd);
      } else if (isUnknownIpcOutcomeError(err)) {
        // See undo: preserving the source stack preserves the idempotency
        // request identity captured by this history command.
        keepEntry = true;
        throw err;
      } else if (isUnverifiedCodexWrite(err)) {
        unverified = true;
      } else {
        get().clear();
        markHistoryCleared(err, cmd);
        throw err;
      }
    } finally {
      set((state) => {
        if (state.isReplaying === false) return state;
        if (keepEntry) {
          return { ...state, isReplaying: false };
        }
        if (versionConflict || contentAdded || unverified) {
          if (versionConflict && cmd.retainOnVersionConflict) {
            droppedByConflict = !state.future.includes(cmd);
            return { ...state, isReplaying: false };
          }
          droppedByConflict = versionConflict;
          const newFuture = removeCommandByIdentity(state.future, cmd, false);
          if (newFuture === null) {
            return {
              ...state,
              canUndo: state.past.length > 0,
              canRedo: state.future.length > 0,
              isReplaying: false,
            };
          }
          const kept = dropLaterRedo
            ? state.future.slice(0, state.future.indexOf(cmd))
            : newFuture;
          return {
            past: state.past,
            future: kept,
            canUndo: state.past.length > 0,
            canRedo: kept.length > 0,
            isReplaying: false,
          };
        }
        const newFuture = removeCommandByIdentity(state.future, cmd, false);
        if (newFuture === null) {
          return {
            ...state,
            canUndo: state.past.length > 0,
            canRedo: state.future.length > 0,
            isReplaying: false,
          };
        }
        const newPast = [...state.past, cmd];
        return {
          past: newPast,
          future: newFuture,
          canUndo: true,
          canRedo: newFuture.length > 0,
          isReplaying: false,
        };
      });
      finish();
      if (droppedByConflict && !noticeHandled) historyDropHandler?.(cmd);
    }
  }),

  clear() {
    seenOperationIds.clear();
    set({
      past: [],
      future: [],
      canUndo: false,
      canRedo: false,
      isReplaying: false,
      duringMove: undefined,
    });
  },

  invalidateForEntity(kind, entityId) {
    invalidationEpoch += 1;
    set((state) => {
      const matches = (c: HistoryCommand) =>
        (c.kind === kind && c.entityId === entityId) ||
        c.affectedEntities?.some(
          (affected) =>
            affected.kind === kind && affected.entityId === entityId,
        ) === true;
      state.duringMove?.invalidate(matches);
      const past = state.past.filter((c) => !matches(c));
      const future = state.future.filter((c) => !matches(c));
      return {
        past,
        future,
        canUndo: past.length > 0,
        canRedo: future.length > 0,
      };
    });
  },

  invalidateKind(kind) {
    invalidationEpoch += 1;
    set((state) => {
      const matches = (command: HistoryCommand) =>
        command.kind === kind ||
        command.affectedEntities?.some((affected) => affected.kind === kind) ===
          true;
      state.duringMove?.invalidate(matches);
      const past = state.past.filter((command) => !matches(command));
      const future = state.future.filter((command) => !matches(command));
      return {
        past,
        future,
        canUndo: past.length > 0,
        canRedo: future.length > 0,
      };
    });
  },

  async runAsTransaction(meta, fn) {
    // Replay must never create history. Pass a no-op collector so feature
    // mutations can keep the same explicit call shape.
    if (get().isReplaying) {
      await fn({ push: () => {} });
      return;
    }
    // A new compound UI operation is subject to the same lifecycle barrier as
    // a direct undo/redo. Existing replay is allowed above so strict
    // quiescence can wait for and finish work that began before acquisition.
    if (!canScheduleQuiescenceMutation()) return;
    const entries: HistoryCommand[] = [];
    const collectedOperationIds = new Set<string>();
    const collector: HistoryCollector = {
      push: (command) => {
        const operationIds = commandOperationIds(command);
        if (
          operationIds.some(
            (id) => seenOperationIds.has(id) || collectedOperationIds.has(id),
          )
        ) {
          return;
        }
        entries.push(command);
        for (const id of operationIds) collectedOperationIds.add(id);
      },
    };
    // A rejected callback commits no composite entry. Already-persisted
    // feature mutations remain an operation-level atomicity concern, but they
    // cannot contaminate unrelated history.
    await fn(collector);
    if (entries.length === 0) return;
    // 完了ガード: 例えば await 中にプロジェクトが切り替わった場合、旧プロジェクトの
    // 行を参照するクロージャを新プロジェクトの履歴へ commit しない（XPROJ 汚染防止）。
    if (meta.shouldCommit && !meta.shouldCommit()) return;
    get().push({
      kind: meta.kind,
      label: meta.label,
      ...(collectedOperationIds.size > 0
        ? { operationIds: [...collectedOperationIds] }
        : {}),
      entityId: meta.entityId,
      async undo() {
        for (let i = entries.length - 1; i >= 0; i--) {
          await entries[i].undo();
        }
      },
      async redo() {
        for (const entry of entries) {
          await entry.redo();
        }
      },
    });
  },
}));
