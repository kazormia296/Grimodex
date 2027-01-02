// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getUiStateTool } from "@/features/chat/agent/appHelpTools";
import * as treeApi from "@/features/tree/api";
import { useLicenseStore } from "@/features/license/store";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { buildDefaultLayoutState } from "@/features/layout/layoutStateUtils";
import { useCompactNavigationStore } from "@/features/layout/adaptive/compactNavigationStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { TreeNodeData } from "@/features/tree/types";
import { readUiState } from "./uiState";

const SECRET = "SECRET-BODY-OR-KEY-31c9";
const INITIAL_LICENSE = useLicenseStore.getState();

/** get_ui_state が返してよいトップレベルの項目（allowlist）。増やすときはこの表を意識的に変える。 */
const ALLOWED_KEYS = [
  "activeScene",
  "focusedPanel",
  "isPanelWindow",
  "isPhoneWidth",
  "layoutLocked",
  "layoutPreset",
  "maximizedPanel",
  "openOverlay",
  "openPanels",
  "phoneSurface",
  "settings",
  "viewportProfile",
];

function sceneNode(id: string, title: string): TreeNodeData {
  return {
    id,
    projectId: "p1",
    parentId: null,
    nodeType: "scene",
    title,
    synopsis: SECRET,
    intent: SECRET,
    sortOrder: "a0",
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    content: SECRET,
  } as unknown as TreeNodeData;
}

beforeEach(() => {
  document.body.innerHTML = "";
  useLicenseStore.setState(INITIAL_LICENSE, true);
  useLayoutStore.setState({
    layout: buildDefaultLayoutState({ allInactive: true }),
    activePresetId: null,
    customPresets: [],
    maximizedPanelId: null,
    openOverlay: null,
    layoutLocked: false,
  });
  useTreeStore.setState({ nodes: [], activeSceneId: "" });
  useCompactNavigationStore.getState().reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
});

describe("readUiState — allowlist", () => {
  it("返す項目は allowlist のものだけ（秘密を入れた store でも漏れない）", () => {
    useSettingsStore.setState({
      cache: {
        "ai.apiKey": SECRET,
        "ai.endpoint": SECRET,
        "ai.provider": SECRET,
      },
    });
    useTreeStore.setState({
      nodes: [sceneNode("s1", "第一章")],
      activeSceneId: "s1",
      projectId: "p1",
    });
    document.body.innerHTML = `<div data-viewport-profile="wide"><div data-settings-category="ai"></div></div>`;

    const state = readUiState(document);
    expect(Object.keys(state).sort()).toEqual(ALLOWED_KEYS);
    expect(Object.keys(state.settings).sort()).toEqual(["category", "open"]);
    expect(state.activeScene).toEqual({ id: "s1", title: "第一章" });
    expect(Object.keys(state.activeScene!).sort()).toEqual(["id", "title"]);
    expect(JSON.stringify(state)).not.toContain(SECRET);
  });

  it.each(["hidden", "unknown", "suppress", "mentioned", "always", null])(
    "ノートの activeScene は %s の可視性に従う",
    (contextMode) => {
      useTreeStore.setState({
        nodes: [{ ...sceneNode("n", "題"), nodeType: "note", contextMode }],
        activeSceneId: "n",
      });
      expect(readUiState().activeScene).toEqual(
        contextMode === "hidden" ||
          contextMode === "unknown" ||
          contextMode === "suppress"
          ? null
          : { id: "n", title: "題" },
      );
    },
  );

  it.each([
    ["suppress", "always", false],
    ["always", "suppress", false],
    ["always", "always", true],
  ] as const)(
    "get_ui_state は画面が %s、保存が %s のノートの題を制限する",
    async (contextMode, savedMode, visible) => {
      const node = {
        ...sceneNode("n", "資料の題"),
        nodeType: "note",
        contextMode,
      } as const;
      useTreeStore.setState({ nodes: [node], activeSceneId: node.id });
      vi.spyOn(treeApi, "getNode").mockResolvedValue({
        ...node,
        contextMode: savedMode,
      } as treeApi.TreeNode);
      const result = await getUiStateTool();
      expect(result.content).toMatchObject({
        activeScene: visible ? { id: node.id, title: node.title } : null,
      });
      if (!visible) expect(JSON.stringify(result)).not.toContain(node.title);
    },
  );

  it("シーンが無いとき activeScene は null", () => {
    expect(readUiState(document).activeScene).toBeNull();
  });
});

describe("readUiState — レイアウト", () => {
  it("開いているパネルと適用中のプリセットを返す", () => {
    useLayoutStore.getState().showPanel("chat");
    useLayoutStore.setState({ activePresetId: "builtin:plan" });
    const state = readUiState(document);
    expect(state.openPanels?.map((panel) => panel.id)).toContain("chat");
    expect(state.openPanels?.map((panel) => panel.id)).not.toContain("scenes");
    expect(state.layoutPreset).toEqual({
      id: "builtin:plan",
      name: "Plan",
      builtin: true,
    });
  });

  it("ユーザー定義のプリセットは名前を返す", () => {
    useLayoutStore.setState({
      activePresetId: "custom-1",
      customPresets: [
        {
          id: "custom-1",
          name: "夜の執筆",
          state: buildDefaultLayoutState({ allInactive: true }),
        },
      ],
    });
    expect(readUiState(document).layoutPreset).toEqual({
      id: "custom-1",
      name: "夜の執筆",
      builtin: false,
    });
  });
});

