import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  createCodexMatcher,
  excludedAliasColumnUnreadable,
  parseAliases,
  type CodexMatch,
  type CodexMatchTarget,
} from "@/features/codex/codexMatcher";
import {
  normalizeReading,
  resolveReadingForSurface,
  resolveUnsetReadingTargetForSurface,
} from "@/features/codex/reading";
import { flattenDocForCodex } from "../codexDocFlatten";

/** 照合と読みの両方に要る、Codex の軽量行（codexStore.completionTargets の形）。 */
export type AutoRubyEntry = CodexMatchTarget & { readings?: string | null };

/** 作者が今回の入力で打った範囲。 */
export interface TypedRange {
  from: number;
  to: number;
}

export interface AutoRubyName {
  from: number;
  to: number;
  surface: string;
}

export type AutoRubyResult =
  /** 登録済みの読みで、すぐルビにする。 */
  | (AutoRubyName & { kind: "apply"; reading: string })
  /** 読みは無いが、かなだけの別名がある。使ってよいかを一度だけ聞く。 */
  | (AutoRubyName & { kind: "ask"; entryId: string; aliases: string[] });

/**
 * 1 字の漢字の名前（明、凛、実…）は、普通の語の頭にも現れる（明るい、凛々しい、実る）。
 * 次の字が助詞か約物の時だけ、名前として扱う。
 */
const AFTER_SINGLE_KANJI = new Set([
  ..."はがをにのともへで、。，．！？!?…―—「」『』（）()・　 \n",
]);

const KANA_ONLY = /^[\p{Script=Hiragana}\p{Script=Katakana}ー・]+$/u;

/** 名前として読んでよい前後か。初出の判定と、付ける判定の両方に同じ規則を使う。 */
function looksLikeName(surface: string, next: string | undefined): boolean {
  if (next === "々") return false;
  if ([...surface].length > 1 || next === undefined) return true;
  return AFTER_SINGLE_KANJI.has(next);
}

let cached: {
  entries: readonly AutoRubyEntry[];
  match: (text: string) => CodexMatch[];
  surfaces: string[];
  longest: number;
} | null = null;

/** 項目一覧が同じ間は、照合の正規表現を作り直さない。 */
function matcherFor(entries: readonly AutoRubyEntry[]) {
  if (cached?.entries !== entries) {
    const surfaces = entries.flatMap((entry) => [
      entry.name,
      ...parseAliases(entry.aliases),
    ]);
    cached = {
      entries,
      match: createCodexMatcher([...entries]),
      surfaces,
      longest: Math.max(0, ...surfaces.map((surface) => surface.length)),
    };
  }
  return cached;
}

/** 育つ途中の名前が、キャレットの前に占めうる長さ。これより前の字は、もう見直さなくてよい。 */
export function longestSurface(entries: readonly AutoRubyEntry[]): number {
  return matcherFor(entries).longest;
}

function isInside(doc: ProseMirrorNode, pos: number, name: string): boolean {
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === name) return true;
  }
  return false;
}

/**
 * 全部を作者が打った、飾りの無い名前か。AI・不明の印や、打った時の違う印が混ざる名前、
 * ルビ・言及を含む名前、等幅の中の名前には、自動では付けない。
 */
function isPlainAuthorText(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  let ok = true;
  let count = 0;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isInline) return ok;
    const authorship = node.marks.find((m) => m.type.name === "authorship");
    const source: unknown = authorship?.attrs.source;
    count++;
    if (
      !node.isText ||
      (authorship && source !== "human") ||
      node.marks.some((m) => m.type.name === "code" || m.type.name === "tcy")
    ) {
      ok = false;
    }
    return false;
  });
  if (!ok || count <= 1) return ok;
  // 太字などで分かれていても、作者の印が同じなら一つの名前として扱う。
  const marks: unknown[] = [];
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline) {
      marks.push(node.marks.find((m) => m.type.name === "authorship") ?? null);
    }
  });
  return marks.every((mark) =>
    mark === null || marks[0] === null
      ? mark === marks[0]
      : (mark as { eq(other: unknown): boolean }).eq(marks[0]),
  );
}

function kanaAliases(entry: AutoRubyEntry): string[] {
  if (excludedAliasColumnUnreadable(entry.excludedAliases)) return [];
  const excluded = new Set(parseAliases(entry.excludedAliases));
  return [
    ...new Set(
      parseAliases(entry.aliases)
        .map((alias) => alias.trim())
        .filter((alias) => KANA_ONLY.test(alias) && !excluded.has(alias)),
    ),
  ];
}

