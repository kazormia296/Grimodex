// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createElement } from "react";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { toast } from "sonner";
import * as treeApi from "@/features/tree/api";

import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCursorSettingsStore } from "./cursorSettingsStore";
import { useEditorStore } from "./editorStore";
import { useTabStore } from "./tabStore";
import { SceneMetaChipRow } from "./SceneMetaChipRow";
import { ScenePropertyGrid } from "./sceneMeta/ScenePropertyGrid";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, opts?: unknown) =>
      opts && typeof opts === "object" && "count" in opts
        ? `${k}:${(opts as { count: number }).count}`
        : k,
    i18n: { language: "ja" },
  }),
}));

vi.mock("motion/react", () => ({
  motion: new Proxy(
    {},
    {
      get:
        (_target, tag: string) =>
        ({
          initial: _i,
          animate: _a,
          transition: _t,
          exit: _e,
          ...rest
        }: Record<string, unknown>) =>
          createElement(tag, rest as object),
    },
  ),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  useReducedMotion: () => false,
}));

const settingsSetSpy = vi.fn();

function stubPanelOpen(open: boolean) {
  useSettingsStore.setState({
    getBoolean: (key: string, def: boolean) =>
      key === "editor.sceneMetaPanelOpen" ? open : def,
    set: settingsSetSpy,
  } as never);
}

function seedScene(overrides: Partial<TreeNodeData> = {}) {
  const node = {
    id: "s1",
    nodeType: "scene",
    projectId: "p1",
    title: "シーン",
    povCharacterId: "c1",
    locationId: "l1",
    synopsis: "千早が帰還する。",
    ...overrides,
  } as TreeNodeData;
  useTreeStore.setState({
    nodes: [node],
    activeSceneId: "s1",
  } as never);
}

beforeEach(() => {
  settingsSetSpy.mockClear();
  stubPanelOpen(false);
  useCursorSettingsStore.setState({ focusMode: false, zenMode: false });
  useEditorStore.setState({ editor: null } as never);
  useTabStore.setState({
    tabs: [{ nodeId: "s1", contentType: "scene", isPreview: false }],
    activeTabId: "s1",
    secondaryTabs: [],
    secondaryActiveTabId: null,
    secondaryGroupOpen: false,
    activeGroupIndex: 0,
  });
  useCodexStore.setState({
    entries: [
      { id: "c1", name: "千早", type: "character" },
      { id: "c2", name: "累", type: "character" },
      { id: "l1", name: "廃社", type: "location" },
      { id: "l2", name: "駅", type: "location" },
    ],
  } as never);
  seedScene();
});

describe("SceneMetaChipRow の表示条件", () => {
  it("パネルが閉じているシーンで表示される", () => {
    render(<SceneMetaChipRow />);
    expect(screen.getByTestId("scene-meta-chip-row")).toHaveClass(
      "glass-editor-chrome",
    );
    expect(screen.getByTestId("scene-meta-chip-row")).toHaveAttribute(
      "data-editor-tool-surface",
    );
    expect(screen.getByText("千早")).toBeTruthy();
    expect(screen.getByText("廃社")).toBeTruthy();
    expect(screen.getByText("千早が帰還する。")).toBeTruthy();
  });

  it("あらすじピルは背景を透過するクローム面を使う", () => {
    render(<SceneMetaChipRow />);
    expect(screen.getByText("千早が帰還する。").closest("button")).toHaveClass(
      "editor-background-glass",
    );
  });

  it("パネルが開いていると出ない", () => {
    stubPanelOpen(true);
    render(<SceneMetaChipRow />);
    expect(screen.queryByTestId("scene-meta-chip-row")).toBeNull();
  });

  it("フォーカスモード中も表示される (本文減光のみがフォーカスモードの効果)", () => {
    useCursorSettingsStore.setState({ focusMode: true });
    render(<SceneMetaChipRow />);
    expect(screen.getByTestId("scene-meta-chip-row")).toBeTruthy();
  });

  it("Zenモード中は本文専用表示のため出ない", () => {
    useCursorSettingsStore.setState({ zenMode: true });
    render(<SceneMetaChipRow />);
    expect(screen.queryByTestId("scene-meta-chip-row")).toBeNull();
  });

  it("scene 以外のノードでは出ない", () => {
    seedScene({ nodeType: "note" } as Partial<TreeNodeData>);
    render(<SceneMetaChipRow />);
    expect(screen.queryByTestId("scene-meta-chip-row")).toBeNull();
  });

  it("groupIndex 指定時: そのグループのアクティブタブがアクティブシーンのときだけ出る", () => {
    useTabStore.setState({
      activeTabId: "s1",
      secondaryTabs: [
        { nodeId: "other", contentType: "scene", isPreview: false },
      ],
      secondaryActiveTabId: "other",
      secondaryGroupOpen: true,
      activeGroupIndex: 0,
    });
    const { unmount } = render(<SceneMetaChipRow groupIndex={0} />);
    expect(screen.getByTestId("scene-meta-chip-row")).toBeTruthy();
    unmount();

    render(<SceneMetaChipRow groupIndex={1} />);
    expect(screen.queryByTestId("scene-meta-chip-row")).toBeNull();
  });

  it("groupIndex 指定時: アクティブシーンを右で開くと右にだけ出る", () => {
    useTabStore.setState({
      tabs: [{ nodeId: "other", contentType: "scene", isPreview: false }],
      activeTabId: "other",
      secondaryTabs: [{ nodeId: "s1", contentType: "scene", isPreview: false }],
      secondaryActiveTabId: "s1",
      secondaryGroupOpen: true,
      activeGroupIndex: 1,
    });
    const { unmount } = render(<SceneMetaChipRow groupIndex={0} />);
    expect(screen.queryByTestId("scene-meta-chip-row")).toBeNull();
    unmount();

    render(<SceneMetaChipRow groupIndex={1} />);
    expect(screen.getByTestId("scene-meta-chip-row")).toBeTruthy();
  });
});