describe("readUiState — DOM の印", () => {
  it("印が無いときは推測せず null（不明）で返す", () => {
    const state = readUiState(document);
    expect(state.viewportProfile).toBeNull();
    expect(state.isPhoneWidth).toBeNull();
    expect(state.settings).toEqual({ open: null, category: null });
    expect(state.focusedPanel).toBeNull();
  });

  it("document が無い環境でも落ちない", () => {
    const state = readUiState(null);
    expect(state.viewportProfile).toBeNull();
    expect(state.settings.open).toBeNull();
  });

  it("Settings の開閉とカテゴリを読む。一覧に無いカテゴリは About として返す", () => {
    document.body.innerHTML = `<div data-viewport-profile="wide"></div>`;
    expect(readUiState(document).settings).toEqual({
      open: false,
      category: null,
    });
    document.body.innerHTML = `<div data-viewport-profile="wide"><div data-settings-category="keys"></div></div>`;
    expect(readUiState(document).settings).toEqual({
      open: true,
      category: "keys",
    });
    document.body.innerHTML = `<div data-viewport-profile="wide"><div data-settings-category="bogus"></div></div>`;
    expect(readUiState(document).settings).toEqual({
      open: true,
      category: "about",
    });
  });

  it("お礼のタブの状態は About と同じで、認証記録の有無で変わらない", async () => {
    const stateFor = async (category: string, hasPriorActivation: boolean) => {
      useLicenseStore.setState({
        licensingEnabled: false,
        status: "disabled",
        hasPriorActivation,
      });
      document.body.innerHTML = `<div data-viewport-profile="wide"><div data-settings-category="${category}"></div></div>`;
      return (await getUiStateTool()).content;
    };
    const thanks = await stateFor("license", true);
    expect(thanks).toMatchObject({
      settings: { open: true, category: "about" },
    });
    expect(thanks).toEqual(await stateFor("about", true));
    expect(thanks).toEqual(await stateFor("about", false));
  });

  it("licensing が有効なときの License タブは license として返す", () => {
    useLicenseStore.setState({ licensingEnabled: true });
    document.body.innerHTML = `<div data-viewport-profile="wide"><div data-settings-category="license"></div></div>`;
    expect(readUiState(document).settings).toEqual({
      open: true,
      category: "license",
    });
  });

  it("phone 幅では配置ではなく表示中の画面を返す", () => {
    useLayoutStore.getState().showPanel("chat");
    useCompactNavigationStore.getState().openSurface("scenes");
    document.body.innerHTML = `<div data-viewport-profile="phone" data-mobile-workspace="true"></div>`;
    const state = readUiState(document);
    expect(state.viewportProfile).toBe("phone");
    expect(state.isPhoneWidth).toBe(true);
    expect(state.phoneSurface).toBe("scenes");
    expect(state.openPanels).toBeNull();

    document.body.innerHTML = `<div data-viewport-profile="compact"></div>`;
    const compact = readUiState(document);
    expect(compact.isPhoneWidth).toBe(false);
    expect(compact.phoneSurface).toBeNull();
    expect(compact.openPanels).not.toBeNull();
  });

  it("フォーカスがあるパネルを読む（未知のパネル ID は採らない）", () => {
    document.body.innerHTML = `
      <div data-viewport-profile="wide">
        <section data-slot-panel="chat"><input id="in-chat" /></section>
        <section data-slot-panel="not-a-panel"><input id="in-bogus" /></section>
        <div class="ProseMirror" tabindex="0" id="in-editor"></div>
      </div>`;
    document.getElementById("in-chat")!.focus();
    expect(readUiState(document).focusedPanel).toEqual({
      id: "chat",
      title: "チャット",
    });
    document.getElementById("in-bogus")!.focus();
    expect(readUiState(document).focusedPanel).toBeNull();
    document.getElementById("in-editor")!.focus();
    expect(readUiState(document).focusedPanel?.id).toBe("editor");
  });

  it("ダイアログの中の ProseMirror はエディタにフォーカスがあるとは数えない", () => {
    document.body.innerHTML = `
      <div data-viewport-profile="wide">
        <div role="dialog"><div class="ProseMirror" tabindex="0" id="in-dialog"></div></div>
      </div>`;
    document.getElementById("in-dialog")!.focus();
    expect(readUiState(document).focusedPanel).toBeNull();
  });

  it("slot のパネルの中の ProseMirror は、そのパネルとして返す（editor にしない）", () => {
    document.body.innerHTML = `
      <div data-viewport-profile="wide">
        <section data-slot-panel="codex"><div class="ProseMirror" tabindex="0" id="in-codex"></div></section>
      </div>`;
    document.getElementById("in-codex")!.focus();
    expect(readUiState(document).focusedPanel?.id).toBe("codex");
  });
});

describe("readUiState — パネルの別ウィンドウ", () => {
  it("別ウィンドウでは主画面の配置・Settings を断定せず null で返す", () => {
    useLayoutStore.getState().showPanel("chat");
    useLayoutStore.setState({
      activePresetId: "builtin:plan",
      layoutLocked: true,
    });
    window.history.replaceState({}, "", "/?window=panel&panel=chat");
    document.body.innerHTML = `<div data-viewport-profile="wide"></div>`;
    const state = readUiState(document);
    expect(state.isPanelWindow).toBe(true);
    expect(state.openPanels).toBeNull();
    expect(state.layoutPreset).toBeNull();
    expect(state.maximizedPanel).toBeNull();
    expect(state.openOverlay).toBeNull();
    expect(state.layoutLocked).toBeNull();
    expect(state.settings.open).toBeNull();
  });

  it("主画面では isPanelWindow が false", () => {
    expect(readUiState(document).isPanelWindow).toBe(false);
  });
});
