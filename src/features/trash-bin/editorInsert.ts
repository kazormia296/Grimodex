/**
 * Trash 復元: text-fragment / structure 系から ProseMirror エディタ本文への挿入
 * (設計書 §5-C / §16.1)。
 *
 * 文字屑 (text-fragment) は spans を順に挿入し authorship mark を再付与する。
 * 構造アイテム (scene/codex/snippet/etc) はテキスト化したうえで挿入する。
 * 断片は contentSource を、ほかの構造アイテムは human を付ける。
 */
import type { Editor, JSONContent } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import { snippetBodyText } from "./snippetBodyText";
import type {
  CodexEntryPayload,
  ForeshadowPayload,
  GridChapterPayload,
  MapStickyPayload,
  ScenePayload,
  SnippetPayload,
  TextFragmentPayload,
  TrashItemData,
  TrashSpan,
} from "./types";

interface InsertContent {
  type: "text" | "ruby";
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{
    type: string;
    attrs?: Record<string, unknown>;
  }>;
}

/**
 * 文字屑の spans を ProseMirror の content node 配列に変換。
 * authorship mark の各属性は AuthorshipMark.ts の default を踏襲。
 */
function spansToContent(
  spans: TrashSpan[],
  allowRuby: boolean,
): InsertContent[] {
  return spans
    .filter((s) => s.text.length > 0)
    .map((span) => {
      const marks = [
        {
          type: "authorship",
          attrs: {
            source: span.source,
            timestamp: span.timestamp ?? null,
            model: span.model ?? null,
            chatMessageId: span.chatMessageId ?? null,
            traceId: span.traceId ?? null,
          },
        },
      ];
      // 読みが残る親文字は、ふりがな付きのルビで入れ直す。読みの無い span は今どおり。
      if (span.ruby && allowRuby) {
        return {
          type: "ruby" as const,
          attrs: { base: span.text, annotation: span.ruby },
          marks,
        };
      }
      return { type: "text" as const, text: span.text, marks };
    });
}

function authoredContent(
  text: string,
  source: AuthorshipSource = "human",
): InsertContent {
  return {
    type: "text",
    text,
    marks: [
      {
        type: "authorship",
        attrs: {
          source,
          timestamp: null,
          model: null,
          chatMessageId: null,
          traceId: null,
        },
      },
    ],
  };
}

/** source を持たない項目と知らない値は human。 */
function structureItemSource(item: TrashItemData): AuthorshipSource {
  if (item.subKind !== "snippet") return "human";
  const { contentSource } = item.payload as SnippetPayload;
  return contentSource === "ai" || contentSource === "unknown"
    ? contentSource
    : "human";
}

/**
 * 構造アイテム → 挿入用テキスト。各 subKind の payload からプレーンテキストを抽出。
 */
function structureItemToText(item: TrashItemData): string {
  switch (item.subKind) {
    case "scene": {
      const p = item.payload as ScenePayload;
      const body = extractPlainText(p.body ?? "");
      return p.title ? `${p.title}\n\n${body}` : body;
    }
    case "codex-entry": {
      const p = item.payload as CodexEntryPayload;
      const body = extractPlainText(p.body ?? "");
      return p.name ? `${p.name}\n\n${body}` : body;
    }
    case "snippet": {
      const p = item.payload as SnippetPayload;
      return snippetBodyText(p.body);
    }
    case "map-sticky": {
      const p = item.payload as MapStickyPayload;
      return extractPlainText(p.body ?? "");
    }
    case "foreshadow": {
      const p = item.payload as ForeshadowPayload;
      return p.intent ? `${p.title} — ${p.intent}` : p.title;
    }
    case "grid-chapter": {
      const p = item.payload as GridChapterPayload;
      return p.title;
    }
    default:
      return item.previewText;
  }
}

/**
 * Trash item をエディタにテキスト挿入する。
 * - text-fragment: spans を authorship mark つきで挿入
 * - 構造アイテム: テキスト化して 1 つの paragraph に挿入。
 *   平文・HTML の複数行の断片は、行ごとの paragraph
 *
 * 戻り値: 挿入できた文字数。0 = 何も挿入されなかった (空 payload など)。
 *
 * `programmaticInsert` メタを立てるので AiEditedPlugin 等の自動再分類は走らない。
 */
export function insertTrashItemIntoEditor(
  editor: Editor,
  item: TrashItemData,
): number {
  const insert = (content: JSONContent[], length: number) => {
    // TipTap の run() は ProseMirror に拒否された transaction でも true を返し、
    // 拒否された transaction は通知されない。送ったものが適用されたかを通知で
    // 確かめる（同じ内容への置き換えは本文が変わらないので、本文では比べない）。
    let sent: Transaction | null = null;
    let applied = false;
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction === sent) applied = true;
    };
    editor.on("transaction", onTransaction);
    const ran = editor
      .chain()
      .focus()
      .command(({ tr }) => {
        sent = tr;
        tr.setMeta("programmaticInsert", true);
        tr.setMeta("trashBin.skip", true); // 再キャプチャ防止
        return true;
      })
      .insertContent(content)
      .run();
    editor.off("transaction", onTransaction);
    if (!ran || !applied) return 0;
    return length;
  };
  const lengthOf = (texts: string[]) =>
    texts.reduce((n, text) => n + [...text].length, 0);
  // ルビは親文字の文字数で数える（読みは本文の文字数に入れない）。
  const contentText = (c: InsertContent) =>
    c.type === "ruby" ? String(c.attrs?.base ?? "") : (c.text ?? "");
  const insertInline = (content: InsertContent[]) =>
    insert(content, lengthOf(content.map(contentText)));
  if (item.kind === "text-fragment") {
    const payload = item.payload as TextFragmentPayload;
    // コードブロックの中にはルビを入れられない。入れると本文が段落に割れるので、親文字だけで入れる。
    const inCode = editor.state.selection.$from.parent.type.spec.code === true;
    const content = spansToContent(payload.spans ?? [], !inCode);
    if (content.length === 0) {
      // spans が空 (純テキスト保持のみ) → previewText を fallback で挿入
      const text = payload.text ?? item.previewText;
      if (!text) return 0;
      content.push(authoredContent(text));
    }
    return insertInline(content);
  }

  // 構造アイテム → テキスト化
  const text = structureItemToText(item);
  if (!text) return 0;
  const source = structureItemSource(item);
  if (item.subKind === "snippet" && text.includes("\n")) {
    const lines = text.split("\n");
    return insert(
      lines.map((line) => ({
        type: "paragraph",
        content: line ? [authoredContent(line, source)] : [],
      })),
      lengthOf(lines),
    );
  }
  return insertInline([authoredContent(text, source)]);
}
