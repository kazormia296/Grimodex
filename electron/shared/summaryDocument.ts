function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSummaryDocument(value: string): Record<string, unknown> | null {
  try {
    const node: unknown = JSON.parse(value);
    // 旧来の平文が偶然 doc の形をしている場合も文書として読む。
    return isObject(node) && node.type === "doc" ? node : null;
  } catch {
    return null;
  }
}

export function isSummaryDocument(value: string): boolean {
  return parseSummaryDocument(value) !== null;
}

function nodePlain(node: unknown): string {
  if (!isObject(node)) return "";
  if (node.type === "text")
    return typeof node.text === "string" ? node.text : "";
  if (node.type === "hardBreak") return "\n";
  if (!Array.isArray(node.content)) return "";
  return node.content
    .map(nodePlain)
    .join(node.type === "paragraph" ? "" : "\n");
}

export function summaryPlain(value: string): string {
  const doc = parseSummaryDocument(value);
  return doc === null ? value : nodePlain(doc);
}

export function summaryLF(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function summaryDisplay(stored: string | null | undefined): string {
  return summaryLF(summaryPlain(stored ?? ""));
}

export function summaryPlainOrNull(value: string | null): string | null {
  return value === null ? null : summaryPlain(value);
}

export function summaryDocFromPlain(plain: string): string {
  const content = plain
    .split("\n")
    .map((line) =>
      line === ""
        ? { type: "paragraph" }
        : { type: "paragraph", content: [{ type: "text", text: line }] },
    );
  return JSON.stringify({ type: "doc", content });
}
