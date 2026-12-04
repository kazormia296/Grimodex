// @vitest-environment happy-dom
// タブを面の間で移す画面の操作が、保存を待つ口を通ること。
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import { TabBar } from "./TabBar";
import { TabContextMenu } from "./TabContextMenu";
import { useTabStore, type GroupIndex } from "./tabStore";

const h = vi.hoisted(() => ({ move: vi.fn() }));
vi.mock("./moveTabAfterSave", () => ({ moveTabAfterSave: h.move }));

const tab = (nodeId: string) => ({
  nodeId,
  contentType: "codex" as const,
  isPreview: false,
});

function setGroups(secondaryOpen: boolean) {
  useTabStore.setState({
    tabs: [tab("a"), tab("b")],
    activeTabId: "a",
    secondaryTabs: secondaryOpen ? [tab("c")] : [],
    secondaryActiveTabId: secondaryOpen ? "c" : null,
    secondaryGroupOpen: secondaryOpen,
    splitDirection: "right",
  });
}

beforeEach(() => h.move.mockClear());
afterEach(cleanup);

describe("右クリックの移動", () => {
  const open = (nodeId: string, groupIndex: GroupIndex) =>
    render(
      <TabContextMenu
        nodeId={nodeId}
        groupIndex={groupIndex}
        x={0}
        y={0}
        onClose={() => {}}
      />,
    );
  const choose = (key: string) =>
    fireEvent.click(screen.getByText(i18next.t(key)));

  it.each([
    ["editor.tab.moveRight", "right"],
    ["editor.tab.moveBelow", "below"],
  ])("分割が無い時の %s", (key, createDirection) => {
    setGroups(false);
    open("a", 0);
    choose(key);
    expect(h.move).toHaveBeenCalledExactlyOnceWith(
      { nodeId: "a", fromGroup: 0, toGroup: 1, createDirection },
      expect.any(Function),
    );
  });

  it("分割がある時は、もう片方の面へ", () => {
    setGroups(true);
    open("a", 0);
    choose("editor.tab.moveRight");
    expect(h.move).toHaveBeenCalledExactlyOnceWith(
      { nodeId: "a", fromGroup: 0, toGroup: 1 },
      expect.any(Function),
    );
  });

  it("2 面目からは 1 面目へ", () => {
    setGroups(true);
    open("c", 1);
    choose("editor.tab.movePrimary");
    expect(h.move).toHaveBeenCalledExactlyOnceWith(
      { nodeId: "c", fromGroup: 1, toGroup: 0 },
      expect.any(Function),
    );
  });
});

describe("タブ列への drop", () => {
  const dataTransfer = {
    getData: () => JSON.stringify({ nodeId: "a", groupIndex: 0 }),
    types: [],
  };

  it("タブの上と、列の空いた所", () => {
    setGroups(true);
    const { container } = render(<TabBar groupIndex={1} />);
    const target = container.querySelector('[draggable="true"]')!;
    fireEvent.drop(target, { dataTransfer });
    expect(h.move).toHaveBeenCalledExactlyOnceWith(
      {
        nodeId: "a",
        fromGroup: 0,
        toGroup: 1,
        insertIndex: expect.any(Number),
      },
      expect.any(Function),
    );

    h.move.mockClear();
    // 空いた所は、タブの並びを持つ親が受ける。
    let bar: Element = target.parentElement!;
    while (bar.parentElement && h.move.mock.calls.length === 0) {
      fireEvent.drop(bar, { dataTransfer });
      bar = bar.parentElement;
    }
    expect(h.move).toHaveBeenCalledExactlyOnceWith(
      { nodeId: "a", fromGroup: 0, toGroup: 1 },
      expect.any(Function),
    );
  });
});
