import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export interface ResolvedRange {
  from: number;
  to: number;
}

/**
 * 編集で追っている、注釈の今の位置。
 * - 値: 追っている位置（文字が引用と一致するかは、使う時に確かめる）。
 * - null: もう使わない（閉じた注釈の扱いは別に決める）。
 * - undefined（引数を省く）: まだ追っていない。保存された位置と本文の検索で決める。
 */
export type TrackedRange = ResolvedRange | null;

export interface LocatedRange extends ResolvedRange {
  /**
   * 置き換えてよいか。段落の区切り・行内の原子（ルビ、メンションなど）・
   * 改行を出さないブロックの境をまたがないとき true。下線は、場所が決まれば置換の可否に関係なく出す。
   */
  replaceable: boolean;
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
 * 範囲を置き換えてよいか。同じ親（一つの段落・見出し）の中で、行内の原子を含まないこと。
 * 段落の区切りと、改行を出さないブロックの境は、同じ親に収まらないので外れる。
 */
export function replaceableBetween(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  return (
    doc.resolve(from).sameParent(doc.resolve(to)) &&
    !spansInlineAtom(doc, from, to)
  );
}

/** 平文の中の一致。平文の単位（UTF-16、終わりは含まない）と、PM の範囲。 */
interface TextMatch {
  rawStart: number;
  rawEnd: number;
  from: number;
  to: number;
}

/** 正規化した引用の、平文の中の一致を全部集める（使えるかは見ない）。 */
function findMatches(raw: RawText, needle: string): TextMatch[] {
  const norm = normalizeWithMap(raw.text);
  const matches: TextMatch[] = [];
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
    matches.push({
      rawStart,
      rawEnd,
      from: raw.pmAt[rawStart]!,
      to: raw.pmAt[rawEnd - 1]! + 1,
    });
  }
  return matches;
}

/** PM の範囲 [from, to) に入る平文の単位の範囲（段落の区切りは両端の間なら含む）。無ければ null。 */
function rawWindow(
  raw: RawText,
  from: number,
  to: number,
): { start: number; end: number } | null {
  let start = -1;
  let end = -1;
  for (let i = 0; i < raw.pmAt.length; i++) {
    const at = raw.pmAt[i]!;
    if (at < 0 || at < from || at >= to) continue;
    if (start < 0) start = i;
    end = i;
  }
  return start < 0 ? null : { start, end };
}

/**
 * 注釈の場所を決め、置き換えてよいかを添える（下線はこの場所で出す）。
 *
 * 場所の決め方:
 * 1. `tracked` が値なら、その範囲の中に引用がちょうど一つあればその場所に決める（範囲を縮めて持ち直す）。
 *    0 回（文字が変わった・消えた）と 2 回以上（どれか分からない）は null。別の場所へは移らない。`tracked` が null でも null。
 * 2. `tracked` が無ければ（undefined）、保存された PM 位置が引用と同じ文字を指す時はそれを使う。
 * 3. それも無ければ、平文（AI が見た文と同じ形、空白は Rust と同じ規則で正規化）から引用を探す。
 *    一致は全部数える。`rangeStart` は Rust の UTF-8 バイト位置で、そこにぴったり一致があれば
 *    その一致に決める。無くて一致が全体で一つだけならそれに決める。複数なら場所を決めない（null）。
 *
 * `replaceable` は、決まった場所を置き換えてよいか（段落・ルビ・メンションなどをまたがない）。
 */
export function locateAnnotation(
  doc: ProseMirrorNode,
  args: {
    rangeStart: number | null;
    rangeEnd: number | null;
    textSnapshot: string | null;
  },
  tracked?: TrackedRange,
): LocatedRange | null {
  const { rangeStart, rangeEnd, textSnapshot } = args;
  if (tracked === null) return null;
  if (!textSnapshot) return null;
  const needle = normalizeWithMap(textSnapshot).text;
  if (!needle) return null;
  const raw = buildRawText(doc);
  const matches = findMatches(raw, needle);

  // (1) 編集で追った範囲。その中に引用がちょうど一つあれば、その場所に決めて持ち直す。
  // 0 回（文字が変わった・消えた）と 2 回以上（どれか分からない）は、場所を決めない。
  if (tracked) {
    const window = rawWindow(raw, tracked.from, tracked.to);
    const inside = window
      ? matches.filter(
          (m) => m.rawStart >= window.start && m.rawEnd - 1 <= window.end,
        )
      : [];
    if (inside.length !== 1) return null;
    const only = inside[0]!;
    return {
      from: only.from,
      to: only.to,
      replaceable: replaceableBetween(doc, only.from, only.to),
    };
  }

  // (2) 保存された PM 位置が、引用と同じ文字を指していれば、それを使う。
  if (
    rangeStart != null &&
    rangeEnd != null &&
    rangeStart >= 0 &&
    rangeEnd > rangeStart &&
    rangeEnd <= doc.content.size
  ) {
    try {
      if (doc.textBetween(rangeStart, rangeEnd, "", "") === textSnapshot) {
        return {
          from: rangeStart,
          to: rangeEnd,
          replaceable: replaceableBetween(doc, rangeStart, rangeEnd),
        };
      }
    } catch {
      // textBetween can throw on invalid positions; fall through to search.
    }
  }

  // (3) 平文から探す。保存位置（バイト）にぴったり一致があればそれ、無くて一致が一つだけならそれに決める。
  // 複数で保存位置に合わなければ場所を決めない（近さでは選ばない）。
  const hint =
    rangeStart != null && rangeStart >= 0
      ? byteOffsetToUnit(raw.text, rangeStart)
      : -1;
  const chosen =
    matches.find((m) => m.rawStart === hint) ??
    (matches.length === 1 ? matches[0] : undefined);
  if (!chosen) return null;
  return {
    from: chosen.from,
    to: chosen.to,
    replaceable: replaceableBetween(doc, chosen.from, chosen.to),
  };
}

/**
 * 置き換えてよい場所だけを返す（適用の経路で使う）。
 * 場所が決まらない時も、置き換えてはいけない時も null。
 */
export function resolveAnnotationRange(
  doc: ProseMirrorNode,
  args: {
    rangeStart: number | null;
    rangeEnd: number | null;
    textSnapshot: string | null;
  },
  tracked?: TrackedRange,
): ResolvedRange | null {
  const located = locateAnnotation(doc, args, tracked);
  return located?.replaceable ? { from: located.from, to: located.to } : null;
}
