import type { FlatSpan } from "./applyReplacementsToDoc";

function isNode(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidMapping(): never {
  throw new Error("Codex summary rename could not map the selected text");
}

function splitsSurrogate(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1);
  const right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

/** 文書の text だけを置換する。安全に写せない選択は適用全体を IPC の前で失敗させる。 */
export function applyReplacementsToSummaryDocument(
  raw: string,
  plain: string,
  spans: FlatSpan[],
  oldName: string,
  newName: string,
): { value: string; applied: number } {
  const doc: unknown = JSON.parse(raw);
  if (!isNode(doc) || doc.type !== "doc" || !Array.isArray(doc.content)) {
    invalidMapping();
  }

  let previousEnd = 0;
  const oldLower = oldName.toLowerCase();
  const ordered = [...spans]
    .sort((a, b) => a.from - b.from)
    .map(({ from, to }) => {
      if (
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < previousEnd ||
        to <= from ||
        to > plain.length ||
        splitsSurrogate(plain, from) ||
        splitsSurrogate(plain, to)
      ) {
        invalidMapping();
      }
      const hit = plain.slice(from, to);
      if (hit.toLowerCase() !== oldLower) invalidMapping();
      previousEnd = to;
      return { from, to, changesText: hit !== newName };
    });

  let offset = 0;
  let spanIndex = 0;
  let applied = 0;
  // summaryPlain の LF に座標を進めるが、段落境界や hardBreak を選択に含めない。
  const advanceBreak = () => {
    const pending = ordered[spanIndex];
    if (plain[offset] !== "\n" || (pending && pending.from <= offset))
      invalidMapping();
    offset++;
  };

  const paragraphs = doc.content.map((paragraph: unknown, index) => {
    if (index > 0) advanceBreak();
    if (!isNode(paragraph) || paragraph.type !== "paragraph") invalidMapping();
    if (paragraph.content === undefined) return paragraph;
    if (!Array.isArray(paragraph.content)) invalidMapping();

    const content: Record<string, unknown>[] = [];
    for (const node of paragraph.content as unknown[]) {
      if (!isNode(node) || node.content !== undefined) invalidMapping();
      if (node.type === "hardBreak") {
        advanceBreak();
        content.push(node);
        continue;
      }
      const text = node.text;
      if (
        node.type !== "text" ||
        typeof text !== "string" ||
        !text ||
        !plain.startsWith(text, offset)
      ) {
        invalidMapping();
      }

      const end = offset + text.length;
      let cursor = offset;
      let span = ordered[spanIndex];
      while (span && span.from < end) {
        if (span.changesText) {
          if (span.from >= offset) {
            if (cursor < span.from) {
              content.push({
                ...node,
                text: text.slice(cursor - offset, span.from - offset),
              });
            }
            content.push({ type: "text", text: newName });
          }
          cursor = span.to;
        }
        // 選択が次の text に続く場合は挿入を繰り返さず、末尾まで元の文字だけを除く。
        if (span.to > end) break;
        if (span.changesText) applied++;
        span = ordered[++spanIndex];
      }
      if (cursor < end) {
        content.push(
          cursor === offset
            ? node
            : { ...node, text: text.slice(cursor - offset) },
        );
      }
      offset = end;
    }
    return { ...paragraph, content };
  });
  if (offset !== plain.length || spanIndex !== ordered.length) invalidMapping();

  const value =
    applied === 0 ? raw : JSON.stringify({ ...doc, content: paragraphs });
  return { value, applied };
}
