import { isAppCommandAvailable } from "@/features/commands/appCommandRegistry";
import type { CommandContext } from "@/features/commands/commandContext";
import {
  PANEL_COMMANDS,
  getStoredOverrides,
  matchesBinding,
} from "@/features/settings/keybindings";

/** overlay の開閉以外で、後段（パネル・設定・分割）が扱う命令の id。 */
const LATER_STEP_COMMAND_IDS: ReadonlySet<string> = new Set([
  ...PANEL_COMMANDS.map((c) => c.id),
  "openSettings",
  "splitVertical",
  "splitHorizontal",
]);

const OVERLAY_COMMAND_IDS = [
  "toggleLeftOverlay",
  "toggleRightOverlay",
] as const;
export type OverlayCommandId = (typeof OVERLAY_COMMAND_IDS)[number];

/**
 * 今の入力に一致し、開閉できる overlay を選ぶ。同じキーに複数一致する時は、
 * 保存された割り当てを既定より優先する。開閉できない overlay は候補に入れない。
 */
function pickOverlayCommand(
  event: KeyboardEvent,
  merged: Record<string, string>,
  ctx: CommandContext,
  mac: boolean,
): OverlayCommandId | null {
  const stored = getStoredOverrides();
  const candidates = OVERLAY_COMMAND_IDS.filter(
    (id) =>
      matchesBinding(event, merged[id] ?? "", mac) &&
      isAppCommandAvailable(id, ctx),
  );
  return (
    candidates.find((id) => Object.hasOwn(stored, id)) ?? candidates[0] ?? null
  );
}

/** 保存された割り当てのうち、後段の命令が今の入力に一致するものがあるか。 */
function hasStoredLaterStepMatch(event: KeyboardEvent, mac: boolean): boolean {
  const stored = getStoredOverrides();
  return Object.keys(stored).some(
    (id) =>
      LATER_STEP_COMMAND_IDS.has(id) &&
      matchesBinding(event, stored[id] ?? "", mac),
  );
}

/**
 * この入力で開閉する overlay の id。null なら overlay は何もせず、後段の照合へ進む。
 * 保存されていない overlay の既定キーは、同じキーに保存された後段の命令に譲る。
 * overlay へ保存された割り当ては、同じキーでも overlay が勝つ。
 * 開閉できない（空・phone）overlay も null を返す。
 */
export function overlayCommandForKey(
  event: KeyboardEvent,
  merged: Record<string, string>,
  ctx: CommandContext,
  mac: boolean,
): OverlayCommandId | null {
  const id = pickOverlayCommand(event, merged, ctx, mac);
  if (id === null) return null;
  const overlayAssigned = Object.hasOwn(getStoredOverrides(), id);
  if (!overlayAssigned && hasStoredLaterStepMatch(event, mac)) return null;
  return id;
}
