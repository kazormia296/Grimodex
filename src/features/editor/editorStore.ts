import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import { create } from "zustand";
import type { Editor } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";
import { segmentsToSlice } from "@/features/editor/segmentSlice";
import { snippetInsertSegments } from "@/features/editor/snippetInsertText";
import type { AttributedSegment } from "@/lib/clipboardAttribution";
import { incrementSnippetUsageCount } from "@/features/snippets/api";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as chatApi from "@/features/chat/chatApi";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { resolveInsertEditor } from "./insertTarget";

export interface InsertRange {
  from: number;
  to: number;
  chatMessageId: string;
}

interface EditorState {
  editor: Editor | null;
  /** 分割の右の区画の、書けるエディタ。 */
  rightEditor: Editor | null;
  lastInsertRange: InsertRange | null;
  ghostPreview: { text: string; pos: number } | null;

  setEditor: (editor: Editor | null) => void;
  setRightEditor: (editor: Editor | null) => void;
  showGhostPreview: (text: string) => void;
  clearGhostPreview: () => void;
  insertFromChat: (
    text: string,
    chatMessageId: string,
    model?: string,
  ) => boolean;
  insertFromSnippet: (
    snippetId: string,
    content: string,
    source: AuthorshipSource,
    originalContent: string | null,
    dropPos?: number,
    sourceChatMessageId?: string | null,
    origin?: Editor,
  ) => boolean;
  insertFromPaste: (segments: AttributedSegment[], origin?: Editor) => boolean;
  clearInsertRange: () => void;
}

