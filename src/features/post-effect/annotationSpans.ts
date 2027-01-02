import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import {
  allAnnotationOccurrences,
  beatOverlap,
  type ResolvedRange,
} from "./resolveAnnotationRange";

/** 注釈の印の mark 名（AnnotationMark.ts と同じ）。 */
export const ANNOTATION_MARK = "peAnnotation";

function annotationIdOf(mark: Mark): string | null {
  if (mark.type.name !== ANNOTATION_MARK) return null;
  return (mark.attrs.annotationId as string | null) ?? null;
}

/** 文書にある注釈の印の id。 */
export function markIdsIn(doc: ProseMirrorNode): Set<string> {
  const ids = new Set<string>();
  doc.descendants((node) => {
    for (const mark of node.marks) {
      const id = annotationIdOf(mark);
      if (id) ids.add(id);
    }
    return true;
  });
  return ids;
}

/**
 * 印の付いた inline の節（文字、ルビなどの atom）。id を渡すとその id だけ。
 * ルビは atom で、文字ではないので、印が付くと節として数える。
 */
export function markedInlineNodes(
  doc: ProseMirrorNode,
  id?: string,
): Array<{ from: number; to: number; mark: Mark }> {
  const out: Array<{ from: number; to: number; mark: Mark }> = [];
  doc.descendants((node, pos) => {
    if (!node.isInline) return true;
    for (const mark of node.marks) {
      const markId = annotationIdOf(mark);
      if (markId && (id === undefined || markId === id)) {
        out.push({ from: pos, to: pos + node.nodeSize, mark });
      }
    }
    return false;
  });
  return out;
}

/**
 * id の印の範囲。隣り合う印は一つにまとめる。段落の境・強制改行・ルビは、
 * 文字を挟まなければ同じ範囲に入る（段落をまたぐ引用は一つの範囲）。
 * 印の付いていない文字を挟むと、別の範囲になる（離れた二か所）。
 */
export function markSpansOf(doc: ProseMirrorNode, id: string): ResolvedRange[] {
  const spans: ResolvedRange[] = [];
  for (const item of markedInlineNodes(doc, id)) {
    const last = spans[spans.length - 1];
    if (last && plainBetween(doc, last.to, item.from) === "") {
      last.to = item.to;
    } else {
      spans.push({ from: item.from, to: item.to });
    }
  }
  return spans;
}

/** id の印を外す（範囲を渡すとその中だけ）。 */
export function removeAnnotationMarks(
  tr: Transaction,
  id: string,
  range?: ResolvedRange,
): void {
  const hits: Array<{ from: number; to: number; mark: Mark }> = [];
  for (const hit of markedInlineNodes(tr.doc, id)) {
    if (!range) {
      hits.push(hit);
    } else if (hit.from < range.to && range.from < hit.to) {
      hits.push({
        from: Math.max(hit.from, range.from),
        to: Math.min(hit.to, range.to),
        mark: hit.mark,
      });
    }
  }
  for (const hit of hits) tr.removeMark(hit.from, hit.to, hit.mark);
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

export function skipsSceneBeats(category: string): boolean {
  return category === "typo_anchor" || category === "pseudo_comment";
}

interface SavedQuote {
  rangeStart: number | null;
  rangeEnd: number | null;
  textSnapshot: string | null;
}

export function matchingSavedSpan(
  doc: ProseMirrorNode,
  ann: SavedQuote,
): ResolvedRange | null {
  const { rangeStart, rangeEnd, textSnapshot: quote } = ann;
  if (!quote) return null;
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
  return null;
}

/**
 * 印がない時は引用と一致する保存位置を使い、ビートをまたぐ位置は避ける。
 * 初回は保存位置が使えない時やビート内のバイト位置なら、本文の一意な一致を探す。
 * 一度付けた id は探し直さず、引用が一つだけの時だけ保存位置へ戻す。
 */
export function placementSpanFor(
  doc: ProseMirrorNode,
  ann: SavedQuote,
  inSet: boolean,
  skipBeats = false,
): ResolvedRange | null {
  const quote = ann.textSnapshot;
  if (!quote) return null;
  const saved = matchingSavedSpan(doc, ann);
  if (saved) {
    const beat = skipBeats && beatOverlap(doc, saved.from, saved.to);
    // ASCII だけの引用は文書位置とバイト位置の長さが同じで区別できないため、初回は本文を優先する。
    if (
      beat === "inside" &&
      !inSet &&
      saved.to - saved.from === new TextEncoder().encode(quote).byteLength
    ) {
      const body = allAnnotationOccurrences(doc, quote, true);
      if (body.length === 1) return body[0];
    }
    if (beat !== "crossing") {
      if (
        inSet &&
        allAnnotationOccurrences(doc, quote, skipBeats && !beat).length !== 1
      )
        return null;
      return saved;
    }
  }
  if (inSet) return null;
  const occurrences = allAnnotationOccurrences(doc, quote, skipBeats);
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
  skipBeats = false,
): ResolvedRange | null {
  if (!quote) return null;
  const spans = markSpansOf(doc, id);
  if (spans.length !== 1) return null;
  const span = spans[0]!;
  const plain = plainBetween(doc, span.from, span.to);
  if (sameQuote(plain, quote)) return span;
  // 印が引用以上に長い時は（文字が挿入された）、広げずに断る。広げるのは、打ち直しで短くなった時だけ。
  if (plain.replace(/\n/g, "").length >= quote.replace(/\n/g, "").length)
    return null;
  const outside =
    skipBeats && beatOverlap(doc, span.from, span.to) !== "inside";
  const overlapping = allAnnotationOccurrences(doc, quote, outside).filter(
    (o) => o.from < span.to && span.from < o.to,
  );
  return overlapping.length === 1 ? overlapping[0]! : null;
}
