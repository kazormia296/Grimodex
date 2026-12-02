import { Fragment, Slice, type Node, type Schema } from "@tiptap/pm/model";

/**
 * 帰属つきの文字の並び（"\n" は段落の区切り）を、貼り付けと同じ形の Slice にする。
 * 貼り付け（insertFromPaste）と断片の挿入（insertFromSnippet）が共有する。
 *
 * - 1 行だけなら、段落の無い Slice(inline, 0, 0)。文字だけが挿入位置に入る。
 * - 複数行なら、行ごとの段落の open slice(1, 1)。先頭の段落は挿入位置の段落に、
 *   末尾の段落は残りにつながる。
 * - 文字が 1 つも無い 1 行は null（呼び手が何も入れない／選択だけ消す）。
 *
 * TipTap の insertContentAt に mark 付きの内容を渡すと、parentOffset === 0 で from - 1
 * になり、段落の開きの前を置き換えて構造が壊れる。そのため Slice を直接作る。
 */
export function segmentsToSlice<S extends { text: string }>(
  schema: Schema,
  segments: readonly S[],
  markAttrs: (segment: S, part: string) => Record<string, unknown>,
): Slice | null {
  const markType = schema.marks["authorship"];
  const paragraphs: Node[][] = [[]];
  for (const segment of segments) {
    const parts = segment.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) paragraphs.push([]);
      if (!part) return;
      const mark = markType?.create(markAttrs(segment, part));
      paragraphs[paragraphs.length - 1].push(
        mark ? schema.text(part, [mark]) : schema.text(part),
      );
    });
  }

  if (paragraphs.length === 1) {
    return paragraphs[0].length > 0
      ? new Slice(Fragment.fromArray(paragraphs[0]), 0, 0)
      : null;
  }
  const nodes = paragraphs.map((inline) =>
    inline.length === 0
      ? schema.nodes.paragraph.create({})
      : schema.nodes.paragraph.create({}, Fragment.fromArray(inline)),
  );
  return new Slice(Fragment.fromArray(nodes), 1, 1);
}
