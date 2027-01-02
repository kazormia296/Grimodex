import {
  codexId,
  isHtmlBody,
  mayContainMention,
  prosemirrorToSceneText,
  type ProseMirrorNode,
} from "../lib/prosemirror.js";

/** 言及とその両隣だけをつなぎ、それ以外の区切りは既存の抽出器に任せる。 */
export function resolveMentions(
  node: ProseMirrorNode,
  names: ReadonlyMap<string, string>,
): ProseMirrorNode {
  if (node?.type === "mention") {
    const id = codexId(node);
    const name = id && names.get(id);
    return { type: "text", text: name ? `@${name}` : "" };
  }
  if (!Array.isArray(node?.content)) return node;
  const content: ProseMirrorNode[] = [];
  let afterMention = false;
  for (const child of node.content) {
    const current = resolveMentions(child, names);
    const previous = content.at(-1);
    const mention = child?.type === "mention";
    if (
      (mention || afterMention) &&
      previous?.type === "text" &&
      current?.type === "text"
    ) {
      previous.text = (previous.text ?? "") + (current.text ?? "");
    } else {
      content.push(current);
    }
    afterMention = mention;
  }
  node.content = content;
  return node;
}

export function codexEntryBody(
  raw: string,
  names: ReadonlyMap<string, string>,
  extractPlainText: (json: string) => string,
): string {
  if (!raw) return "";
  // 文字列でない本文は、従来どおり抽出器にそのまま渡す（文字列の整形は掛けない）。
  if (typeof raw !== "string") return extractPlainText(raw);
  if (raw.trimStart().startsWith("{")) {
    if (!mayContainMention(raw)) return extractPlainText(raw);
    let doc: ProseMirrorNode;
    try {
      doc = JSON.parse(raw);
    } catch {
      return "";
    }
    return extractPlainText(JSON.stringify(resolveMentions(doc, names)));
  }
  const text = isHtmlBody(raw) ? prosemirrorToSceneText(raw, names) : raw;
  return text.replace(/\s+/g, " ").trim();
}
