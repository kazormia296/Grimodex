/**
 * 中身の無い doc（content が空配列か無い）は schema の check を通らないが、取込みと
 * 構造抽出が実際に書く。errorOnInvalidContent 付きで読む前に空の本文（""）にする。
 * ほかの本文はそのまま返し、読めない本文は読込み失敗のままにする。
 */
export function blankIfEmptyDoc<T>(content: T): T | "" {
  if (typeof content !== "object" || content === null) return content;
  const { type, content: nodes } = content as {
    type?: unknown;
    content?: unknown;
  };
  const empty =
    nodes === undefined || (Array.isArray(nodes) && nodes.length === 0);
  return type === "doc" && empty ? "" : content;
}
