import {
  escapeHtmlText,
  hasMentionSpan,
  mentionIdsInHtml,
  replaceMentionSpansInHtml,
} from "./codexMentionSpans.js";
import { isStoredBodyHtml } from "./storedBodyHtml.js";
import { htmlText } from "./storedHtmlText.js";

/** doc の注釈位置・入力ハッシュ・検索候補の照合には従来の text ノードだけを使う。 */
export function prosemirrorToText(content: string): string {
  return toPlainText(content, false);
}

/** 読み取り対象が確定した場面の本文にはルビの親文字も含める。 */
export function prosemirrorToSceneText(
  content: string,
  names?: ReadonlyMap<string, string>,
  onMention?: (id: string, offset: number) => void,
): string {
  return toPlainText(content, true, names, onMention);
}

/** 糸のノートは項目の言及以外、従来の text ノードだけを読む。 */
export function prosemirrorToThreadNoteText(
  content: string,
  names: ReadonlyMap<string, string>,
): string {
  return toPlainText(content, false, names);
}

function mayContainMention(content: string): boolean {
  return (
    typeof content === "string" &&
    content.trimStart().startsWith("{") &&
    (content.includes('"mention"') || content.includes("\\u"))
  );
}

function isHtmlBody(body: string): boolean {
  return (
    typeof body === "string" &&
    !body.trimStart().startsWith("{") &&
    (isStoredBodyHtml(body) || hasMentionSpan(body))
  );
}

function toPlainText(
  content: string,
  includeRubyBase: boolean,
  names?: ReadonlyMap<string, string>,
  onMention?: (id: string, offset: number) => void,
): string {
  try {
    return extractText(JSON.parse(content), includeRubyBase, names, onMention);
  } catch {
    // 壊れた doc の保存ラベルや ID を平文として AI に渡さない。
    if (names && mayContainMention(content)) return "";
    if (!isHtmlBody(content)) return content;

    // 手入力の同名の文字列と区別するため、置換した @ の位置を平文化まで引き継ぐ。
    const mentions = onMention && new Map<number, string>();
    const html = replaceMentionSpansInHtml(
      content,
      (id, at) => {
        const name = id && names?.get(id);
        if (!id || !name) return "";
        mentions?.set(at, id);
        return `@${escapeHtmlText(name).replaceAll("'", "&#39;")}`;
      },
      { dropSceneMentions: true, escapeTextLt: "before-letter" },
    );
    return htmlText(
      html,
      mentions &&
        ((at, offset) => {
          const id = mentions.get(at);
          if (id) onMention?.(id, offset);
        }),
    );
  }
}

/**
 * 関連場面の検索の文に使う本文。Native は保存した本文から同じ文を作り直して照合する
 * （`saved_related_scene_query`）ので、JSON でない本文は変換しない。
 */
export function prosemirrorToSavedQueryText(content: string): string {
  try {
    return extractText(JSON.parse(content), false);
  } catch {
    return content;
  }
}

/**
 * DB に保存された本文を TipTap `content` / `setContent` 向けに変換する。
 * シーン・スニペット・Codex は ProseMirror JSON 文字列。`{` で始まらない場合は HTML 等のレガシー文字列としてそのまま渡す。
 */
export function tiptapContentFromDb(
  raw: string | null | undefined,
): string | Record<string, unknown> {
  if (raw == null || raw === "" || raw === "{}") return "";
  const t = raw.trim();
  if (!t.startsWith("{")) return raw;
  try {
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    return raw;
  }
}

interface ProseMirrorNode {
  type?: string;
  text?: string;
  attrs?: { base?: unknown; id?: unknown; kind?: unknown };
  content?: ProseMirrorNode[];
}

function codexId({ attrs }: ProseMirrorNode): string | undefined {
  if ((attrs?.kind ?? "codex") !== "codex") return;
  if (typeof attrs?.id === "string" && attrs.id) return attrs.id;
}

/** doc の content と旧形式の HTML から項目の言及を集め、本文全体で重複を除く。 */
export function mentionIdsInDocs(bodies: Iterable<string>): string[] {
  const ids = new Set<string>();
  function visit(node: ProseMirrorNode) {
    if (node?.type === "mention") {
      const id = codexId(node);
      if (id) ids.add(id);
    } else if (Array.isArray(node?.content)) {
      node.content.forEach(visit);
    }
  }
  for (const body of bodies) {
    const html = isHtmlBody(body);
    if (!html && !mayContainMention(body)) continue;
    try {
      visit(JSON.parse(body));
    } catch {
      if (html) for (const id of mentionIdsInHtml(body)) ids.add(id);
    }
  }
  return [...ids];
}

function extractText(
  node: ProseMirrorNode,
  includeRubyBase: boolean,
  names?: ReadonlyMap<string, string>,
  onMention?: (id: string, offset: number) => void,
  offset = 0,
): string {
  if (names && node?.type === "mention") {
    const id = codexId(node);
    const name = id && names.get(id);
    if (!id || !name) return "";
    onMention?.(id, offset);
    return `@${name}`;
  }
  if (includeRubyBase && node.type === "ruby") {
    return typeof node.attrs?.base === "string" ? node.attrs.base : "";
  }
  if (node.text) return node.text;
  if (!node.content) return "";
  const parts = node.content.map((child) => {
    const part = extractText(child, includeRubyBase, names, onMention, offset);
    // 壊れた doc の text は文字列とは限らない。結合後と同じ長さで数える。
    offset += String(part).length;
    return part;
  });
  if (node.type === "paragraph" || node.type === "heading") {
    return parts.join("") + "\n";
  }
  return parts.join("");
}
