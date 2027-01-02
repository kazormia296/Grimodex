import { mergeAuthorship } from "./mergedAuthorship.js";

export type RubyAuthorshipSource = "human" | "ai" | "unknown";

/** 親文字の中で同じ印が続く区間。印の無い区間は attrs が null。length は UTF-16 の長さ。 */
export interface RubyAuthorshipRun {
  length: number;
  attrs: (Record<string, unknown> & { source: RubyAuthorshipSource }) | null;
}

/** 印が同じかを決める属性。どれかが違えば、後から付け直された別の印とみなす。 */
const IDENTITY_KEYS = [
  "source",
  "model",
  "timestamp",
  "chatMessageId",
  "traceId",
  "manualOverride",
] as const;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function identity(attrs: Record<string, unknown>, key: string): unknown {
  return key === "manualOverride" ? attrs[key] === true : (attrs[key] ?? null);
}

/** 二つの印が、出どころとして同じか。印なし（null）は印なしとだけ同じ。 */
export function sameAuthorship(
  a: Record<string, unknown> | null,
  b: Record<string, unknown> | null,
): boolean {
  if (!a || !b) return a === b;
  return IDENTITY_KEYS.every((key) => identity(a, key) === identity(b, key));
}

function parseRuns(stored: unknown): RubyAuthorshipRun[] | null {
  if (!Array.isArray(stored) || stored.length < 2) return null;
  const runs: RubyAuthorshipRun[] = [];
  for (const value of stored) {
    const run = asObject(value);
    const length = run?.length;
    if (typeof length !== "number" || !Number.isSafeInteger(length))
      return null;
    if (length <= 0) return null;
    if (run?.attrs === null) {
      runs.push({ length, attrs: null });
      continue;
    }
    const attrs = asObject(run?.attrs);
    const source = attrs?.source;
    if (source !== "human" && source !== "ai" && source !== "unknown") {
      return null;
    }
    runs.push({ length, attrs: { ...attrs, source } });
  }
  return runs;
}

/**
 * ルビが控えている、親文字の文字ごとの印（`baseAuthorship` 属性）を読む。使えない時は null で、
 * 呼び手はルビ自身の 1 つの印を親文字の全部に使う。
 *
 * 使うのは、長さの合計が親文字と同じで、控えをまとめた印がルビ自身の印と同じ時だけ。
 * 親文字の書き換え、「帰属を変更」、ほかの経路での印の付け外しの後は、控えが古くなっても
 * ここで外れるので、付け直した印を古い控えで上書きしない。
 */
export function readRubyAuthorship(
  base: string,
  stored: unknown,
  markAttrs: Record<string, unknown> | null,
): RubyAuthorshipRun[] | null {
  const runs = parseRuns(stored);
  if (!runs) return null;
  if (runs.reduce((sum, run) => sum + run.length, 0) !== base.length) {
    return null;
  }
  const merged = mergeAuthorship(runs.map((run) => run.attrs));
  return sameAuthorship(merged, markAttrs) ? runs : null;
}
