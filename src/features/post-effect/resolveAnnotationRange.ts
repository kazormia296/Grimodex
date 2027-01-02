import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export interface ResolvedRange {
  from: number;
  to: number;
}

interface TextSegment {
  startInFlat: number;
  pmPos: number;
  length: number;
}

interface FlatDoc {
  flat: string;
  segments: TextSegment[];
  breaks: number[];
}

function buildFlatDoc(doc: ProseMirrorNode, skipBeats: boolean): FlatDoc {
  const segments: TextSegment[] = [];
  const breaks: number[] = [];
  let flat = "";
  doc.descendants((node, pos) => {
    if (skipBeats && node.type.name === "sceneBeat") {
      breaks.push(flat.length);
      return false;
    }
    if (node.isText && node.text) {
      segments.push({
        startInFlat: flat.length,
        pmPos: pos,
        length: node.text.length,
      });
      flat += node.text;
    }
  });
  return { flat, segments, breaks };
}

function flatIndexToPm(
  segments: TextSegment[],
  flatIdx: number,
  prefer: "start" | "end",
): number | null {
  // For "start": prefer the next segment when on a boundary (flatIdx is the
  // first char of a span, so we want the leading edge inside that segment).
  // For "end": prefer the current segment so the trailing edge sits at the
  // very end of the matched text, not the leading edge of the next segment
  // (which would be one paragraph break away in PM-space).
  for (const seg of segments) {
    const start = seg.startInFlat;
    const end = seg.startInFlat + seg.length;
    if (prefer === "start") {
      if (flatIdx >= start && flatIdx < end) {
        return seg.pmPos + (flatIdx - start);
      }
    } else {
      if (flatIdx > start && flatIdx <= end) {
        return seg.pmPos + (flatIdx - start);
      }
    }
  }
  // Edge cases: empty doc, or flatIdx at the very start/end of all segments.
  if (segments.length === 0) return null;
  if (prefer === "start") {
    const last = segments[segments.length - 1]!;
    if (flatIdx === last.startInFlat + last.length)
      return last.pmPos + last.length;
  } else {
    const first = segments[0]!;
    if (flatIdx === first.startInFlat) return first.pmPos;
  }
  return null;
}

/**
 * Find every occurrence of `needle` in `haystack`. Returns flat-string indices.
 */
function findAllOccurrences(
  { flat: haystack, breaks }: FlatDoc,
  needle: string,
): number[] {
  const out: number[] = [];
  let boundary = 0;
  if (!needle) return out;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) break;
    // 空のビートでも、その前後をつないで一つの下線にしない。
    while (boundary < breaks.length && breaks[boundary] <= i) boundary++;
    if (boundary === breaks.length || breaks[boundary] >= i + needle.length)
      out.push(i);
    from = i + 1;
  }
  return out;
}

export function beatOverlap(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): "inside" | "crossing" | null {
  let overlap: "inside" | "crossing" | null = null;
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name !== "sceneBeat") return;
    overlap = pos < from && to < pos + node.nodeSize ? "inside" : "crossing";
    return false;
  });
  return overlap;
}

/**
 * Resolve an annotation's true PM range in the editor doc.
 *
 * Priority:
 * 1. If `rangeStart`/`rangeEnd` already point at a PM range whose text equals
 *    `textSnapshot`, use as-is. This is the happy path after a save-roundtrip
 *    through `extractAnnotationMarks` (which writes PM positions).
 * 2. Otherwise search the doc for `textSnapshot` and pick the occurrence
 *    closest to `rangeStart` (treated as a rough char-position hint — the
 *    Rust backend writes a byte offset into the whitespace-normalized
 *    plain text, so the hint is approximate but useful for disambiguating
 *    multiple matches).
 * 3. If `textSnapshot` is empty or unmatched, return null (orphan).
 */
