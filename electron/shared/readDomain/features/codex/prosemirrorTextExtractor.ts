interface PMNode {
  type: string;
  text?: string;
  attrs?: { base?: unknown };
  content?: PMNode[];
}

function collectText(node: PMNode, includeRuby: boolean): string {
  if (!node) return "";
  if (includeRuby && node.type === "ruby") {
    return typeof node.attrs?.base === "string" ? node.attrs.base : "";
  }
  if (!Array.isArray(node.content)) return node.text ? String(node.text) : "";

  const parts = node.text ? [node.text] : [];
  // 同じ親の直下でルビと隣り合うときだけ、従来の区切りを入れない。
  let previousInline: string | undefined;
  for (const child of node.content) {
    const text = collectText(child, includeRuby);
    const inline =
      includeRuby && text && (child.type === "text" || child.type === "ruby")
        ? child.type
        : undefined;
    if (
      previousInline &&
      inline &&
      (previousInline === "ruby" || inline === "ruby")
    ) {
      parts[parts.length - 1] += text;
    } else if (text) {
      parts.push(text);
    }
    previousInline = inline;
  }
  return parts.join(" ");
}

function extract(jsonStr: string, includeRuby: boolean): string {
  if (!jsonStr) return "";

  let doc: PMNode;
  try {
    doc = JSON.parse(jsonStr) as PMNode;
  } catch {
    return "";
  }

  return collectText(doc, includeRuby).replace(/\s+/g, " ").trim();
}

/** ProseMirror 本文を、ルビは親文字だけ残して 1 行にする。 */
export function extractPlainText(jsonStr: string): string {
  return extract(jsonStr, true);
}

/** 保存済みの比較値や言及の照合には、従来どおり text だけを使う。 */
export function extractTextNodesOnly(jsonStr: string): string {
  return extract(jsonStr, false);
}
