import type { UnplacedBeat } from "./unplacedBeatsStore";

type BeatNode = UnplacedBeat["content"][number];

// 以前の欄が作れた block の種類。mention などの inline node はここに無い。
const BLOCK_TYPES = new Set([
  "paragraph",
  "bulletList",
  "orderedList",
  "listItem",
  "blockquote",
  "heading",
  "codeBlock",
  "horizontalRule",
]);

const isBlock = (node: BeatNode) => BLOCK_TYPES.has(node?.type ?? "");

/**
 * 保存済みのビートの中身を、欄が持てる形（inline node の並び）に直す。以前の欄は箇条書きや
 * 引用になると block を保存し、開き直した欄が打てなくなった。block の中の文は改行でつなぐ。
 */
function toInlineContent(content: BeatNode[]): BeatNode[] {
  const inline: BeatNode[] = [];
  let lines = 0;
  const visit = (node: BeatNode) => {
    if (!isBlock(node)) {
      inline.push(node);
      return;
    }
    const children = (node.content ?? []) as BeatNode[];
    if (children.length && !children.some(isBlock)) {
      if (lines++ > 0) inline.push({ type: "hardBreak" });
    }
    children.forEach(visit);
  };
  content.forEach(visit);
  return inline;
}

/** 直すビートが無ければ、受け取った配列をそのまま返す。 */
export function toInlineBeats(beats: UnplacedBeat[]): UnplacedBeat[] {
  const broken = (beat: UnplacedBeat) =>
    Array.isArray(beat?.content) && beat.content.some(isBlock);
  if (!Array.isArray(beats) || !beats.some(broken)) return beats;
  return beats.map((beat) =>
    broken(beat) ? { ...beat, content: toInlineContent(beat.content) } : beat,
  );
}
