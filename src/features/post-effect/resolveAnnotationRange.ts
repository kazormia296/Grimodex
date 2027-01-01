import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export interface ResolvedRange {
  from: number;
  to: number;
}

/**
 * 平文（prosemirrorToText と同じ文字列）と、平文の各単位（UTF-16）の PM 位置。
 * 段落の区切りの改行は PM 位置を持たず -1 になる。ルビなどの原子は平文に入らない。
 */
export interface RawText {
  text: string;
  pmAt: number[];
}

/** 送られる本文（prosemirrorToText）と同じ平文を、PM 位置つきで作る。 */
export function buildRawText(doc: ProseMirrorNode): RawText {
  let text = "";
  const pmAt: number[] = [];
  const visit = (node: ProseMirrorNode, contentStart: number): void => {
    // 原子（ルビなど）と中身の無い段落は平文に何も出さない（改行も出さない）。
    if (node.isLeaf || node.childCount === 0) return;
    node.forEach((child, offset) => {
      const at = contentStart + offset;
      if (child.isText) {
        const t = child.text ?? "";
        for (let i = 0; i < t.length; i++) {
          text += t[i];
          pmAt.push(at + i);
        }
        return;
      }
      visit(child, at + 1);
      if (
        child.childCount > 0 &&
        (child.type.name === "paragraph" || child.type.name === "heading")
      ) {
        text += "\n";
        pmAt.push(-1);
      }
    });
  };
  visit(doc, 0);
  return { text, pmAt };
}

/** Rust の空白（Unicode の White_Space）。 */
const WHITESPACE = /\p{White_Space}/u;

export interface NormalizedText {
  /** 空白を一つの半角空白にまとめ、前後を落とした文字列（UTF-16 単位）。 */
  text: string;
  /** text の各単位が平文のどの単位から来たか。末尾に平文の長さの番兵を持つ。 */
  map: number[];
}

/**
 * Rust の `normalize_ws_indexed`（src-tauri/crates/grimodex-post-effect/src/lib.rs:2059-2090）と
 * 同じ規則で空白を正規化し、正規化後の位置を平文の位置へ戻す写像を作る。
 */
export function normalizeWithMap(raw: string): NormalizedText {
  let text = "";
  const map: number[] = [];
  let prevWord = false;
  let pendingSpace = -1;
  for (let i = 0; i < raw.length; ) {
    const ch = String.fromCodePoint(raw.codePointAt(i)!);
    if (WHITESPACE.test(ch)) {
      if (prevWord) pendingSpace = i;
      prevWord = false;
    } else {
      if (pendingSpace >= 0 && text.length > 0) {
        map.push(pendingSpace);
        text += " ";
      }
      pendingSpace = -1;
      for (let u = 0; u < ch.length; u++) map.push(i);
      text += ch;
      prevWord = true;
    }
    i += ch.length;
  }
  map.push(raw.length);
  return { text, map };
}

/**
 * UTF-8 のバイト位置を、平文の UTF-16 単位の位置へ換算する。
 * 文字の境界に当たらなければ -1。Rust の保存位置（バイト）を比べるためのもの。
 */
function byteOffsetToUnit(text: string, bytes: number): number {
  let b = 0;
  for (let i = 0; i < text.length; ) {
    if (b === bytes) return i;
    const cp = text.codePointAt(i)!;
    b += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  return b === bytes ? text.length : -1;
}

/** 範囲に、テキストでない行内の原子（ルビなど）が一つでも入るか。 */
function spansInlineAtom(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline && !node.isText) found = true;
    return !found;
  });
  return found;
}

/**
 * Resolve an annotation's true PM range in the editor doc.
 *
 * Priority:
 * 1. If `rangeStart`/`rangeEnd` already point at a PM range whose text equals
 *    `textSnapshot`, use as-is. This is the happy path after a save-roundtrip
 *    through `extractAnnotationMarks` (which writes PM positions).
 * 2. Otherwise search the plain text (the same text the AI saw, with
 *    whitespace normalized as Rust does) for `textSnapshot`. Every match
 *    counts. `rangeStart` is the Rust UTF-8 byte offset into the plain text:
 *    if a match starts exactly there, that match decides (null when it is
 *    not usable). Otherwise the sole match decides (null when it is not
 *    usable). Several matches without an exact hit are not resolved (null),
 *    so the fix is not applied to a wrong place. A match is usable only when
 *    it stays inside one parent block and crosses no paragraph break or
 *    inline atom (ruby).
 * 3. If `textSnapshot` is empty or unmatched, return null (orphan).
 */
export function resolveAnnotationRange(
  doc: ProseMirrorNode,
  args: {
    rangeStart: number | null;
    rangeEnd: number | null;
    textSnapshot: string | null;
  },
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
    textSnapshot
  ) {
    try {
      const here = doc.textBetween(rangeStart, rangeEnd, "", "");
      if (here === textSnapshot) {
        return { from: rangeStart, to: rangeEnd };
      }
    } catch {
      // textBetween can throw on invalid positions; fall through to search.
    }
  }

  // (2) Search the normalized plain text for the normalized snapshot.
  if (!textSnapshot) return null;
  const needle = normalizeWithMap(textSnapshot).text;
  if (!needle) return null;
  const raw = buildRawText(doc);
  const norm = normalizeWithMap(raw.text);

  // 平文の一致は、使えるかに関係なく全部数える（唯一かどうか、保存位置に合うかは全体で決める）。
  const matches: {
    rawStart: number;
    from: number;
    to: number;
    usable: boolean;
  }[] = [];
  for (
    let k = norm.text.indexOf(needle);
    k !== -1;
    k = norm.text.indexOf(needle, k + needle.length)
  ) {
    const rawStart = norm.map[k]!;
    // 番兵は次の文字の位置なので、段落の末尾の改行まで含む。一致の最後の文字で切る。
    let rawEnd = norm.map[k + needle.length]!;
    while (rawEnd > rawStart && WHITESPACE.test(raw.text[rawEnd - 1]!))
      rawEnd--;
    const from = raw.pmAt[rawStart]!;
    const to = raw.pmAt[rawEnd - 1]! + 1;
    // 段落の区切りや行内の原子（ルビなど）をまたぐ一致は、置換で壊すので使わない。
    // 改行を出さないブロック（sceneBeat など）の境も、同じ親に収まらないので使わない。
    const usable =
      !raw.pmAt.slice(rawStart, rawEnd).includes(-1) &&
      doc.resolve(from).sameParent(doc.resolve(to)) &&
      !spansInlineAtom(doc, from, to);
    matches.push({ rawStart, from, to, usable });
  }

  // 保存位置（バイト）を平文の単位へ換算し、そこにぴったり一致があれば選ぶ。
  const hint =
    rangeStart != null && rangeStart >= 0
      ? byteOffsetToUnit(raw.text, rangeStart)
      : -1;
  // ぴったり一致があれば、それが使えるかで決める（使えなければ適用しない。別の一致には移らない）。
  // ぴったり無くて、一致が全体で一つだけならそれを見る。複数なら適用しない（近さでは選ばない）。
  const chosen =
    matches.find((m) => m.rawStart === hint) ??
    (matches.length === 1 ? matches[0] : undefined);
  if (!chosen || !chosen.usable) return null;
  return { from: chosen.from, to: chosen.to };
}
