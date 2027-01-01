// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { runAppCommand } from "@/features/commands/appCommandRegistry";
import { useTabStore } from "@/features/editor/tabStore";
import { useLayoutStore } from "@/features/layout/layoutStore";
import {
  buildDefaultLayoutState,
  getOverlays,
} from "@/features/layout/layoutStateUtils";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { getMergedBindings } from "@/features/settings/keybindings";
import { resolveRuntimeCapabilities } from "@/runtime/runtimeCapabilities";
import { GlobalCommandHost } from "./GlobalCommandHost";

// 実際の実行は残す。呼ばれた命令の id を見るために、呼び出しだけ記録する。
vi.mock("@/features/commands/appCommandRegistry", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/commands/appCommandRegistry")
    >();
  return { ...actual, runAppCommand: vi.fn(actual.runAppCommand) };
});

afterEach(() => {
  cleanup();
  vi.mocked(runAppCommand).mockClear();
  useTabStore.setState({ secondaryGroupOpen: false });
});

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
  "保存済みの「設定を開く」の割り当て Ctrl+Alt+%s が働く（%s、配置あり: %s）",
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

it("overlay に既定と同じキーを保存したら、overlay が勝つ（設定は開かない）", () => {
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

it("既定キーの overlay は、保存されたパネルの割り当てに譲る（配置あり）", () => {
  const open = mount({ focusTimeline: "Mod+Alt+[" }, true);
  fireEvent.keyDown(window, {
    ctrlKey: true,
    altKey: true,
    key: "[",
    code: "BracketLeft",
  });
  expect(open).toHaveBeenCalledTimes(0);
  expect(useLayoutStore.getState().openOverlay).toBeNull();
  expect(runAppCommand).toHaveBeenCalledWith(
    "focusTimeline",
    expect.anything(),
  );
  expect(runAppCommand).not.toHaveBeenCalledWith(
    "toggleLeftOverlay",
    expect.anything(),
  );
});

it("既定キーの overlay は、保存された分割の割り当てに譲る（配置あり）", () => {
  useTabStore.setState({ secondaryGroupOpen: false });
  const open = mount({ splitVertical: "Mod+Alt+[" }, true);
  fireEvent.keyDown(window, {
    ctrlKey: true,
    altKey: true,
    key: "[",
    code: "BracketLeft",
  });
  expect(open).toHaveBeenCalledTimes(0);
  expect(useLayoutStore.getState().openOverlay).toBeNull();
  expect(useTabStore.getState().secondaryGroupOpen).toBe(true);
});

it("overlay と別の命令を保存して同じキーにしたら、overlay が勝つ（パネルは動かない）", () => {
  const open = mount(
    { toggleLeftOverlay: "Mod+Alt+[", focusTimeline: "Mod+Alt+[" },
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
  expect(runAppCommand).toHaveBeenCalledWith(
    "toggleLeftOverlay",
    expect.anything(),
  );
  expect(runAppCommand).not.toHaveBeenCalledWith(
    "focusTimeline",
    expect.anything(),
  );
});

function emptyLeftOverlay() {
  const { layout } = useLayoutStore.getState();
  useLayoutStore.setState({
    layout: {
      ...layout,
      overlays: { left: { panel: null }, right: getOverlays(layout).right },
    },
  });
}

it("同じキーに左の既定と右の保存があれば、保存された右が勝つ", () => {
  const open = mount({ toggleRightOverlay: "Mod+Alt+[" }, true);
  fireEvent.keyDown(window, {
    ctrlKey: true,
    altKey: true,
    key: "[",
    code: "BracketLeft",
  });
  expect(open).toHaveBeenCalledTimes(0);
  expect(useLayoutStore.getState().openOverlay).toBe("right");
  expect(runAppCommand).toHaveBeenCalledWith(
    "toggleRightOverlay",
    expect.anything(),
  );
});

it("開閉できない左が保存された割り当てでも、開ける右の既定が開く", () => {
  mount({ toggleLeftOverlay: "Mod+Alt+]" }, true);
  emptyLeftOverlay();
  fireEvent.keyDown(window, {
    ctrlKey: true,
    altKey: true,
    key: "]",
    code: "BracketRight",
  });
  expect(useLayoutStore.getState().openOverlay).toBe("right");
});

it("開閉できない左の既定キーでも、同じキーに保存された右が開く", () => {
  mount({ toggleRightOverlay: "Mod+Alt+[" }, true);
  emptyLeftOverlay();
  fireEvent.keyDown(window, {
    ctrlKey: true,
    altKey: true,
    key: "[",
    code: "BracketLeft",
  });
  expect(useLayoutStore.getState().openOverlay).toBe("right");
});
