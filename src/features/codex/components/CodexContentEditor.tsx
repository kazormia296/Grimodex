import { useEffect, useMemo, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { getSchema, type JSONContent } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { AuthorshipCodeBlock } from "@/features/attribution/AuthorshipCodeBlock";
import { useAttribution } from "@/features/attribution/useAttribution";
import { useCodexHighlight } from "@/features/editor/useCodexHighlight";
import {
  useSceneContentStore,
  subscribeLiveContentRafCoalesced,
} from "@/features/editor/sceneContentStore";
import { CodexPopover } from "@/features/editor/CodexPopover";
import {
  isCenterBodyClaimed,
  subscribeCenterBodyClaims,
  type CenterBodyKind,
} from "@/features/editor/centerBodyClaims";
import { useTrashBinCapture } from "@/features/editor/useTrashBinCapture";
import {
  getFocusedEditor,
  useFocusedContentEditorStore,
} from "@/store/focusedContentEditorStore";
import { useLicenseEditableSync } from "@/features/license/useLicenseEditableSync";
import { useSettingsStore } from "@/features/settings/settingsStore";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { resetPeerUndo } from "@/features/editor/document/applyPeerDocument";
import {
  checkDetailDocument,
  getDetailEditorExtensions,
  readDetailContent,
  type DetailContent,
} from "@/features/editor/detailEditorExtensions";
import { readStoredBody } from "@/features/editor/document/readStoredBody";
import { useDetailContentGuard } from "@/features/editor/useDetailContentGuard";
import { createEditorProjectionGuardExtension } from "@/features/editor/editorProjectionGuard";
import { DetailUnreadableNotice } from "@/features/editor/DetailUnreadableNotice";
import {
  createLoadedMiniEditorTimelapseAuthority,
  recordMiniEditorTransaction,
  type LoadedMiniEditorTimelapseAuthority,
} from "@/features/editor/miniEditorTimelapse";
import type { TimelapseDocumentRef } from "@/features/timelapse/documentCoverage";

// Sentinel group index — distinguishes mini-editor updates from pane 0 / pane 1
const CODEX_MINI_GROUP = 99;

interface CodexContentEditorProps {
  content: string;
  onContentChange: (
    content: string,
    timelapseDocument?: TimelapseDocumentRef,
  ) => void;
  entryId?: string;
  /** Project that owns the body actually loaded into this editor instance. */
  projectId?: string;
  /**
   * Canonical live-sync target. `undefined` keeps the legacy entryId-derived
   * target, while `null` explicitly disables live sync (Phase preview).
   */
  liveDocumentKey?: DocumentKey | null;
  /** どのエンティティの本文か。Codex 説明欄以外（Chronicle 出来事の詳細など）でも
   *  Codex ハイライト付きミニエディタとして再利用する。Trash Bin 捕捉と
   *  focusedContentEditorStore 登録は "codex" のときだけ行う（id↔kind 不整合回避）。 */
  entryKind?: "codex" | "chronicle_event";
  /** Called when the EditorPane pushes a change here so the parent can keep its contentRef in sync */
  onExternalSync?: (content: string) => void;
  /** フェーズプレビュー用: 非nullの場合このコンテンツをエディタに適用（読み取り専用） */
  externalContent?: string | null;
  /** カスタムデティール等の短文向け: 1行分の最小高さから内容に応じて成長 */
  compact?: boolean;
  /** 別窓が同一 entry を編集中 → read-only（advisory lock）。 */
  readOnly?: boolean;
  /** 継承の選択待ち。選択したら新しい履歴で作り直す。 */
  copyLocked?: boolean;
  /** 中央がこの本文を持つ間は、保存・写し・ゴミ箱の挿入先の登録をしない。 */
  writeBlocked?: boolean;
  /**
   * 本文の欄だけが渡す。タブの中央がこの項目を持つと登録した時点で、
   * 再描画を待たずに入力と保存を止める。
   */
  centerClaimEntryId?: string;
  /** `centerClaimEntryId` の項目の種類。 */
  centerClaimKind?: CenterBodyKind;
  /**
   * 中央の記法に対応しない素の欄（カスタム詳細の欄と調査メモ）。中央の本文が入る経路が
   * 無いので、拡張と本文の読み方を StarterKit と帰属だけのままにする。
   */
  basic?: boolean;
}

let basicSchema: Schema | null = null;

/**
 * 素の欄の読み方。本文の doc の JSON はこれまでどおり。ほかは中央と同じ読み方にし、
 * 素の欄で持てない記法がある時は読めない扱いにする（落として保存しない）。
 */
function readBasicContent(raw: string): DetailContent {
  if (!raw || raw === "{}") return { readable: true, content: "" };
  try {
    const parsed: unknown = JSON.parse(raw);
    // 「2026」「[1]」や doc でない object は、JSON として読めても平文。
    if ((parsed as { type?: unknown } | null)?.type === "doc") {
      return { readable: true, content: parsed as object };
    }
  } catch {
    // JSON でない本文は平文か HTML。
  }
  const content = readStoredBody(raw) as JSONContent;
  try {
    basicSchema ??= getSchema(basicExtensions());
    basicSchema.nodeFromJSON(content).check();
    return { readable: true, content };
  } catch {
    return { readable: false };
  }
}

const basicExtensions = () => [
  StarterKit.configure({ codeBlock: false }),
  AuthorshipCodeBlock,
  AuthorshipMark,
];

export function CodexContentEditor({
  content,
  onContentChange,
  entryId,
  projectId,
  liveDocumentKey,
  entryKind = "codex",
  onExternalSync,
  externalContent,
  compact = false,
  readOnly = false,
  copyLocked = false,
  basic = false,
  writeBlocked = false,
  centerClaimEntryId,
  centerClaimKind = "codex",
}: CodexContentEditorProps) {
  const readContent = basic ? readBasicContent : readDetailContent;
  const isCodexEntry = entryKind === "codex";
  const defaultDocumentKey = useMemo<DocumentKey | null>(() => {
    if (!entryId) return null;
    return entryKind === "codex"
      ? { kind: "codex", id: entryId, phaseId: null }
      : { kind: "chronicle-event", id: entryId };
  }, [entryId, entryKind]);
  const documentKey =
    liveDocumentKey === undefined ? defaultDocumentKey : liveDocumentKey;
  const isApplyingExternalUpdate = useRef(false);
  const loadedTimelapseAuthorityRef =
    useRef<LoadedMiniEditorTimelapseAuthority | null>(null);
  const [loadedTimelapseInstanceKey, setLoadedTimelapseInstanceKey] = useState<
    string | null
  >(null);
  const onExternalSyncRef = useRef(onExternalSync);
  onExternalSyncRef.current = onExternalSync;
  const contentRef = useRef(content);
  contentRef.current = content;
  const writeBlockedRef = useRef(writeBlocked);
  writeBlockedRef.current = writeBlocked;
  const claimEntryIdRef = useRef(centerClaimEntryId);
  claimEntryIdRef.current = centerClaimEntryId;
  const claimKindRef = useRef(centerClaimKind);
  claimKindRef.current = centerClaimKind;
  /** 描画の値と、再描画の前の登録の両方を見る。 */
  const isWriteBlockedNow = () =>
    writeBlockedRef.current ||
    (claimEntryIdRef.current !== undefined &&
      isCenterBodyClaimed(claimKindRef.current, claimEntryIdRef.current));

  const spellCheck = useSettingsStore((s) =>
    s.getBoolean("editor.spellCheck", false),
  );

  const timelapseAuthority = useMemo(() => {
    if (
      !projectId ||
      !isCodexEntry ||
      !entryId ||
      documentKey?.kind !== "codex" ||
      documentKey.id !== entryId ||
      documentKey.phaseId !== null ||
      externalContent != null
    ) {
      return null;
    }
    return createLoadedMiniEditorTimelapseAuthority(projectId, documentKey);
  }, [documentKey, entryId, externalContent, isCodexEntry, projectId]);
  const timelapseInstanceKey = timelapseAuthority
    ? `${timelapseAuthority.projectId}\u0000${timelapseAuthority.documentKey.id}`
    : "disabled";
  const timelapseInstanceKeyRef = useRef(timelapseInstanceKey);
  if (timelapseInstanceKeyRef.current !== timelapseInstanceKey) {
    // The render-time target may advance before TipTap has replaced its
    // document. Revoke old authority synchronously; onCreate publishes the
    // new immutable descriptor only after the new editor owns its content.
    timelapseInstanceKeyRef.current = timelapseInstanceKey;
    loadedTimelapseAuthorityRef.current = null;
  }

  const {
    initialContent,
    unreadable,
    unreadableRef,
    apply: applyDetailContent,
  } = useDetailContentGuard(timelapseInstanceKey, () =>
    readContent(contentRef.current),
  );

  const editor = useEditor(
    {
      ...(copyLocked ? { editable: false } : {}),
      extensions: copyLocked
        ? [
            ...getDetailEditorExtensions(),
            createEditorProjectionGuardExtension(
              { current: false },
              isApplyingExternalUpdate,
            ),
          ]
        : basic
          ? basicExtensions()
          : getDetailEditorExtensions(),
      content: initialContent,
      onCreate: () => {
        loadedTimelapseAuthorityRef.current = timelapseAuthority;
        setLoadedTimelapseInstanceKey(timelapseInstanceKey);
      },
      onDestroy: () => {
        loadedTimelapseAuthorityRef.current = null;
        setLoadedTimelapseInstanceKey(null);
      },
      onUpdate: ({ editor: e }) => {
        if (
          isApplyingExternalUpdate.current ||
          unreadableRef.current ||
          isWriteBlockedNow()
        ) {
          return;
        }
        try {
          const json = e.getJSON();
          const serialized = JSON.stringify(json);
          onContentChange(
            serialized,
            loadedTimelapseAuthorityRef.current?.document,
          );
          // Publish to sceneContentStore so the EditorPane tab stays in sync
          if (documentKey) {
            useSceneContentStore
              .getState()
              .setLiveContent(documentKey, json, CODEX_MINI_GROUP);
          }
        } catch {
          // ignore serialization errors
        }
      },
      onTransaction: ({ transaction }) => {
        recordMiniEditorTransaction({
          transaction,
          authority: loadedTimelapseAuthorityRef.current,
          isApplyingExternalUpdate:
            isApplyingExternalUpdate.current ||
            unreadableRef.current ||
            isWriteBlockedNow(),
        });
      },
    },
    [timelapseInstanceKey],
  );

  useAttribution(editor);
  const loadedFenceDocumentKey =
    loadedTimelapseInstanceKey === timelapseInstanceKey ? documentKey : null;
  const loadedFenceProjectId =
    loadedTimelapseInstanceKey === timelapseInstanceKey
      ? (timelapseAuthority?.projectId ?? null)
      : null;
  useLicenseEditableSync(
    editor,
    readOnly || unreadable || copyLocked,
    loadedFenceDocumentKey,
    loadedFenceProjectId,
  );
  // 上の hook の反映は再描画の後。中央の登録は通知の中で入力を止める。戻すのは
  // 描画の側（呼び手の readOnly が外れて hook が同期する）で、ここでは戻さない。
  useEffect(() => {
    if (!editor || centerClaimEntryId === undefined) return;
    return subscribeCenterBodyClaims(() => {
      if (
        !editor.isDestroyed &&
        isCenterBodyClaimed(centerClaimKind, centerClaimEntryId)
      ) {
        editor.setEditable(false, false);
      }
    });
  }, [editor, centerClaimEntryId, centerClaimKind]);
  useCodexHighlight(editor, {
    excludeEntryIds: entryId ? [entryId] : [],
    skipMatchedIds: true,
  });

  // ゴミ箱キャプチャ (副次経路)。externalContent プレビュー中は paused で停止。
  // Codex 説明欄のみ（chronicle 詳細など他用途は id↔kind 不整合になるため除外）。
  useTrashBinCapture(
    editor,
    isCodexEntry && entryId ? { kind: "codex", id: entryId } : null,
    externalContent != null,
  );

  // Trash Bin の挿入ターゲットとして「フォーカス中のミニエディタ」を共有。
  // EditorPane の codex タブが開いているとき主経路はそちらが優先される。
  // Codex 説明欄のみ登録（chronicle 詳細は復元ターゲット対象外）。
  useEffect(() => {
    if (!editor || !entryId || !isCodexEntry) return;
    // テスト等で mock された Editor は on/off を持たないことがあるためガード。
    if (typeof editor.on !== "function") return;
    if (writeBlocked) {
      // 隠した欄を、ゴミ箱の挿入先に残さない。
      if (getFocusedEditor() === editor) {
        useFocusedContentEditorStore.getState().setCurrent(null, null);
      }
      return;
    }
    const handleFocus = () => {
      useFocusedContentEditorStore
        .getState()
        .setCurrent({ kind: "codex", id: entryId }, editor);
    };
    editor.on("focus", handleFocus);
    return () => {
      if (typeof editor.off === "function") editor.off("focus", handleFocus);
    };
  }, [editor, entryId, isCodexEntry, writeBlocked]);

  // externalContent（フェーズプレビュー）変化時にエディタ内容を更新
  useEffect(() => {
    if (!editor) return;
    // externalContent が null → base content に戻す
    const target =
      externalContent != null ? externalContent : contentRef.current;
    isApplyingExternalUpdate.current = true;
    try {
      applyDetailContent(editor, readContent(target));
    } finally {
      isApplyingExternalUpdate.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalContent]);

  // Subscribe to EditorPane updates and apply them to this mini-editor.
  // rAF-coalesced: a typing burst in the source EditorPane collapses to one
  // full-doc setContent per frame (and one JSON.stringify for onExternalSync).
  useEffect(() => {
    if (!documentKey || !editor) return;
    return subscribeLiveContentRafCoalesced(
      documentKey,
      CODEX_MINI_GROUP,
      (next) => {
        isApplyingExternalUpdate.current = true;
        try {
          applyDetailContent(editor, checkDetailDocument(next));
          // 相手の本文を受けた後の Mod-z で、相手の文を戻して保存しない（中央の分割と同じ）。
          resetPeerUndo(editor);
          // 読めない写しでも、親の本文は受けた値に進める（古い本文で上書きしない）。
          const serialized = JSON.stringify(next);
          onExternalSyncRef.current?.(serialized);
        } finally {
          isApplyingExternalUpdate.current = false;
        }
      },
    );
  }, [documentKey, editor, applyDetailContent]);

  return (
    <>
      <div
        data-testid="codex-content-editor"
        data-compact={compact || undefined}
        // contenteditable は spellcheck 属性を祖先から継承する
        spellCheck={spellCheck}
        className={
          compact
            ? "min-h-[34px] rounded-md border border-input bg-background px-2 py-1.5 text-sm [&_.ProseMirror]:min-h-[1.25rem] [&_.ProseMirror]:outline-none"
            : "min-h-[80px] rounded-md border border-input bg-background px-2 py-1.5 text-sm [&_.ProseMirror]:min-h-[60px] [&_.ProseMirror]:outline-none"
        }
      >
        {unreadable && <DetailUnreadableNotice />}
        <EditorContent editor={editor} hidden={unreadable} />
      </div>
      <CodexPopover editor={editor} />
    </>
  );
}
