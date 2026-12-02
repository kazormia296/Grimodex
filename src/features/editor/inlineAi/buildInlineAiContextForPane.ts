import type { Editor } from "@tiptap/react";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import type { DocumentKey } from "../document/documentKey";
import { buildInlineAiContextForSend } from "./inlineAiContext";

/**
 * 編集画面（EditorPane）から AI へ送る context を作る。3 か所の送信（コマンド・パレット・A/B）が同じ読み方をするので、
 * ここに 1 つにまとめる。`documentKey` は編集中の文書で、Codex の hidden の Phase の本文なら送信の出口が止める。
 */
export function buildInlineAiContextForPane(input: {
  editor: Editor;
  nodeId: string;
  documentKey: DocumentKey | null;
  arg?: string;
}) {
  const { nodes, projectId } = useTreeStore.getState();
  const node = nodes.find((candidate) => candidate.id === input.nodeId);
  return buildInlineAiContextForSend({
    documentKey: input.documentKey,
    editor: input.editor,
    projectTitle: useWorkspaceStore.getState().activeWorkspaceName ?? "",
    sceneTitle: node?.title ?? "",
    matchedCodexIds: useCodexHighlightStore.getState().matchedEntryIds,
    codexEntries: useCodexStore.getState().entries,
    arg: input.arg,
    projectId,
    sceneId: node?.id ?? null,
  });
}
