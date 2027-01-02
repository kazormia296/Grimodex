import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import { useRef, useMemo } from "react";
import { useEditor } from "@tiptap/react";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createEditorProjectionGuardExtension } from "@/features/editor/editorProjectionGuard";
import { getFileBackedEditorExtensions } from "@/features/external-mount/fileBackedEditorExtensions";
import { useTreeStore } from "@/features/tree/treeStore";
import type { CodexMentionPopupState } from "@/features/codex/CodexMentionExtension";
import {
  documentKeyForEditor,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import type { EditorDocumentTarget } from "./document/types";
import { useEditorStore } from "@/features/editor/editorStore";
import { parseClipboardHtml } from "@/lib/clipboardAttribution";
import {
  pasteExternalText,
  notePlainPasteKeyDown,
  consumePlainPaste,
} from "@/features/editor/markdownPaste";
import { handleZenEscapeKeyDown } from "@/features/editor/zenEscape";
import { shouldHandleEditorUpdate } from "@/features/editor/editorEventPolicy";
import {
  handleSceneEditorTransaction,
  type LoadedTimelapseDescriptor,
  type SceneBeatIndexState,
} from "@/features/editor/sceneEditorTransactionPipeline";
import { setLogicalScrollOffset } from "@/features/editor/editorLayout";
import { readLoadedPhaseBodySource } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import {
  hasStagedProsePreview,
  STAGED_PROSE_COMMITTED,
} from "./inlineAi/stagedProsePreview";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  useSceneContentStore,
  hasOtherLiveContentSubscriber,
} from "@/features/editor/sceneContentStore";
import { createSenderVersionReader } from "@/features/editor/document/liveMirrorVersion";
import { shouldAutoDraftTransition } from "@/features/editor/autoStatusTransition";
import { getDocText } from "@/features/editor/RubyNode";
import { debugLog } from "@/lib/debugLog";
import { summarizeTransactionSteps } from "@/features/editor/transactionLogSummary";
import { markStart, markEnd } from "@/lib/perfLog";
import type { SceneStatus } from "@/features/tree/treeStore";
import type { GroupIndex, TabContentType } from "@/features/editor/tabStore";
import { useFocusedContentEditorStore } from "@/store/focusedContentEditorStore";
import type { RefObject } from "react";
import type { EditorInstanceId } from "./document/documentKey";
import type { SplitLineage } from "./document/splitLineage";
import type { EditorCursorState } from "./useEditorPaneDocumentLoad";
import type { AutoSave } from "@/hooks/useAutoSave";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";

export function editorExtensionKind(key: DocumentKey | EditorDocumentTarget) {
  return key.kind === "tree" ? key.storage : "entry";
}

interface EditorPaneTipTapOptions {
  documentSession: Pick<EditorDocumentSession, "mutationGate" | "setDirtyRef">;
  nodeId: string;
  contentType: TabContentType;
  groupIndex: GroupIndex;
  onFocus: () => void;
  isFileBacked: boolean;
  editorRef: RefObject<ReturnType<typeof useEditor> | null>;
  editorContainerRef: RefObject<HTMLDivElement | null>;
  editorInstanceIdRef: RefObject<EditorInstanceId>;
  loadedDocumentKeyRef: RefObject<DocumentKey | null>;
  loadedTimelapseDescriptorRef: RefObject<LoadedTimelapseDescriptor | null>;
  saveSceneIdRef: RefObject<string>;
  wasEmptyRef: RefObject<boolean>;
  pendingCursorRestoreRef: RefObject<EditorCursorState | null>;
  isVerticalModeNow: () => boolean;
  inputProjectionReadyRef: RefObject<boolean>;
  editorWritableRef: RefObject<boolean>;
  isApplyingExternalUpdate: RefObject<boolean>;
  isApplyingProgrammaticProjectionUpdate: RefObject<boolean>;
  splitLineage: SplitLineage;
  schedule: AutoSave["schedule"];
  setMentionPopupState: (popup: CodexMentionPopupState | null) => void;
  setMentionIndex: (index: number) => void;
}

