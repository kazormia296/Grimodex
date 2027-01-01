import type { Mark, MarkType, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import type { AuthorshipAttributes } from "@/features/attribution/AuthorshipMark";
import { mergeAuthorship } from "@/features/attribution/mergedAuthorship";
import { flattenDocForCodex } from "@/features/editor/codexDocFlatten";

/** A span to rewrite, expressed as flat offsets into `flattenDocForCodex(doc).text`. */
export interface FlatSpan {
  from: number;
  to: number;
}

export interface ApplyResult {
  doc: ProseMirrorNode;
  /** Spans actually rewritten. */
  applied: number;
  /** Spans skipped (ruby overlap, or non-contiguous in PM space). */
  skipped: number;
}

/** 覆う範囲の文字ごとの作者の印（印の無い文字は null）。範囲は文字だけ（原子を含まない）。 */
function authorshipPerChar(
  doc: ProseMirrorNode,
  pmFrom: number,
  pmTo: number,
  authorship: MarkType,
): (AuthorshipAttributes | null)[] {
  const chars: (AuthorshipAttributes | null)[] = [];
  doc.nodesBetween(pmFrom, pmTo, (node, pos) => {
    if (!node.isText) return true;
    const mark = authorship.isInSet(node.marks);
    const attrs = mark ? (mark.attrs as AuthorshipAttributes) : null;
    const from = Math.max(pos, pmFrom);
    const to = Math.min(pos + node.nodeSize, pmTo);
    for (let i = from; i < to; i++) chars.push(attrs);
    return false;
  });
  return chars;
}

/**
 * 置換で入る新しい名前の marks。出どころ以外の書式は、置換位置の 1 文字目の marks を
 * そのまま使う。作者の印は、覆う範囲の文字の印を mergeAuthorship（AI＞不明＞人）で
 * 1 つに決めて付ける。覆う範囲に印が 1 つも無ければ、作者の印は付けず、書式もそのまま。
 *
 * 作者の印を付ける時は、同居できない書式（inline code など、schema の excludes で判定）を
 * 外す。同居できる書式（太字など）は 1 文字目のまま残す。外側の文字の書式は変えない。
 */
function marksForReplacement(
  doc: ProseMirrorNode,
  pmFrom: number,
  pmTo: number,
): Mark[] {
  const first = doc.nodeAt(pmFrom)?.marks ?? [];
  const authorship = doc.type.schema.marks["authorship"] as
    | MarkType
    | undefined;
  if (!authorship) return [...first];
  const merged = mergeAuthorship(
    authorshipPerChar(doc, pmFrom, pmTo, authorship),
  );
  if (!merged) return first.filter((m) => m.type !== authorship);
  const formatting = first.filter(
    (m) =>
      m.type !== authorship &&
      !m.type.excludes(authorship) &&
      !authorship.excludes(m.type),
  );
  return [...formatting, authorship.create({ ...merged })];
}

/**
 * Rewrite the given old-name spans to `newName` inside a ProseMirror doc,
 * deciding the new text's marks as described below, and never touching anything that
 * isn't a plain text run.
 *
 * Contract (shared with the matcher via {@link flattenDocForCodex}):
 *  - `from`/`to` are flat offsets into the doc's flattened text.
 *  - Replacements are applied back-to-front so earlier offsets stay valid as
 *    the doc length changes — `newName` may be longer/shorter than the old name.
 *  - Marks: the new text takes the formatting marks (bold, italic, ...) of the
 *    text node at `from`. Its author mark is decided by mergeAuthorship over the
 *    whole replaced range (AI > unknown > human); no author mark is added when
 *    the range has none. When an author mark is added, marks that cannot
 *    coexist with it (inline code, per the schema's excludes) are dropped
 *    (see marksForReplacement).
 *  - Ruby atoms: a span overlapping a ruby base can't be expressed as a text
 *    edit (the base lives in an attr), so it is skipped and counted.
 *  - Mentions: structurally unreachable — mention atoms contribute no flat
 *    offsets, so no span can land inside one.
 *  - Non-contiguous spans (a match that crosses a block boundary, which
 *    shouldn't happen because "\n" fails boundary checks) are skipped defensively.
 */
export function applyReplacementsToDoc(
  doc: ProseMirrorNode,
  spans: FlatSpan[],
  newName: string,
): ApplyResult {
  if (spans.length === 0 || newName.length === 0) {
    return { doc, applied: 0, skipped: 0 };
  }

  const { flatPmPos, flatIsRuby } = flattenDocForCodex(doc);
  const schema = doc.type.schema;

  // Back-to-front: edits at higher positions never shift the lower ones, so the
  // pmPos values computed from the original doc stay valid for remaining spans.
  const ordered = [...spans].sort((a, b) => b.from - a.from);

  const tr = new Transform(doc);
  let applied = 0;
  let skipped = 0;

  for (const span of ordered) {
    const { from, to } = span;
    if (from < 0 || to > flatPmPos.length || from >= to) {
      skipped++;
      continue;
    }

    // Ruby overlap → not rewritable as text.
    let ruby = false;
    for (let i = from; i < to; i++) {
      if (flatIsRuby[i]) {
        ruby = true;
        break;
      }
    }
    if (ruby) {
      skipped++;
      continue;
    }

    const pmFrom = flatPmPos[from]!;
    const pmTo = flatPmPos[to - 1]! + 1;
    // The span must be contiguous in PM space (no node boundary mid-span).
    if (pmTo - pmFrom !== to - from) {
      skipped++;
      continue;
    }

    tr.replaceWith(
      pmFrom,
      pmTo,
      schema.text(newName, marksForReplacement(doc, pmFrom, pmTo)),
    );
    applied++;
  }

  return { doc: tr.doc, applied, skipped };
}

/**
 * Plain-string variant for non-PM fields (codex summary / detail value text /
 * relation label). Same back-to-front discipline; no marks, no ruby.
 */
export function applyReplacementsToString(
  text: string,
  spans: FlatSpan[],
  newName: string,
): string {
  if (spans.length === 0) return text;
  const ordered = [...spans].sort((a, b) => b.from - a.from);
  let out = text;
  for (const { from, to } of ordered) {
    if (from < 0 || to > out.length || from >= to) continue;
    out = out.slice(0, from) + newName + out.slice(to);
  }
  return out;
}