export const useEditorStore = create<EditorState>()((set, get) => {
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    editor: null,
    rightEditor: null,
    lastInsertRange: null,
    ghostPreview: null,

    setEditor: (editor: Editor | null) =>
      // Idempotent: skip notify when the same instance is re-registered.
      set((s) => (s.editor === editor ? s : { editor })),

    setRightEditor: (rightEditor: Editor | null) => set({ rightEditor }),

    showGhostPreview: (text: string) => {
      const editor = resolveInsertEditor(get(), undefined, false);
      if (!editor) return;
      const pos = editor.state.selection.from;
      set({ ghostPreview: { text, pos } });
    },

    clearGhostPreview: () => {
      set({ ghostPreview: null });
    },

    insertFromChat: (text: string, chatMessageId: string, model?: string) => {
      try {
        if (!canScheduleQuiescenceMutation()) return false;
        chatApi.assertMessageMutationAllowed(chatMessageId);
      } catch {
        return false;
      }
      const editor = resolveInsertEditor(get());
      if (!editor) return false;

      const { from } = editor.state.selection;
      const docEnd = editor.state.doc.content.size - 1;
      const insertPos = from > 0 ? from : Math.max(docEnd, 0);

      const authAttrs = {
        source: "ai",
        chatMessageId,
        timestamp: new Date().toISOString(),
        model: model ?? null,
        originalLength: text.length,
      };

      // GFMテーブル構文を検出（ヘッダー行と区切り行が必要）
      const hasTable = /^\|.+\|$/m.test(text) && /^\|[\s\-:|]+\|$/m.test(text);

      let insertEnd: number;

      if (hasTable) {
        // テーブル: Markdown文字列をinsertContentAtに渡す
        // tiptap-markdownがMarkdown→HTMLに変換し、テーブルノードとして挿入される
        const docSizeBefore = editor.state.doc.content.size;

        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            tr.setMeta("programmaticInsert", true);
            return true;
          })
          .insertContentAt(insertPos, text)
          .run();

        // 実際の挿入サイズをdocサイズ差分から計算してauthorshipを付与
        const docSizeAfter = editor.state.doc.content.size;
        const insertedSize = docSizeAfter - docSizeBefore;
        insertEnd = Math.min(insertPos + insertedSize, docSizeAfter - 1);

        if (insertedSize > 0) {
          editor
            .chain()
            .command(({ tr }) => {
              const markType = editor.schema.marks["authorship"];
              if (markType) {
                const mark = markType.create(authAttrs);
                tr.addMark(insertPos, insertEnd, mark);
              }
              return true;
            })
            .run();
        }
      } else {
        // プレーンテキスト: 既存パス（authorshipマーク付きテキストノード）
        const content = [
          {
            type: "text",
            text,
            marks: [{ type: "authorship", attrs: authAttrs }],
          },
        ];

        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            tr.setMeta("programmaticInsert", true);
            return true;
          })
          .insertContentAt(insertPos, content)
          .run();

        insertEnd = insertPos + text.length;
      }

      set({
        lastInsertRange: { from: insertPos, to: insertEnd, chatMessageId },
      });

      // Tier 2 anchor: mark chat message as inserted into editor.
      // sqlite-proxy has no transactions — insert first, then metadata; on
      // metadata failure the editor content remains (user-visible) but anchor
      // signal may be missing until retry.
      void chatApi
        .updateMessageMetadata(chatMessageId, { insertedToEditor: true })
        .catch((err: unknown) => {
          // Not silent (CW 8, a typed refusal or a temporary D2a refusal;
          // DR-DA2B-R2): the inserted text stays, the record is missing.
          console.error("insertFromChat: metadata update failed", err);
          toast.error(i18next.t("common.error"));
        });

      if (highlightTimer) clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        set({ lastInsertRange: null });
        highlightTimer = null;
      }, 3000);

      return true;
    },

    insertFromSnippet: (
      snippetId: string,
      content: string,
      source: AuthorshipSource,
      originalContent: string | null,
      dropPos?: number,
      sourceChatMessageId?: string | null,
      origin?: Editor,
    ) => {
      const editor = resolveInsertEditor(get(), origin);
      if (!editor) return false;

      // 保存形式（JSON・平文・HTML）は文字の行にしてから入れる。タグや JSON の記号を文字で
      // 入れない。AI の差分も、原本と現在を同じ読みの文字にして比べる。
      const segments = snippetInsertSegments(content, source, originalContent);
      if (segments === "unreadable") {
        toast.error(i18next.t("snippets.insertUnreadable"));
        return false;
      }
      if (segments === "empty") {
        toast.info(i18next.t("snippets.insertEmpty"));
        return false;
      }

      const docEnd = editor.state.doc.content.size - 1;
      const insertPos =
        dropPos != null
          ? Math.min(dropPos, Math.max(docEnd, 0))
          : (() => {
              const { from } = editor.state.selection;
              return from > 0 ? from : Math.max(docEnd, 0);
            })();

      const now = new Date().toISOString();
      const slice = segmentsToSlice(editor.schema, segments, (seg) => ({
        source: seg.source,
        timestamp: now,
        // 入れた文字数（段落の区切りを除く）
        originalLength: seg.text.replace(/\n/g, "").length,
        chatMessageId:
          seg.source === "ai" ? (sourceChatMessageId ?? null) : null,
      }));
      if (!slice) return false;

      // 貼り付けと同じ open slice で入れる（選択範囲は置換しない）。
      const inserted: { to: number | null } = { to: null };
      const docBefore = editor.state.doc;
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          tr.setMeta("programmaticInsert", true);
          tr.replace(insertPos, insertPos, slice);
          // 入れる場所が無いと step が増えず、何も起きない。
          if (tr.docChanged) {
            inserted.to = tr.mapping.map(insertPos, 1);
            tr.setSelection(Selection.near(tr.doc.resolve(inserted.to), -1));
          }
          return true;
        })
        .run();
      if (inserted.to === null) return false;
      // transaction が filterTransaction に拒まれた（書込権限が無い・Inline AI の途中など）と、
      // 本文は変わらないまま dispatch が終わる。成功として数えない。
      if (editor.state.doc === docBefore) return false;

      set({
        lastInsertRange: {
          from: insertPos,
          to: inserted.to,
          chatMessageId: `snippet-${snippetId}`,
        },
      });

      incrementSnippetUsageCount(getCurrentProjectId(), snippetId).catch(
        () => {},
      );

      if (highlightTimer) clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        set({ lastInsertRange: null });
        highlightTimer = null;
      }, 3000);

      return true;
    },

    insertFromPaste: (segments: AttributedSegment[], origin?: Editor) => {
      const editor = resolveInsertEditor(get(), origin);
      if (!editor) return false;

      const { from, to } = editor.state.selection;

      const now = new Date().toISOString();

      // "\n" in a segment marks a paragraph boundary (from block-element
      // separators inserted by extractMixedSegments, or newlines in plain text).
      // segmentsToSlice builds a Slice directly (see its comment for why not
      // TipTap's insertContentAt).
      editor
        .chain()
        .focus()
        .command(({ tr }) => {
          tr.setMeta("programmaticInsert", true)
            .setMeta("paste", true)
            .setMeta("uiEvent", "paste");
          return true;
        })
        .command(({ tr, editor: ed }) => {
          const slice = segmentsToSlice(ed.schema, segments, (seg, part) => ({
            source: seg.source,
            timestamp: now,
            originalLength: part.length,
            // Chat メッセージコピー由来のときだけ非 null (data-model /
            // data-message-id 経由)。他 producer では undefined → mark default。
            model: seg.model ?? null,
            chatMessageId: seg.chatMessageId ?? null,
          }));
          if (slice) {
            tr.replace(from, to, slice);
          } else if (from !== to) {
            tr.delete(from, to);
          }
          return true;
        })
        .run();

      return true;
    },

    clearInsertRange: () => {
      if (highlightTimer) {
        clearTimeout(highlightTimer);
        highlightTimer = null;
      }
      set({ lastInsertRange: null });
    },
  };
});
