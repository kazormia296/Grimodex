import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  createOwnerStickyMemory,
  type OwnerStickyKeys,
} from "@/features/editor/stickies/ownerStickyMemory";
import {
  useGlobalHistoryStore,
  type HistoryCommand,
} from "@/store/globalHistoryStore";
import { writeHistorySink } from "./writeHistorySink";
import { applyUndoJournal } from "./undoJournal";

/**
 * 段の行が覚えている版。再生の前に `before` で読み、再生が同じ取引で書いた版を `settle` で受ける。
 * 覚えが無い・確かめられない時は `before` が undefined を返し、版は進めない。
 */
export interface ReplayVersionMemory {
  before(direction: "undo" | "redo"): number | undefined;
  settle(direction: "undo" | "redo", written: number): void;
}

/**
 * The journal stays replayable after the turn ends, within its original workspace and project.
 * 積んだ段を返す（移動以外の再生中・重複で積めなかった時は undefined。移動の再生中は保留した段を返す）。行が無いと後で分かった時に
 * {@link discardCommittedWriteHistory} で、その段だけを外すために使う。
 */
export function pushCommittedWriteHistory(
  projectId: string,
  command: Pick<HistoryCommand, "kind" | "label"> & {
    operationId: string;
    entityId: string;
  },
  refresh: (isCurrent: () => boolean) => Promise<void>,
  /** 作成の書き込み（undo が持ち主を削除する）だけに渡す。付箋の key を返す。 */
  createdOwnerStickyKeys?: () => OwnerStickyKeys,
  /** AI の作成と更新の段で渡す。再生が書いた版を、画面の覚えに進めるかを決める。 */
  versions?: ReplayVersionMemory,
): HistoryCommand | undefined {
  const history = writeHistorySink();
  if (!history) return undefined;
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const isCurrent = () => isCurrentMutationAuthority(authority);
  const stickies = createOwnerStickyMemory(projectId);
  const replay = async (direction: "undo" | "redo") => {
    if (!isCurrent()) return;
    if (direction === "undo" && createdOwnerStickyKeys) {
      await stickies.capture(command.entityId, createdOwnerStickyKeys());
    }
    const before = versions?.before(direction);
    const written = await applyUndoJournal(command.operationId, direction);
    // 再生が実際に書いた版（同じ取引）が、覚えの次の版と一つ違う時だけ覚えを進める。
    if (
      written !== undefined &&
      before !== undefined &&
      written === before + 1
    ) {
      versions?.settle(direction, written);
    }
    if (direction === "redo") await stickies.restore(command.entityId);
    if (isCurrent()) await refresh(isCurrent);
  };
  const entry: HistoryCommand = {
    ...command,
    undo: () => replay("undo"),
    redo: () => replay("redo"),
  };
  return history.push(entry) ? entry : undefined;
}

/** 行が無いと確かめた時に、積んだ段だけを外す。段が無ければ何もしない。 */
export function discardCommittedWriteHistory(
  entry: HistoryCommand | undefined,
): void {
  if (entry) useGlobalHistoryStore.getState().discard(entry);
}
