export const BLOCKING_CONFIRM_ATTRIBUTE = "data-blocking-confirm";

export const BLOCKING_CONFIRMS = [
  "snapshot-restore",
  "workspace-switch",
  "app-close",
  "data-delete",
] as const;

export type BlockingConfirm = (typeof BLOCKING_CONFIRMS)[number];

/**
 * 確認が見えている間だけ、印を数える。inert・hidden の祖先の中の印（見えない層の確認）は数えない。
 */
export function isBlockingConfirmOpen(): boolean {
  if (typeof document === "undefined") return false;
  for (const el of document.querySelectorAll(
    `[${BLOCKING_CONFIRM_ATTRIBUTE}]`,
  )) {
    if (el.closest("[inert], [hidden]") !== null) continue;
    if (el.checkVisibility?.({ visibilityProperty: true }) === false) continue;
    return true;
  }
  return false;
}
