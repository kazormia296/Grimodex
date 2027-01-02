import type { Editor } from "@tiptap/core";
import { useAutoRuby } from "./autoRuby/useAutoRuby";
import { useCodexCompletion } from "./codexCompletion/useCodexCompletion";

/** Codex の項目名を打つ時の助け（入力補完と自動ルビ）。自動ルビは場面の本文にだけ付ける。 */
export function useCodexTypingAids(
  editor: Editor | null,
  node: { id: string; nodeType: string } | null | undefined,
  active: boolean,
): void {
  useCodexCompletion(editor, active);
  useAutoRuby(editor, node?.nodeType === "scene" ? node.id : null, active);
}