/** その表記が、pos より前に名前として出ているか（ルビの親文字も数え、Beat の中は数えない）。 */
function appearsBefore(
  doc: ProseMirrorNode,
  pos: number,
  surface: string,
  match: (text: string) => CodexMatch[],
): boolean {
  const { text, flatPmPos } = flattenDocForCodex(doc);
  if (text.indexOf(surface) < 0) return false;
  return match(text).some(
    (m) =>
      flatPmPos[m.from]! < pos &&
      text.slice(m.from, m.to) === surface &&
      looksLikeName(surface, text[m.to]) &&
      !isInside(doc, flatPmPos[m.from]!, "sceneBeat"),
  );
}

/**
 * 打った範囲に、ルビを付けてよい初出の項目名があるか。
 *
 * caret は今のキャレットの位置。打っている途中（caret が数の時）は、次の字が入るまでと、
 * もっと長い登録名に育つ間は待つ。キャレットが離れた後（null）は待たない。
 */
export function findAutoRuby(
  doc: ProseMirrorNode,
  typed: TypedRange,
  caret: number | null,
  entries: readonly AutoRubyEntry[],
  shouldAsk: (entryId: string, surface: string) => boolean,
): AutoRubyResult | null {
  if (entries.length === 0 || !doc.type.schema.nodes.ruby) return null;
  const { match, surfaces } = matcherFor(entries);
  let found: AutoRubyResult | null = null;

  doc.nodesBetween(typed.from, typed.to, (block, blockPos) => {
    if (found) return false;
    if (block.type.name === "sceneBeat" || block.type.spec.code) return false;
    if (!block.isTextblock) return true;
    const { text, flatPmPos } = flattenDocForCodex(block);
    const start = blockPos + 1;
    for (const m of match(text)) {
      const from = start + flatPmPos[m.from]!;
      const to = start + flatPmPos[m.to - 1]! + 1;
      if (to <= typed.from || from >= typed.to) continue;
      const surface = text.slice(m.from, m.to);
      if (to - from !== surface.length) continue;
      if (KANA_ONLY.test(surface)) continue;
      if (!looksLikeName(surface, text[m.to])) continue;

      if (
        caret !== null &&
        caret >= from &&
        caret <= start + block.content.size
      ) {
        if (caret <= to) continue;
        const sofar = doc.textBetween(from, caret, "\n", "\uFFFC");
        if (
          surfaces.some(
            (other) => other.length > surface.length && other.startsWith(sofar),
          )
        ) {
          continue;
        }
      }

      if (!isPlainAuthorText(doc, from, to)) continue;

      const name = { from, to, surface };
      const reading = resolveReadingForSurface(surface, entries);
      let result: AutoRubyResult;
      if (reading) {
        if (normalizeReading(reading) === normalizeReading(surface)) continue;
        result = { kind: "apply", ...name, reading };
      } else {
        const entry = resolveUnsetReadingTargetForSurface(surface, entries);
        const aliases = entry ? kanaAliases(entry) : [];
        if (!entry || aliases.length === 0) continue;
        if (!shouldAsk(entry.id, surface)) continue;
        result = { kind: "ask", ...name, entryId: entry.id, aliases };
      }
      // 場面の全文を見るのは、ここまで残った名前だけ。
      if (appearsBefore(doc, from, surface, match)) continue;
      found = result;
      return false;
    }
    return false;
  });
  return found;
}

/** 読みを登録した後に付ける、場面の最初の名前。今も飾りの無い作者の字である時だけ返す。 */
export function findFirstName(
  doc: ProseMirrorNode,
  surface: string,
  entries: readonly AutoRubyEntry[],
): AutoRubyName | null {
  const { text, flatPmPos } = flattenDocForCodex(doc);
  const { match } = matcherFor(entries);
  for (const m of match(text)) {
    if (text.slice(m.from, m.to) !== surface) continue;
    if (!looksLikeName(surface, text[m.to])) continue;
    const from = flatPmPos[m.from]!;
    const to = flatPmPos[m.to - 1]! + 1;
    if (isInside(doc, from, "sceneBeat")) continue;
    return to - from === surface.length && isPlainAuthorText(doc, from, to)
      ? { from, to, surface }
      : null;
  }
  return null;
}
