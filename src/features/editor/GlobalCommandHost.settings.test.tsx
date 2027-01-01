// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { buildDefaultLayoutState } from "@/features/layout/layoutStateUtils";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { getMergedBindings } from "@/features/settings/keybindings";
import { resolveRuntimeCapabilities } from "@/runtime/runtimeCapabilities";
import { GlobalCommandHost } from "./GlobalCommandHost";

afterEach(cleanup);

function mount(overrides: Record<string, string>, populated = false) {
  useSettingsStore.getState().applyHydration({
    projectId: "sample",
    layers: {
      legacy: {},
      project: {},
      global: { "keys.bindings": JSON.stringify(overrides) },
    },
  });
  const layout = buildDefaultLayoutState();
  if (populated) {
    layout.overlays = { left: { panel: "scenes" }, right: { panel: "chat" } };
  }
  useLayoutStore.setState({ layout, openOverlay: null });
  const open = vi.fn();
  render(
    <GlobalCommandHost
      phoneWorkspace={false}
      runtimeCapabilities={resolveRuntimeCapabilities("electron")}
      onOpenSettings={open}
      onToggleExport={() => {}}
    />,
  );
  return open;
}

it.each([
  ["[", "BracketLeft", false],
  ["]", "BracketRight", false],
  [",", "Comma", false],
  ["[", "BracketLeft", true],
  ["]", "BracketRight", true],
] as const)(
  "v2.0.10 で設定を開く操作に割り当てた Ctrl+Alt+%s が働く（%s、配置あり: %s）",
  (key, code, populated) => {
    const binding = `Mod+Alt+${key}`;
    const open = mount({ openSettings: binding }, populated);
    expect(getMergedBindings().openSettings).toBe(binding);
    fireEvent.keyDown(window, { ctrlKey: true, altKey: true, key, code });
    expect(open).toHaveBeenCalledTimes(1);
    expect(useLayoutStore.getState().openOverlay).toBeNull();
  },
);

it.each([false, true])(
  "設定の既定キーを左に割り当てたときは、空の場合だけ設定を開く（配置あり: %s）",
  (populated) => {
    const open = mount({ toggleLeftOverlay: "Mod+Alt+," }, populated);
    fireEvent.keyDown(window, {
      ctrlKey: true,
      altKey: true,
      key: ",",
      code: "Comma",
    });
    expect(open).toHaveBeenCalledTimes(populated ? 0 : 1);
    expect(useLayoutStore.getState().openOverlay).toBe(
      populated ? "left" : null,
    );
  },
);

it("オーバーレイへ既定と同じキーを利用者が明示したら、オーバーレイが勝つ（設定は開かない）", () => {
  const open = mount(
    { openSettings: "Mod+Alt+[", toggleLeftOverlay: "Mod+Alt+[" },
    true,
  );
  fireEvent.keyDown(window, {
    ctrlKey: true,
    altKey: true,
    key: "[",
    code: "BracketLeft",
  });
  expect(open).toHaveBeenCalledTimes(0);
  expect(useLayoutStore.getState().openOverlay).toBe("left");
});
