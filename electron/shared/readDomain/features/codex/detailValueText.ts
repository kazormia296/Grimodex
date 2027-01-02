/** 詳細（独自項目）の保存値の読み方。画面・AI の文脈・AI の道具で共有する。 */

interface DetailNode {
  type?: unknown;
  text?: unknown;
  attrs?: { base?: unknown };
  content?: unknown;
}

function parseObject(value: string): object | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** ProseMirror の文書の保存値か。平文と、空を表す `{}` は文書でない。 */
export function isDetailDocument(value: string | null): value is string {
  return (
    value !== null && (parseObject(value) as DetailNode | null)?.type === "doc"
  );
}

function collectText(node: DetailNode | null, includeRuby: boolean): string {
  if (node?.type === "ruby") {
    const base = node.attrs?.base;
    return includeRuby && typeof base === "string" ? base : "";
  }
  if (typeof node?.text === "string") return node.text;
  if (!Array.isArray(node?.content)) return "";
  return node.content
    .map((child: DetailNode | null) => {
      const text = collectText(child, includeRuby);
      // 太字や作者の印で分かれた文字は続きの文字。段落・箇条・改行は空白で区切る。
      const continues =
        child?.type === "text" || (includeRuby && child?.type === "ruby");
      return continues ? text : ` ${text} `;
    })
    .join("");
}

/**
 * 詳細の値を 1 行の平文にする。文書でない値（選択の値・参照先の ID・旧い平文）は
 * そのまま返す。`includeRuby: false` は、保存済みの比較値に合わせてルビを数えない。
 */
export function detailValueToPlainText(
  value: string | null | undefined,
  { includeRuby = true }: { includeRuby?: boolean } = {},
): string {
  if (value == null || value.trim() === "") return "";
  const parsed = parseObject(value.trim()) as DetailNode | null;
  if (!parsed) return value;
  if (Object.keys(parsed).length === 0) return "";
  // 「[1]」や node でない object は、JSON として読めても平文。
  if (typeof parsed.type !== "string" && !Array.isArray(parsed.content)) {
    return value;
  }
  return collectText(parsed, includeRuby).replace(/\s+/g, " ").trim();
}
