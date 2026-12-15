import { useTranslation } from "react-i18next";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { useTreeStore } from "@/features/tree/treeStore";
import { useChatStore } from "../chatStore";

/**
 * 場面の範囲で開いているノートが「AI から除外」のとき、入力欄の上に 1 行を出す。
 * 送信の文脈と同じ判定（chatScope が scene、threadFocus なし、開いている ID）を使う。
 */
export function ExcludedSceneNoteNotice() {
  const { t } = useTranslation();
  const chatScope = useChatStore((s) => s.chatScope);
  const threadFocused = useChatStore((s) => s.threadFocusOverride !== null);
  const activeSceneId = useChatStore((s) => s.activeSceneId);
  const excluded = useTreeStore((s) => {
    const node = s.nodes.find((candidate) => candidate.id === activeSceneId);
    return (
      node !== undefined &&
      node.nodeType === "note" &&
      isCodexContextModeHiddenFromAi(node.contextMode ?? "mentioned")
    );
  });

  if (chatScope !== "scene" || threadFocused || !excluded) return null;

  return (
    <p
      role="status"
      data-testid="excluded-scene-note-notice"
      className="mb-1.5 rounded-md border border-border bg-accent/30 px-2.5 py-1 text-xs text-muted-foreground"
    >
      {t("chat.excludedSceneNoteNotice")}
    </p>
  );
}
