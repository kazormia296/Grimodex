import type { AuthorshipSource } from "./AuthorshipMark";

/**
 * まとめる範囲（ルビの親文字など、一つの印にする文字の並び）の出どころを決める。
 *
 * 規則: AI の文字が一つでもあれば AI。AI が無く不明があれば不明。どちらも無ければ人。
 * 返すのは、決まった出どころの最初の文字の印で、属性（model・chatMessageId など）を
 * そのまま全部持つ。人の印が無ければ null（印なし）。
 *
 * 入力は文字ごとの印の並び（印の無い文字は null）。返す印は入力の印と同じ物なので、
 * 読むだけにする（変える時は複製する）。
 */
export function mergeAuthorship<
  T extends { readonly source: AuthorshipSource },
>(chars: readonly (T | null)[]): Readonly<T> | null {
  const sources = new Set(chars.map((c) => c?.source));
  const chosen: AuthorshipSource = sources.has("ai")
    ? "ai"
    : sources.has("unknown")
      ? "unknown"
      : "human";
  return chars.find((c): c is T => c?.source === chosen) ?? null;
}
