import i18next from "i18next";
import { toast } from "sonner";
import { getNode } from "./api";
import { isNoteHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";

// 同じノートを複数の画面で変更しても、各保存が終わるまで除外する。
const pendingExclusions = new Set<{ id: string }>();

export function beginNoteExclusion(id: string) {
  const change = { id };
  pendingExclusions.add(change);
  return () => pendingExclusions.delete(change);
}

export function isNoteExclusionPending(id: string) {
  return [...pendingExclusions].some((change) => change.id === id);
}

/** AI の操作と道具は、表示用の写しではなく保存された設定を使う。 */
export async function canReadNodeForAi(id: string): Promise<boolean> {
  try {
    const node = await getNode(id, "ai");
    return !node || !isNoteHiddenFromAi(node);
  } catch {
    return false;
  }
}

export async function blockHiddenNote(id: string): Promise<boolean> {
  if (await canReadNodeForAi(id)) return false;
  notifyHiddenNote();
  return true;
}

export function notifyHiddenNote() {
  const key = "inlineAi.noteHidden";
  const reason = i18next.t(key);
  toast.info(reason, { id: key });
  return reason;
}
