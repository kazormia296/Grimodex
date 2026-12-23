import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  createOwnerStickyMemory,
  type OwnerStickyKeys,
} from "@/features/editor/stickies/ownerStickyMemory";
import type { HistoryCommand } from "@/store/globalHistoryStore";
import { writeHistorySink } from "./writeHistorySink";
import { applyUndoJournal } from "./undoJournal";

/** The journal stays replayable after the turn ends, within its original workspace and project. */
export function pushCommittedWriteHistory(
  projectId: string,
  command: Pick<HistoryCommand, "kind" | "label"> & {
    operationId: string;
    entityId: string;
  },
  refresh: (isCurrent: () => boolean) => Promise<void>,
  /** 作成の書き込み（undo が持ち主を削除する）だけに渡す。付箋の key を返す。 */
  createdOwnerStickyKeys?: () => OwnerStickyKeys,
) {
  const history = writeHistorySink();
  if (!history) return;
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const isCurrent = () => isCurrentMutationAuthority(authority);
  const stickies = createOwnerStickyMemory(projectId);
  const replay = async (direction: "undo" | "redo") => {
    if (!isCurrent()) return;
    if (direction === "undo" && createdOwnerStickyKeys) {
      await stickies.capture(command.entityId, createdOwnerStickyKeys());
    }
    await applyUndoJournal(command.operationId, direction);
    if (direction === "redo") await stickies.restore(command.entityId);
    if (isCurrent()) await refresh(isCurrent);
  };
  history.push({
    ...command,
    undo: () => replay("undo"),
    redo: () => replay("redo"),
  });
}
