import { summaryPlain } from "@/../electron/shared/summaryDocument";

export function summaryLF(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

// 表示済みの文字列だけを比べる。null は継承、undefined は未確定。
export function sameSummaryText(
  base: string | null | undefined,
  text: string | null,
): boolean {
  if (base == null || text === null) return base === text;
  return summaryLF(base) === summaryLF(text);
}

// 入力やプレビューは既に平文。保存値だけを文書として解釈する。
export function phaseSummaryText(stored: string | null): string | null {
  return stored === null ? null : summaryLF(summaryPlain(stored));
}
