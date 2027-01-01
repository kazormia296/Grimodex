/** 注釈位置・入力ハッシュ・検索候補の照合には従来の text ノードだけを使う。 */
export function prosemirrorToText(content: string): string {
  return toPlainText(content, false);
}

/** 読み取り対象が確定した場面の本文にはルビの親文字も含める。 */
export function prosemirrorToSceneText(content: string): string {
  return toPlainText(content, true);
}

function toPlainText(content: string, includeRubyBase: boolean): string {
  try {
    return extractText(JSON.parse(content), includeRubyBase);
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
  attrs?: { base?: unknown };
  content?: ProseMirrorNode[];
}

function extractText(node: ProseMirrorNode, includeRubyBase: boolean): string {
  if (includeRubyBase && node.type === "ruby") {
    return typeof node.attrs?.base === "string" ? node.attrs.base : "";
  }
  if (node.text) return node.text;
  if (!node.content) return "";
  const parts = node.content.map((child) =>
    extractText(child, includeRubyBase),
  );
  if (node.type === "paragraph" || node.type === "heading") {
    return parts.join("") + "\n";
  }
  return parts.join("");
}
