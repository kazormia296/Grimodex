import { useEffect } from "react";
import type { Editor } from "@tiptap/core";
import type { DocumentKey } from "../document/documentKey";
import type { GroupIndex } from "../tabStore";
import { useAgentProseStaging } from "./useAgentProseStaging";
import {
  useInlineAiDiff,
  type InlineAiProjectionAuthority,
} from "./useInlineAiDiff";
import { useInlineAiStore } from "./inlineAiStore";

interface EditorPaneInlineAiOptions {
  editor: Editor | null;
  dbNativeEditor: Editor | null;
  nodeId: string;
  groupIndex: GroupIndex;
  inlineAiProjection: InlineAiProjectionAuthority;
  splitSceneKey: DocumentKey | null;
  stagingGroup?: GroupIndex;
  cancel: () => void;
}

export function useEditorPaneInlineAi({
  editor,
  dbNativeEditor,
  nodeId,
  groupIndex,
  inlineAiProjection,
  splitSceneKey,
  stagingGroup,
  cancel,
}: EditorPaneInlineAiOptions) {
  const inlineAiDiff = useInlineAiDiff(
    dbNativeEditor,
    groupIndex,
    inlineAiProjection,
    splitSceneKey,
  );
  const { generate, retry, showProvidedText } = inlineAiDiff;
  // 分割ビューで両ペインが同じツールバーを二重表示しないよう、pending セッションを
  // 所有するペイン (activeEditor === このペインの editor) でだけ Toolbar を出す。
  const inlineAiOwnerEditor = useInlineAiStore((s) => s.activeEditor);
  const isInlineAiOwner =
    inlineAiOwnerEditor != null && inlineAiOwnerEditor === editor;
  const { acceptWithStaging, rejectWithStaging } = useAgentProseStaging(
    dbNativeEditor,
    nodeId,
    inlineAiDiff,
    stagingGroup,
  );
  // inline-AI がこのペインで生成/プレビュー中 (非 idle = 未 accept のテキスト
  // が doc に入っている) は、arm 済みの autosave タイマーも解除する。
  // onUpdate の gate は「新規 schedule の抑止」しかせず、直前の編集で arm
  // 済みのタイマーは発火して未 accept のプレビュー本文ごと persist して
  // しまう (無帰属 AI テキストの焼き込み + version bump)。accept/reject で
  // idle に戻ると reset+dispatch の onUpdate が改めて schedule するので、
  // ここで消した「打鍵分の保存」は取りこぼされない。
  // saveLatestFn 側でも同じ owner 判定を行うため、unmount flush / workspace
  // quiesce を含む全てのこのペイン経由の保存入口でプレビューを拒否する。
  const inlineAiStatus = useInlineAiStore((s) => s.status);
  useEffect(() => {
    if (inlineAiStatus !== "idle" && inlineAiOwnerEditor === editor) {
      cancel();
    }
  }, [inlineAiStatus, inlineAiOwnerEditor, editor, cancel]);
  return {
    generate,
    retry,
    showProvidedText,
    isInlineAiOwner,
    acceptWithStaging,
    rejectWithStaging,
  };
}
