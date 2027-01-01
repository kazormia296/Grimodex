import { useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";

import type { RuntimeCapabilities } from "@/runtime/runtimeCapabilities";
import {
  isAppCommandAvailable,
  matchesFixedKey,
  runAppCommand,
} from "@/features/commands/appCommandRegistry";
import {
  registerCommandContext,
  type CommandContext,
} from "@/features/commands/commandContext";
import {
  PANEL_COMMANDS,
  getMergedBindings,
  getStoredOverrides,
  matchesBinding,
} from "@/features/settings/keybindings";
import { handleEditorTabSwitchKeydown } from "@/features/editor/tabSwitchKeybinding";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { historyFailureMessage } from "@/features/history/historyFailureMessage";
import { isBlockingConfirmOpen } from "@/lib/blockingConfirm";
import { isMac } from "@/lib/platform";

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
type OverlayCommandId = (typeof OVERLAY_COMMAND_IDS)[number];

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

interface GlobalCommandHostProps {
  phoneWorkspace: boolean;
  runtimeCapabilities: RuntimeCapabilities;
  onToggleExport: () => void;
  onOpenSettings: () => void;
}

/**
 * 全体に効くキーの host。どのキーがどのコマンドかを決め（照合の優先順、固定キー、
 * defaultPrevented、phone で preventDefault するか）、動作は registry の run に任せる。
 */
export function GlobalCommandHost({
  phoneWorkspace,
  runtimeCapabilities,
  onToggleExport,
  onOpenSettings,
}: GlobalCommandHostProps) {
  const genericProjectTransfer = runtimeCapabilities.genericProjectTransfer;
  const ctx = useMemo<CommandContext>(
    () => ({
      phoneWorkspace,
      runtimeCapabilities: { genericProjectTransfer },
      onToggleExport,
      onOpenSettings,
    }),
    [phoneWorkspace, genericProjectTransfer, onToggleExport, onOpenSettings],
  );

  // キー以外の呼び出し元（agent 等）が同じ文脈で run できるように登録する。
  useEffect(() => registerCommandContext(ctx), [ctx]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const merged = getMergedBindings();
      const mac = isMac();

      // オーバーレイの開閉。layout を変えない（揮発の状態だけ）ので、
      // 静止待ちの guard より前に処理する。phone 幅と空の overlay では何もしない。
      const overlayCommandId = pickOverlayCommand(event, merged, ctx, mac);
      if (overlayCommandId !== null) {
        // 保存された割り当てが無い overlay の既定キーは、同じキーに保存された後段の命令に譲る。
        // overlay へ保存された割り当ては、同じキーでも overlay が勝つ。
        // 開閉できない（空・phone）時は何もせず、残りの照合へ進む。
        const overlayAssigned = Object.hasOwn(
          getStoredOverrides(),
          overlayCommandId,
        );
        const yieldsToStored =
          !overlayAssigned && hasStoredLaterStepMatch(event, mac);
        if (!yieldsToStored && isAppCommandAvailable(overlayCommandId, ctx)) {
          event.preventDefault();
          runAppCommand(overlayCommandId, ctx);
          return;
        }
      }

      if (!canScheduleQuiescenceMutation()) return;
      if (
        isAppCommandAvailable("toggleExport", ctx) &&
        matchesFixedKey("toggleExport", event)
      ) {
        event.preventDefault();
        runAppCommand("toggleExport", ctx);
        return;
      }

      if (matchesFixedKey("searchWorkspace", event)) {
        if (event.defaultPrevented) return;
        event.preventDefault();
        runAppCommand("searchWorkspace", ctx);
        return;
      }

      for (const panelCommand of PANEL_COMMANDS) {
        if (!matchesBinding(event, merged[panelCommand.id] ?? "", mac)) {
          continue;
        }
        event.preventDefault();
        runAppCommand(panelCommand.id, ctx);
        return;
      }

      if (matchesBinding(event, merged.openSettings ?? "", mac)) {
        event.preventDefault();
        runAppCommand("openSettings", ctx);
        return;
      }

      const splitCommandId = matchesBinding(
        event,
        merged.splitVertical ?? "",
        mac,
      )
        ? "splitVertical"
        : matchesBinding(event, merged.splitHorizontal ?? "", mac)
          ? "splitHorizontal"
          : null;
      if (!splitCommandId || isBlockingConfirmOpen()) return;
      // phone でも consume する（run 側で phone は何もしない）。
      event.preventDefault();
      runAppCommand(splitCommandId, ctx);
    },
    [ctx],
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  useEffect(() => {
    function onUndoRedo(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const activeElement = document.activeElement as HTMLElement | null;
      if (activeElement) {
        const tag = activeElement.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (activeElement.isContentEditable) return;
        if (activeElement.closest('.ProseMirror, [contenteditable="true"]')) {
          return;
        }
      }

      if ((!event.ctrlKey && !event.metaKey) || isBlockingConfirmOpen()) return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        void useGlobalHistoryStore
          .getState()
          .undo()
          .catch((error: unknown) => {
            toast.error(historyFailureMessage("undo", error));
          });
        return;
      }
      if ((key === "z" && event.shiftKey) || key === "y") {
        event.preventDefault();
        void useGlobalHistoryStore
          .getState()
          .redo()
          .catch((error: unknown) => {
            toast.error(historyFailureMessage("redo", error));
          });
      }
    }

    window.addEventListener("keydown", onUndoRedo);
    return () => window.removeEventListener("keydown", onUndoRedo);
  }, []);

  useEffect(() => {
    function onTabSwitch(event: KeyboardEvent) {
      if (!canScheduleQuiescenceMutation() || isBlockingConfirmOpen()) return;
      handleEditorTabSwitchKeydown(event, phoneWorkspace);
    }

    window.addEventListener("keydown", onTabSwitch);
    return () => window.removeEventListener("keydown", onTabSwitch);
  }, [phoneWorkspace]);

  return null;
}
