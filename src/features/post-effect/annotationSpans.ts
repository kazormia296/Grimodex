import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  allAnnotationOccurrences,
  type ResolvedRange,
} from "./resolveAnnotationRange";

/** 注釈の印の mark 名（AnnotationMark.ts と同じ）。 */
export const ANNOTATION_MARK = "peAnnotation";

function isMarkOf(mark: Mark, id: string): boolean {
  return mark.type.name === ANNOTATION_MARK && mark.attrs.annotationId === id;
}

/** 文書にある注釈の印の id。 */
export function markIdsIn(doc: ProseMirrorNode): Set<string> {
  const ids = new Set<string>();
  doc.descendants((node) => {
    for (const mark of node.marks) {
      if (mark.type.name === ANNOTATION_MARK && mark.attrs.annotationId) {
        ids.add(mark.attrs.annotationId as string);
      }
    }
    return true;
  });
  return ids;
}

/**
 * id の印の連続した範囲。隣り合う文字の印は一つにまとめる。
 * 段落の境をまたぐ印は、段落ごとに別の範囲になる（隣接しない）。
 */
export function markSpansOf(doc: ProseMirrorNode, id: string): ResolvedRange[] {
  const spans: ResolvedRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    if (!node.marks.some((mark) => isMarkOf(mark, id))) return false;
    const last = spans[spans.length - 1];
    if (last && last.to === pos) {
      last.to = pos + node.nodeSize;
    } else {
      spans.push({ from: pos, to: pos + node.nodeSize });
    }
    return false;
  });
  return spans;
}

export function plainBetween(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): string {
  try {
    return doc.textBetween(from, to, "", "");
  } catch {
    return "";
  }
}

/**
 * 平文が引用と一致するか。段落の境の改行は保存で入るので数えない。
 * 本文の中の改行（コードブロックなど）は引用にそのまま残っているので、その形も受ける。
 */
export function sameQuote(plain: string, quote: string): boolean {
  return plain === quote || plain === quote.replace(/\n/g, "");
}

/**
 * 印が付いていない注釈の場所。保存位置が引用と一致すればそこ。
 * 一致しない時は、探してよい（searchAllowed）場合だけ、引用の一致が一つのときにそこ。
 */
export function placementSpanFor(
  doc: ProseMirrorNode,
  ann: {
    rangeStart: number | null;
    rangeEnd: number | null;
    textSnapshot: string | null;
  },
  searchAllowed: boolean,
): ResolvedRange | null {
  const quote = ann.textSnapshot;
  if (!quote) return null;
  const { rangeStart, rangeEnd } = ann;
  if (
    rangeStart != null &&
    rangeEnd != null &&
    rangeStart >= 0 &&
    rangeEnd > rangeStart &&
    rangeEnd <= doc.content.size &&
    sameQuote(plainBetween(doc, rangeStart, rangeEnd), quote)
  ) {
    return { from: rangeStart, to: rangeEnd };
  }
  if (!searchAllowed) return null;
  const occurrences = allAnnotationOccurrences(doc, quote);
  return occurrences.length === 1 ? occurrences[0]! : null;
}

/**
 * 印から、適用する範囲を決める。印が一つで、その文字が引用と一致すればその範囲。
 * 打ち直しで印が引用より短くなった時は、印と重なる引用の一致が一つだけならその一致。
 * それ以外は null（断る）。
 */
export function appliedSpanFor(
  doc: ProseMirrorNode,
  id: string,
  quote: string | null,
): ResolvedRange | null {
  if (!quote) return null;
  const spans = markSpansOf(doc, id);
  if (spans.length !== 1) return null;
  const span = spans[0]!;
  if (sameQuote(plainBetween(doc, span.from, span.to), quote)) return span;
  const overlapping = allAnnotationOccurrences(doc, quote).filter(
    (o) => o.from < span.to && span.from < o.to,
  );
  return overlapping.length === 1 ? overlapping[0]! : null;
}
