// src/features/codex/summaryUnchanged.ts（新規。Base と Phase の 2 本で**逐語同一**。一字も変えない）
import { summaryPlain } from "@/../electron/shared/summaryDocument";

/** 改行は LF にそろえる（CRLF／CR の平文と LF の入力を同じ文として扱う）。 */
export function summaryLF(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * 保存側（文書形か平文）の概要が、入力の平文（LF）と同じ文か。
 * 文書として読むのは保存側だけ。入力は常に平文として扱う（文書形に見えても解釈しない）。
 */
export function storedSummaryEquals(
  stored: string | null | undefined,
  input: string | null | undefined,
): boolean {
  return summaryLF(summaryPlain(stored ?? "")) === summaryLF(input ?? "");
}

type WithSkippedKeys = { __skippedKeys?: readonly string[] };

/** 書かずに外したキー。行の写しや IPC に混ざらないよう、列挙されない属性にする（`writtenVersion.ts` と同じ要領）。 */
export function attachSkippedKeys<T extends object>(
  row: T,
  keys: readonly string[],
): T {
  if (keys.length > 0) {
    Object.defineProperty(row, "__skippedKeys", {
      value: keys,
      configurable: true,
      enumerable: false,
    });
  }
  return row;
}

export function skippedKeysOf(row: object): readonly string[] {
  return (row as WithSkippedKeys).__skippedKeys ?? [];
}

/** `data` のキーがすべて外れた＝書かなかった。 */
export function wroteNothing(data: object, row: object): boolean {
  const skipped = skippedKeysOf(row);
  const keys = Object.keys(data).filter(
    (key) => (data as Record<string, unknown>)[key] !== undefined,
  );
  return keys.length > 0 && keys.every((key) => skipped.includes(key));
}
