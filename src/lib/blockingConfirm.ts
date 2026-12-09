export const BLOCKING_CONFIRM_ATTRIBUTE = "data-blocking-confirm";

export const BLOCKING_CONFIRMS = [
  "snapshot-restore",
  "workspace-switch",
  "app-close",
  "data-delete",
] as const;

export type BlockingConfirm = (typeof BLOCKING_CONFIRMS)[number];

export function isBlockingConfirmOpen(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector(`[${BLOCKING_CONFIRM_ATTRIBUTE}]`) !== null
  );
}
