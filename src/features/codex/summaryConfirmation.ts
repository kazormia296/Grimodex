/** 書込み後の読み直しで保存値を確認できなかった概要。行の写しや IPC には含めない。 */
type WithSummaryConfirmation = { __summaryUnconfirmed?: boolean };

export function markSummaryUnconfirmed(row: object): void {
  Object.defineProperty(row, "__summaryUnconfirmed", {
    value: true,
    configurable: true,
    enumerable: false,
  });
}

export function isSummaryUnconfirmed(row: object): boolean {
  return (row as WithSummaryConfirmation).__summaryUnconfirmed === true;
}
