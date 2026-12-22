export const PANEL_WINDOWS_STILL_OPEN = "PANEL_WINDOWS_STILL_OPEN";
export const PANEL_WINDOWS_STILL_OPEN_MESSAGE = `${PANEL_WINDOWS_STILL_OPEN}: could not close all panel windows before switching workspaces`;

export function isPanelWindowsStillOpenError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  return (
    typeof message === "string" &&
    (message === PANEL_WINDOWS_STILL_OPEN ||
      message.startsWith(`${PANEL_WINDOWS_STILL_OPEN}:`))
  );
}
