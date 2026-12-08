// 本文への差し込み先を決める。分割表示では、左の区画へ決め打ちしない。
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { useTabStore } from "./tabStore";

/**
 * origin は操作が起きた区画のエディタ。無ければ最後に操作した区画。
 * 分割表示で入れられない時は、左へ回さずに知らせて null を返す。
 */
export function resolveInsertEditor(
  slots: { editor: Editor | null; rightEditor: Editor | null },
  origin?: Editor,
  notify = true,
): Editor | null {
  const tabs = useTabStore.getState();
  // 縦並びに右の区画は無い。
  const split = tabs.secondaryGroupOpen && !tabs.isLinearMode;
  const target = origin
    ? !origin.isDestroyed && origin.isEditable
      ? origin
      : null
    : split && tabs.activeGroupIndex === 1
      ? slots.rightEditor
      : slots.editor;
  if (!target && split && notify) {
    toast.error(i18next.t("editor.insertTargetUnavailable"));
  }
  return target;
}