export function resolveAnnotationRange(
  doc: ProseMirrorNode,
  args: {
    rangeStart: number | null;
    rangeEnd: number | null;
    textSnapshot: string | null;
  },
  skipBeats = false,
): ResolvedRange | null {
  const { rangeStart, rangeEnd, textSnapshot } = args;
  const docSize = doc.content.size;

  // (1) Trust existing PM positions when they round-trip the snapshot exactly.
  if (
    rangeStart != null &&
    rangeEnd != null &&
    rangeStart >= 0 &&
    rangeEnd > rangeStart &&
    rangeEnd <= docSize &&
    textSnapshot &&
    (!skipBeats || !beatOverlap(doc, rangeStart, rangeEnd))
  ) {
    try {
      // 段落の境は保存で改行を一つ入れるが、照合は空の段落の分も改行を数えるので、段落の境の改行は数えずに比べる。
      // 本文の中の改行（コードブロックなど）は、引用にそのまま残っているので、その形も受ける。
      const plain = doc.textBetween(rangeStart, rangeEnd, "", "");
      if (plain === textSnapshot || plain === textSnapshot.replace(/\n/g, "")) {
        return { from: rangeStart, to: rangeEnd };
      }
    } catch {
      // textBetween can throw on invalid positions; fall through to search.
    }
  }

  // (2) Search the flat doc text for textSnapshot.
  // 平文には段落の境が無いので、保存の改行は除いて探す。
  if (!textSnapshot) return null;
  const flat = buildFlatDoc(doc, skipBeats);
  const { segments } = flat;
  // 本文の中の改行は、平文にもそのまま残っている。見つからない時だけ、保存の段落の境の改行を除いて探す。
  let needle = textSnapshot;
  let occurrences = findAllOccurrences(flat, needle);
  const stripped = textSnapshot.replace(/\n/g, "");
  if (occurrences.length === 0 && stripped !== textSnapshot && stripped) {
    needle = stripped;
    occurrences = findAllOccurrences(flat, needle);
  }
  if (!needle) return null;
  if (occurrences.length === 0) return null;

  // Pick the occurrence closest to the (approximate) hint. When hint is
  // missing or all distances tie, return the first occurrence.
  const hint = rangeStart ?? 0;
  let bestFlatIdx = occurrences[0]!;
  let bestDist = Math.abs(bestFlatIdx - hint);
  for (let i = 1; i < occurrences.length; i++) {
    const idx = occurrences[i]!;
    const d = Math.abs(idx - hint);
    if (d < bestDist) {
      bestDist = d;
      bestFlatIdx = idx;
    }
  }

  const from = flatIndexToPm(segments, bestFlatIdx, "start");
  const to = flatIndexToPm(segments, bestFlatIdx + needle.length, "end");
  if (from == null || to == null || from >= to) return null;
  return { from, to };
}

/**
 * 範囲を置換してよいか。段落をまたぐ範囲（改行をまたぐ）と、ルビを含む範囲は、置換すると
 * 段落が合わさる・ルビが消えるので断る。下線は出してよい（場所は決まっている）。
 */
/**
 * 引用の一致を全部返す（印を付ける場所が一つかを見るため）。探し方は resolveAnnotationRange の (2) と同じ。
 */
export function allAnnotationOccurrences(
  doc: ProseMirrorNode,
  textSnapshot: string,
  skipBeats = false,
): ResolvedRange[] {
  if (!textSnapshot) return [];
  const flat = buildFlatDoc(doc, skipBeats);
  const { segments } = flat;
  let needle = textSnapshot;
  let occurrences = findAllOccurrences(flat, needle);
  const stripped = textSnapshot.replace(/\n/g, "");
  if (occurrences.length === 0 && stripped !== textSnapshot && stripped) {
    needle = stripped;
    occurrences = findAllOccurrences(flat, needle);
  }
  const out: ResolvedRange[] = [];
  for (const idx of occurrences) {
    const from = flatIndexToPm(segments, idx, "start");
    const to = flatIndexToPm(segments, idx + needle.length, "end");
    if (from != null && to != null && from < to) out.push({ from, to });
  }
  return out;
}

export function replaceableBetween(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  if (!doc.resolve(from).sameParent(doc.resolve(to))) return false;
  let replaceable = true;
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline && node.type.name === "ruby") replaceable = false;
    return replaceable;
  });
  return replaceable;
}