function ActiveSceneGrid() {
  const node = useTreeStore((s) => s.nodes[0]);
  return <ScenePropertyGrid node={node} />;
}

describe.each([
  { surface: "チップ行", View: SceneMetaChipRow },
  { surface: "詳細パネル", View: ActiveSceneGrid },
])("$surface の保存", ({ View }) => {
  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function select(from: string, to: string) {
    render(<View />);
    fireEvent.click(screen.getByText(from));
    const option = await screen.findByText(to);
    await act(async () => {
      fireEvent.click(option);
    });
    expect(screen.queryByTestId("codex-ref-picker")).toBeNull();
  }

  describe.each([
    { field: "視点", from: "千早", to: "累", patch: { povCharacterId: "c2" } },
    { field: "場所", from: "廃社", to: "駅", patch: { locationId: "l2" } },
  ])("$field", ({ from, to, patch }) => {
    it("保存に失敗すると元の値を保ち、1回だけ通知する", async () => {
      const save = vi
        .spyOn(treeApi, "updateNode")
        .mockRejectedValue(new Error());
      await select(from, to);
      expect(save).toHaveBeenCalledWith("s1", patch);
      expect(screen.getByText(from)).toBeTruthy();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "mobileWorkspace.scenes.actionFailed",
      );
    });

    it("保存に成功すると通知せずに表示を更新する", async () => {
      vi.spyOn(treeApi, "updateNode").mockResolvedValue(undefined);
      await select(from, to);
      expect(screen.getByText(to)).toBeTruthy();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it("作業場が隔離されているときは専用の案内だけを出す", async () => {
    vi.spyOn(treeApi, "updateNode").mockRejectedValue({
      code: "WORKSPACE_QUARANTINED",
    });
    await select("千早", "累");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ id: "autosave-workspace-quarantined" }),
    );
  });
});

describe("SceneMetaChipRow の操作", () => {
  it("ビートチップでパネルを開く", () => {
    render(<SceneMetaChipRow />);
    fireEvent.click(screen.getByText("editor.sceneDetail.beatsChip:0"));
    expect(settingsSetSpy).toHaveBeenCalledWith(
      "editor.sceneMetaPanelOpen",
      "true",
    );
  });

  it("視点チップでピッカーが開く", async () => {
    render(<SceneMetaChipRow />);
    fireEvent.click(screen.getByText("千早"));
    expect(await screen.findByTestId("codex-ref-picker")).toBeTruthy();
  });

  it("あらすじチップでポップオーバーが開く", async () => {
    render(<SceneMetaChipRow />);
    fireEvent.click(screen.getByText("千早が帰還する。"));
    expect(await screen.findByTestId("synopsis-chip-popover")).toBeTruthy();
  });
});
