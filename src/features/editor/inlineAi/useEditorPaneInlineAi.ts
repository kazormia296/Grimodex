import { useLayoutEffect, useMemo, useRef } from "react";
import type { Editor } from "@tiptap/core";
import { isElectron } from "@/lib/shell";
import type { DocumentKey } from "../document/documentKey";
import type { GroupIndex } from "../tabStore";
import type { StagedProsePorts } from "./applyStagedProse";
import { useAgentProseStaging } from "./useAgentProseStaging";
import {
  useInlineAiDiff,
  type InlineAiProjectionAuthority,
  type PrepareInlineAiSave,
} from "./useInlineAiDiff";
import { hasNoInlineAiPreview, useInlineAiStore } from "./inlineAiStore";
import { proseRevertWatch } from "./proseRevertWatch";

interface EditorPaneInlineAiOptions {
  editor: Editor | null;
  dbNativeEditor: Editor | null;
  nodeId: string;
  groupIndex: GroupIndex;
  inlineAiProjection: InlineAiProjectionAuthority;
  splitSceneKey: DocumentKey | null;
  stagingGroup?: GroupIndex;
  isDatabaseScene: boolean;
  prepareSave?: PrepareInlineAiSave;
  captureSave: StagedProsePorts["captureSave"];
  persistStagedProse: StagedProsePorts["persist"];
  reloadStagedProse: StagedProsePorts["reload"];
  cancel: () => void;
  isDirtyRef: React.RefObject<boolean>;
  schedule: () => boolean;
}

export function useEditorPaneInlineAi({
  editor,
  dbNativeEditor,
  nodeId,
  groupIndex,
  inlineAiProjection,
  splitSceneKey,
  stagingGroup,
  isDatabaseScene,
  prepareSave,
  captureSave,
  persistStagedProse,
  reloadStagedProse,
  cancel,
  isDirtyRef,
  schedule,
}: EditorPaneInlineAiOptions) {
  const inlineAiDiff = useInlineAiDiff(
    dbNativeEditor,
    groupIndex,
    inlineAiProjection,
    splitSceneKey,
    isDatabaseScene ? prepareSave : undefined,
  );
  const { generate, retry, showProvidedText } = inlineAiDiff;
  // 分割ビューで両ペインが同じツールバーを二重表示しないよう、pending セッションを
  // 所有するペイン (activeEditor === このペインの editor) でだけ Toolbar を出す。
  const inlineAiOwnerEditor = useInlineAiStore((s) => s.activeEditor);
  const isInlineAiOwner =
    inlineAiOwnerEditor != null && inlineAiOwnerEditor === editor;
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (!editor || !isDatabaseScene) return;
    const clear = () => proseRevertWatch.clear(nodeId, editor);
    editor.on("destroy", clear);
    return () => {
      editor.off("destroy", clear);
      clear();
    };
  }, [editor, isDatabaseScene, nodeId]);
  const stagedProse = useMemo(
    () =>
      isElectron() && isDatabaseScene
        ? {
            captureSave,
            isCurrentEditor: (candidate: Editor) =>
              mounted.current &&
              !candidate.isDestroyed &&
              inlineAiProjection.readyRef.current &&
              inlineAiProjection.documentKeyRef?.current?.id === nodeId &&
              candidate === editor,
            persist: persistStagedProse,
            reload: reloadStagedProse,
          }
        : undefined,
    [
      captureSave,
      editor,
      inlineAiProjection,
      isDatabaseScene,
      nodeId,
      persistStagedProse,
      reloadStagedProse,
    ],
  );
  const {
    acceptWithStaging,
    rejectWithStaging,
    deferWithStaging,
    isApplyingStagedProse,
  } = useAgentProseStaging(
    dbNativeEditor,
    nodeId,
    inlineAiDiff,
    stagingGroup,
    stagedProse,
    inlineAiProjection,
    groupIndex,
  );
  // 差分の間は保存せず、生成文の挿入前に止まった場合だけ打鍵の予約を戻す。
  const inlineAiStatus = useInlineAiStore((s) => s.status);
  useLayoutEffect(() => {
    if (inlineAiStatus !== "idle" && inlineAiOwnerEditor === editor) {
      cancel();
      return useInlineAiStore.subscribe((ai, previous) => {
        if (
          ai.status === "idle" &&
          previous.activeEditor === editor &&
          isDirtyRef.current &&
          hasNoInlineAiPreview(previous)
        )
          schedule();
      });
    }
  }, [
    inlineAiStatus,
    inlineAiOwnerEditor,
    editor,
    cancel,
    isDirtyRef,
    schedule,
  ]);
  return {
    generate,
    retry,
    showProvidedText,
    isInlineAiOwner,
    acceptWithStaging,
    rejectWithStaging,
    deferWithStaging,
    isApplyingStagedProse,
  };
}