export function useEditorPaneTipTap({
  documentSession,
  nodeId,
  contentType,
  groupIndex,
  onFocus,
  isFileBacked,
  editorRef,
  editorContainerRef,
  editorInstanceIdRef,
  loadedDocumentKeyRef,
  loadedTimelapseDescriptorRef,
  saveSceneIdRef,
  wasEmptyRef,
  pendingCursorRestoreRef,
  isVerticalModeNow,
  inputProjectionReadyRef,
  editorWritableRef,
  isApplyingExternalUpdate,
  isApplyingProgrammaticProjectionUpdate,
  splitLineage,
  schedule,
  setMentionPopupState,
  setMentionIndex,
}: EditorPaneTipTapOptions) {
  const { mutationGate, setDirtyRef: setIsDirtyRef } = documentSession;
  function markBodyDirty() {
    setIsDirtyRef.current(true);
    const key = loadedDocumentKeyRef.current;
    if (key) {
      useEditorSessionStore
        .getState()
        .setDocumentDirty(key, true, editorInstanceIdRef.current);
    }
  }
  const isCodexMode = contentType === "codex";
  const isSnippetMode = contentType === "snippet";
  const isChronicleEventMode = contentType === "chronicle_event";
  const isEntryMode = contentType !== "scene";
  const insertFromSnippet = useEditorStore((s) => s.insertFromSnippet);
  const insertFromPaste = useEditorStore((s) => s.insertFromPaste);

  // 切替前の保存が完了して読込み側が鍵を手放すまでは、元の editor を保つ。
  const extensionKind = editorExtensionKind(
    loadedDocumentKeyRef.current ??
      documentKeyForEditor(contentType, nodeId, {
        storage: isFileBacked ? "file" : "database",
      }),
  );
  // Built once: a fresh extensions array on every render makes TipTap's
  // useEditor onRender effect call editor.setOptions each render (schema/
  // plugin churn). setMentionPopupState/setMentionIndex are stable setters.
  const editorExtensions = useMemo(() => {
    const extensions =
      extensionKind === "file"
        ? getFileBackedEditorExtensions()
        : getEditorExtensions({
            scene: extensionKind === "database",
            getTreeNodeId: () => {
              const key = loadedDocumentKeyRef.current;
              return key?.kind === "tree" ? key.id : undefined;
            },
            setMentionPopup: (s) => {
              setMentionPopupState(s);
              setMentionIndex(0);
            },
          });
    extensions.push(
      createEditorProjectionGuardExtension(
        inputProjectionReadyRef,
        isApplyingProgrammaticProjectionUpdate,
        editorWritableRef,
      ),
    );
    return extensions;
  }, [
    editorWritableRef,
    inputProjectionReadyRef,
    isApplyingProgrammaticProjectionUpdate,
    extensionKind,
    loadedDocumentKeyRef,
    setMentionIndex,
    setMentionPopupState,
  ]);
  const sceneBeatIndexRef = useRef<SceneBeatIndexState | null>(null);
  const editor = useEditor(
    {
      extensions: editorExtensions,
      content: "",
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "data-editor-pane-body": "",
        },
        handlePaste(view, event, slice) {
          const html = event.clipboardData?.getData("text/html");
          const plainText = event.clipboardData?.getData("text/plain") ?? "";
          // 「書式設定なし」フラグは paste 種別に関わらず必ず消費する。
          // (Case 1/2 で early-return しても arm が次の paste に漏れないように)
          const wantPlain = consumePlainPaste();
          if (!inputProjectionReadyRef.current || !editorWritableRef.current) {
            return true;
          }

          if (html) {
            // Case 1: Grimodex 固有コピー（Codex/Snippet/Chat パネル）
            if (html.includes("data-grimodex-source")) {
              const segments = parseClipboardHtml(html);
              if (segments) {
                insertFromPaste(segments, editorRef.current ?? undefined);
                return true;
              }
            }

            // Case 2: エディタ内コピー — ProseMirror パース済み Slice を使用
            // data-pm-slice は ProseMirror がコピー時に付与するマーカー。
            // 第3引数 slice は全マーク・ノード（ruby, emphasisDots, underline,
            // authorship 等）を保持している。programmaticInsert meta を設定して
            // AiEditedPlugin による authorship マーク除去を防ぐ。
            if (html.includes("data-pm-slice") && slice.size > 0) {
              view.dispatch(
                view.state.tr
                  .setMeta("programmaticInsert", true)
                  .setMeta("paste", true)
                  .setMeta("uiEvent", "paste")
                  .replaceSelection(slice)
                  .scrollIntoView(),
              );
              return true;
            }
          }

          // Case 3: 外部テキスト貼り付け — Markdown を変換して挿入する
          // (通常 = レンダリング, Ctrl/Cmd+Shift+V = Markdown 記法を除去)。
          // いずれも source:"unknown" 帰属を付与する。
          if (plainText) {
            // この view を所有するペインのエディタ (editorRef) を対象にする。
            // global store ref は primary group しかセットされず、split / Codex
            // wide-mode の副ペインに貼ると挿入先・focus が誤って primary に飛ぶ。
            const ed = editorRef.current;
            if (ed) {
              pasteExternalText(
                ed,
                plainText,
                (text) => insertFromPaste([{ text, source: "unknown" }], ed),
                wantPlain,
              );
            } else {
              insertFromPaste([{ text: plainText, source: "unknown" }]);
            }
            return true;
          }
          return false;
        },
        handleKeyDown(view, event) {
          if (handleZenEscapeKeyDown(view, event)) return true;
          // Ctrl/Cmd+Shift+V を「書式設定なし」ペーストとして arm する。
          // native paste は止めず、handlePaste 側で Markdown 記法を除去する。
          // 他キーでは arm を解除する (paste が来なかった場合の stale 防止)。
          notePlainPasteKeyDown(event);
          return false;
        },
        handleDrop(view, event) {
          if (!inputProjectionReadyRef.current || !editorWritableRef.current) {
            event.preventDefault();
            return true;
          }
          const snippetData = event.dataTransfer?.getData(
            "application/x-grimodex-snippet",
          );
          if (!snippetData) return false;
          event.preventDefault();
          try {
            const {
              id,
              content,
              source,
              originalContent,
              sourceChatMessageId,
            } = JSON.parse(snippetData) as {
              id: string;
              content: string;
              source: AuthorshipSource;
              originalContent: string | null;
              sourceChatMessageId?: string | null;
            };
            const coords = view.posAtCoords({
              left: event.clientX,
              top: event.clientY,
            });
            insertFromSnippet(
              id,
              content,
              source,
              originalContent,
              coords?.pos,
              sourceChatMessageId ?? null,
              editorRef.current ?? undefined,
            );
            return true;
          } catch {
            return false;
          }
        },
      },
      onUpdate({ editor: e, transaction }) {
        const ai = useInlineAiStore.getState();
        if (
          !inputProjectionReadyRef.current ||
          (!editorWritableRef.current && !isApplyingExternalUpdate.current)
        ) {
          // A reused editor can still emit a programmatic transaction during a
          // same-node projection switch. The old binding remains the save
          // authority for a pre-switch flush, but it is not an input target for
          // the new Phase/scene projection.
          return;
        }
        // TipTap は setEditable 等の「doc 未変更」イベントでも 'update' を
        // emit する (transaction.steps が空)。これを保存に流すと、未ロードの
        // 空 doc に pending が arm され本文消失の引き金になる (実機で
        // useLicenseEditableSync の mount 同期がこれを踏んでいた)。
        // 実際に doc が変わった transaction だけを保存系に通す。
        const stagedProseCommitted =
          transaction.getMeta(STAGED_PROSE_COMMITTED) === true;
        if (
          !shouldHandleEditorUpdate({
            docChanged: transaction.docChanged,
            isApplyingExternalUpdate:
              isApplyingExternalUpdate.current && !stagedProseCommitted,
            isInlineAiRollback:
              transaction.getMeta("inlineAiRollback") === true,
            inlineAiStatus: ai.status,
            activeEditor: ai.activeEditor,
            editor: e,
          })
        ) {
          return;
        }
        // インライン AI の生成中・diff 表示中はオートセーブを止める。
        // Accept/Reject が呼ばれて idle に戻った時点で reset + dispatch によって
        // 再度 onUpdate が走り、その時に通常の schedule が実行される。
        // owner 判定 (activeEditor === e) なので、分割ビューで別ペインが生成中でも
        // このペインの通常編集は保存される (LinearSceneBlock.onUpdate と同契約)。
        if (mutationGate.captureSave(e) === null) {
          // 未ロード/ロード失敗中の editor は read-only かつ global insertion
          // target から外す。それでも programmatic transaction が到達した場合は
          // persistence 対象として受理せず、dirty/autosave を絶対に arm しない。
          debugLog.warn(
            "EditorPane",
            `doc changed while unloaded ${saveSceneIdRef.current?.slice(0, 8) ?? ""}`,
            {
              sensitivity: "content-derived",
              fields: {
                steps: summarizeTransactionSteps(transaction.steps),
              },
            },
          );
          return;
        }
        markStart("editor.onUpdate");
        if (!stagedProseCommitted) {
          markStart("editor.onUpdate.schedule");
          schedule();
          markEnd("editor.onUpdate.schedule");
          markStart("editor.onUpdate.setDirty");
          // 伏線の印の版の取込みは本文の変更に数えない。画面ごとに起きるので、
          // 数えると同じ本文の 2 画面が互いを含まなくなる。
          if (!transaction.getMeta("foreshadowVersionRefresh")) {
            splitLineage.edited();
          }
          markBodyDirty();
          markEnd("editor.onUpdate.setDirty");
        }
        const sid = saveSceneIdRef.current;

        // Auto-promote preview tab to pinned when user starts editing.
        if (sid) {
          markStart("editor.onUpdate.tabPin");
          if (groupIndex === 0) {
            useTabStore.getState().pinTab(sid);
          } else {
            useTabStore.getState().pinSecondaryTab(sid);
          }
          markEnd("editor.onUpdate.tabPin");
          // Auto-transition outline → draft on first keystroke in empty scene.
          // Only walk the doc text while wasEmptyRef is still true — once we've
          // seen any content, this branch is skipped permanently.
          if (!isEntryMode && wasEmptyRef.current) {
            const count = getDocText(e.state.doc).length;
            if (count > 0) {
              wasEmptyRef.current = false;
              const nodeStatus = useTreeStore
                .getState()
                .nodes.find((n) => n.id === sid)?.status as
                | SceneStatus
                | null
                | undefined;
              if (shouldAutoDraftTransition(count, true, nodeStatus ?? null)) {
                useTreeStore
                  .getState()
                  .setStatus(sid, "draft")
                  .catch(() => {});
              }
            }
          }
          // Broadcast to other panes showing the same content. Skip the
          // expensive `e.getJSON()` deep-clone when no Codex/Snippet mini-editor
          // or second EditorPane group is subscribed for this scene id — the
          // common case during normal scene editing.
          const documentKey = loadedDocumentKeyRef.current;
          if (
            !stagedProseCommitted &&
            documentKey &&
            hasOtherLiveContentSubscriber(documentKey)
          ) {
            markStart("editor.setLiveContent");
            useSceneContentStore
              .getState()
              .setLiveContent(
                documentKey,
                e.getJSON(),
                editorInstanceIdRef.current,
                createSenderVersionReader(
                  mutationGate,
                  splitLineage.current(),
                  documentKey.kind === "codex"
                    ? readLoadedPhaseBodySource(documentKey)
                    : undefined,
                ),
              );
            markEnd("editor.setLiveContent");
          }
        }

        // 文字数/Beat 統計と tree-store charCount 同期は EditorStatsFooter が
        // editor の update イベント経由で 200ms debounce 再計算する（本体の
        // state に置くとペイン全体が再レンダーされるため分離した）。
        markEnd("editor.onUpdate");
      },
      onTransaction({ editor: e, transaction }) {
        handleSceneEditorTransaction({
          transaction,
          isStagedForeshadowRefresh:
            transaction.getMeta("foreshadowVersionRefresh") === true &&
            hasStagedProsePreview(e),
          timelapseDescriptor: loadedTimelapseDescriptorRef.current,
          beatSceneId: saveSceneIdRef.current,
          isApplyingExternalUpdate: isApplyingExternalUpdate.current,
          beatIndexRef: sceneBeatIndexRef,
        });
      },
      onSelectionUpdate() {},
      onFocus() {
        // A read-only placeholder can still receive programmatic focus while a
        // scene is loading. Do not publish it as the active mutation target or
        // consume a deferred cursor restore until the canonical body exists.
        if (!inputProjectionReadyRef.current || !editorWritableRef.current) {
          return;
        }
        onFocus();
        // Trash bin の D&D 復元先として「最後にフォーカスしていたエディタ」を共有。
        // editor 参照も渡し、text-fragment 挿入時に直接 chain().insertContent を呼べるように。
        // Chronicle event detail は Trash Bin 復元ターゲット対象外（kind 不整合回避）。
        if (
          nodeId &&
          loadedDocumentKeyRef.current?.id === nodeId &&
          !isChronicleEventMode
        ) {
          const kind = isSnippetMode
            ? "snippet"
            : isCodexMode
              ? "codex"
              : "scene";
          useFocusedContentEditorStore
            .getState()
            .setCurrent({ kind, id: nodeId }, editorRef.current);
        }
        // Apply lazy cursor/scroll restore if one was deferred (Scenes-panel navigation).
        const pending = pendingCursorRestoreRef.current;
        if (pending) {
          pendingCursorRestoreRef.current = null;
          const ed = editorRef.current;
          if (ed) {
            const docSize = ed.state.doc.content.size;
            const from = Math.min(pending.from, Math.max(0, docSize - 1));
            const to = Math.min(pending.to, Math.max(0, docSize - 1));
            ed.commands.setTextSelection({ from, to });
          }
          // scrollOffset=null（縦横トグルで無効化済み）はスクロールを触らない
          // — 0 を書くと読み進めた位置から先頭へ飛ぶ。
          if (editorContainerRef.current && pending.scrollOffset != null) {
            setLogicalScrollOffset(
              editorContainerRef.current,
              pending.scrollOffset,
              isVerticalModeNow(),
            );
          }
        }
      },
    },
    [editorExtensions],
  );

  return editor;
}
