import { summaryPlain } from "@/../electron/shared/summaryDocument";

export function summaryLF(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

// 入力やプレビューは既に平文。保存値だけを文書として解釈する。
export function phaseSummaryText(stored: string | null): string | null {
  return stored === null ? null : summaryLF(summaryPlain(stored));
}
