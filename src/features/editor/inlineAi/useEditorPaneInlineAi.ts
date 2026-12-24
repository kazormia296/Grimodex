import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { Editor } from "@tiptap/core";
import {
  useProseStagingStore,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { isElectron } from "@/lib/shell";
import { encodeDocumentKey, type DocumentKey } from "../document/documentKey";
import { useTabStore, type GroupIndex } from "../tabStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { StagedProsePorts } from "./applyStagedProse";
import { isSceneDisplayedInBothGroups } from "./editorDocumentRegistry";
import { rebuildInlineAiContextForSend } from "./inlineAiContext";
import type { InlineAiCommand, InlineAiContext } from "./inlineAiTypes";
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
  const previewProposal = useRef<PendingProseProposal | null>(null);
  const acceptedProposal = useRef<PendingProseProposal | null>(null);
  const savedStarts = useRef<WeakSet<() => boolean> | null>(null);
  const acquireForStart =
    isDatabaseScene && prepareSave
      ? (canSave?: () => boolean) => {
          if (
            !isElectron() ||
            !dbNativeEditor ||
            (canSave &&
              splitSceneKey &&
              isSceneDisplayedInBothGroups(nodeId, useTabStore.getState()))
          )
            return;

          const { pending, reproposalHold, enqueue } =
            useProseStagingStore.getState();
          if (reproposalHold) return "deferred";
          if (canSave && savedStarts.current?.delete(canSave)) return "done";
          const proposal = acceptedProposal.current;
          const watch = proseRevertWatch.get(nodeId);
          const key = inlineAiProjection.documentKeyRef?.current;
          if (
            !isDirtyRef.current ||
            !key ||
            key.id !== nodeId ||
            !watch ||
            watch.editor !== dbNativeEditor ||
            proposal?.sceneId !== nodeId ||
            proposal.stagingId !== watch.stagingId ||
            (pending && pending.stagingId !== watch.stagingId) ||
            pending?.receipt ||
            JSON.stringify(dbNativeEditor.state.doc.toJSON()) !==
              watch.preContentJson ||
            captureSave()?.binding.loadedVersion == null
          )
            return;

          // 分割では保存後の再読だけを表示し、元の提案から別の分割保存を始めない。
          if (canSave && !pending) enqueue({ ...proposal, receipt: undefined });
          return acquireReproposalPriority(
            {
              sceneId: nodeId,
              documentKey: encodeDocumentKey(key),
              projectionKey: inlineAiProjection.keyRef.current,
              groupIndex,
            },
            watch.stagingId,
          );
        }
      : undefined;
  const prepareSinglePaneStart: PrepareInlineAiSave | undefined =
    acquireForStart && prepareSave
      ? (canSave) => {
          const hold = acquireForStart(canSave);
          if (typeof hold === "string") return hold;
          if (!hold) return prepareSave(canSave);
          const saving = prepareSave(canSave);
          if (typeof saving === "string") {
            hold.release(saving === "failed" ? "save-failed" : "normal-save");
            return saving;
          }
          return saving.then(
            (result) => {
              if (result !== "done") {
                hold.release(
                  result === "failed" ? "save-failed" : "normal-save",
                );
                return result;
              }
              if (useProseStagingStore.getState().reproposalHold !== hold)
                return result;
              // 再確認にも押下時の canSave が渡るので、その押下だけに保存結果を引き継ぐ。
              (savedStarts.current ??= new WeakSet()).add(canSave);
              return "deferred";
            },
            () => {
              hold.release("save-failed");
              return "failed";
            },
          );
        }
      : undefined;
  const acquireSplit = (stop: (expired: boolean) => void) => {
    const hold = acquireForStart?.();
    if (!hold || typeof hold === "string")
      return hold === null ? "deferred" : hold;
    // 後続の保持が解放理由を上書きする前に、この押下の終了だけを拾う。
    let saved = false;
    let shown = false;
    const unsubscribe = useProseStagingStore.subscribe((next) => {
      if (next.reproposalHold === hold) return;
      unsubscribe();
      const reason = next.lastReleaseReason;
      shown = reason === "shown";
      if (
        reason === "left-scene" ||
        reason === "scope-changed" ||
        reason === "workspace-reset" ||
        reason === "save-failed" ||
        reason === "expired" ||
        (saved && shown)
      )
        stop(reason === "expired");
    });
    return {
      release: hold.release,
      shown: () => shown,
      waiting() {
        saved = true;
        return !!useProseStagingStore.getState().reproposalHold;
      },
    };
  };
  const inlineAiDiff = useInlineAiDiff(
    dbNativeEditor,
    groupIndex,
    inlineAiProjection,
    splitSceneKey,
    prepareSinglePaneStart &&
      Object.assign(prepareSinglePaneStart, { acquireSplit }),
  );
  const { generate, retry, showProvidedText } = inlineAiDiff;
  // 再試行で文脈を組み直せる形にして、生成を始める関数を返す。
  const retryableRun = useCallback(
    (command: InlineAiCommand) => (context: InlineAiContext) =>
      generate(command, context, undefined, {
        projectId: useTreeStore.getState().projectId,
        build: (first) =>
          rebuildInlineAiContextForSend(
            first,
            useCodexStore.getState().entries,
            inlineAiProjection.documentKeyRef?.current,
          ),
      }),
    [generate, inlineAiProjection],
  );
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
            captureSave: () => {
              const snapshot = captureSave();
              previewProposal.current = useProseStagingStore.getState().pending;
              return snapshot;
            },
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
    acceptWithStaging: acceptStagedProse,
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
  const acceptWithStaging = useCallback(async () => {
    const proposal = previewProposal.current;
    await acceptStagedProse();
    if (proposal?.stagingId === proseRevertWatch.get(nodeId)?.stagingId)
      acceptedProposal.current = proposal;
  }, [acceptStagedProse, nodeId]);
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
    retryableRun,
    retry,
    showProvidedText,
    isInlineAiOwner,
    acceptWithStaging,
    rejectWithStaging,
    deferWithStaging,
    isApplyingStagedProse,
  };
}
