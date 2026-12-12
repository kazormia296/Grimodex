import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { summaryLF } from "../summaryUnchanged";

// 入力やプレビューは既に平文。保存値だけを文書として解釈する。
export function phaseSummaryText(stored: string | null): string | null {
  return stored === null ? null : summaryLF(summaryPlain(stored));
}
