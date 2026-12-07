// @vitest-environment happy-dom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useTabStore, type TabEntry } from "@/features/editor/tabStore";
import { debugLog } from "@/lib/debugLog";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { SceneEditor } from "./SceneEditor";
import { useSceneStore } from "./store";
import { useTreeStore } from "./treeStore";

vi.mock("@/features/editor/Breadcrumb", () => ({ Breadcrumb: () => null }));
vi.mock("@/features/editor/TabBar", () => ({
  TabBar: () => null,
  DRAG_DATA_KEY: "application/grimodex-tab",
  DRAG_GROUP_KEY: (group: number) => `application/grimodex-tab-g${group}`,
}));
vi.mock("@/features/editor/SceneMetaChipRow", () => ({
  SceneMetaChipRow: () => null,
}));
// TipTap の初期化を省き、SceneEditor が同時にマウントした pane を DOM で数える
// （数えたいのは SceneEditor の判断で、EditorPane の中身ではない）。
vi.mock("@/features/editor/EditorPane", () => ({
  EditorPane: ({
    groupIndex,
    nodeId,
  }: {
    groupIndex: number;
    nodeId: string;
  }) => <div data-editor-pane={groupIndex} data-node-id={nodeId} />,
}));
vi.mock("@/features/editor/LinearEditorView", () => ({
  LinearEditorView: () => null,
}));
vi.mock("@/features/revision/RevisionHistoryModal", () => ({
  RevisionHistoryModal: () => null,
}));
vi.mock("@/features/editor/AsciiSplash", () => ({
  AsciiSplash: () => <div data-testid="empty-group-placeholder" />,
}));
vi.mock("./PhoneEmptySceneBootstrap", () => ({
  PhoneEmptySceneBootstrap: () => null,
}));
vi.mock("@/application/editor/openEditorDocument", () => ({
  openEditorDocument: vi.fn(),
}));
vi.mock("@/features/editor/editorNavigationPorts", () => ({
  defaultEditorNavigationPorts: {},
}));

const warnSpy = vi.spyOn(debugLog, "warn");

beforeEach(() => {
  warnSpy.mockClear();
  warnSpy.mockImplementation(() => undefined);
});

afterEach(() => {
  act(() => useInlineAiStore.getState().reset());
});

// phone 投影では、Inline AI の差分の持ち主の pane が tree の active 文書を出す。
// 普通の入口（setActiveScene・selectNode など）は保留中の active 変更を止めるが、
// tree の再読込の反映のように直接書かれると、持ち主が出す文書がもう片側の前面タブと
// 同じになる。その時も、同じ文書の pane が 2 つ出てはならない。
it.each([
  { label: "左", owner: 0, other: 1, left: "D", right: "S" },
  { label: "右", owner: 1, other: 0, left: "S", right: "D" },
] as const)(
  "phone 投影で差分の持ち主が $label の時、active が他方の前面の文書に書き換わっても、その文書の pane は 1 つだけ",
  ({ owner, other, left, right }) => {
    useInlineAiStore.getState().reset();
    useCursorSettingsStore.setState({ zenMode: false });
    useSceneStore.setState({ activeSceneId: "D" });
    useTreeStore.setState({
      activeSceneId: "D",
      nodes: [
        { id: "D", nodeType: "scene", title: "D" },
        { id: "S", nodeType: "scene", title: "S" },
      ],
    } as never);
    const tabs: TabEntry[] = [
      { nodeId: left, contentType: "scene", isPreview: false },
    ];
    const secondaryTabs: TabEntry[] = [
      { nodeId: right, contentType: "scene", isPreview: false },
    ];
    useTabStore.setState({
      tabs,
      activeTabId: left,
      secondaryTabs,
      secondaryActiveTabId: right,
      secondaryGroupOpen: true,
      activeGroupIndex: owner,
      splitDirection: "right",
      isLinearMode: false,
      isDraggingTab: false,
      tabStateHydrated: true,
    });

    const { container, rerender } = render(
      <WorkspaceViewportProvider profile="phone">
        <SceneEditor />
      </WorkspaceViewportProvider>,
    );
    const panesForS = () =>
      container.querySelectorAll('[data-editor-pane][data-node-id="S"]');
    const panesInGroup = (group: number) =>
      container.querySelectorAll(
        `[data-editor-group="${group}"] [data-editor-pane]`,
      );

    // 差分が無い間：持ち主の側に D、もう片側に S の pane が 1 つずつ。空の枠は出さない。
    expect(panesForS()).toHaveLength(1);
    expect(panesInGroup(owner)).toHaveLength(1);
    expect(panesInGroup(other)).toHaveLength(1);
    expect(warnSpy).not.toHaveBeenCalled();

    act(() =>
      useInlineAiStore.setState({
        status: "diffShown",
        activeEditorGroup: owner,
      }),
    );
    // 普通の入口は、保留中の active 変更を止める（pane の数も変わらない）。
    act(() => useTreeStore.getState().selectNode("S", false));
    act(() => useTreeStore.getState().setActiveScene("S"));
    expect(useTreeStore.getState().activeSceneId).toBe("D");
    expect(panesForS()).toHaveLength(1);
    expect(warnSpy).not.toHaveBeenCalled();

    // 直接書かれた時：持ち主の側が S を出す。もう片側は S の pane を出さず空の枠にする。
    act(() => useTreeStore.setState({ activeSceneId: "S" }));
    expect(panesForS()).toHaveLength(1);
    expect(panesInGroup(owner)).toHaveLength(1);
    expect(
      container.querySelector(`[data-editor-group="${owner}"] [data-node-id]`),
    ).toHaveAttribute("data-node-id", "S");
    expect(panesInGroup(other)).toHaveLength(0);
    expect(
      container.querySelector(
        `[data-editor-group="${other}"] [data-testid="empty-group-placeholder"]`,
      ),
    ).not.toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    // 守りは pane を出さないだけで、タブは書き換えない。
    expect(useTabStore.getState().tabs).toEqual(tabs);
    expect(useTabStore.getState().secondaryTabs).toEqual(secondaryTabs);
    // 空の枠が出る側は、隠れていて操作できない（画面には見えない）。
    const hiddenGroup = container.querySelector(
      `[data-editor-group="${other}"]`,
    );
    expect(hiddenGroup).toHaveAttribute("aria-hidden", "true");
    expect(hiddenGroup).toHaveClass("hidden");

    // 差分の保留中に幅が広がっても、phone 投影は差分が終わるまで保たれる。
    // pane は 1 つのままで、空の枠は隠れた側にある。
    rerender(
      <WorkspaceViewportProvider profile="wide">
        <SceneEditor />
      </WorkspaceViewportProvider>,
    );
    expect(panesForS()).toHaveLength(1);
    expect(
      container.querySelector(`[data-editor-group="${other}"]`),
    ).toHaveAttribute("aria-hidden", "true");

    // 差分が終われば、持ち主の強制が外れ、S を前面に持つ側だけが S を出す。
    act(() => useInlineAiStore.getState().reset());
    expect(panesForS()).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="empty-group-placeholder"]'),
    ).toBeNull();
  },
);
