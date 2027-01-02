// @vitest-environment happy-dom
import "../connections/ConnectionsEntry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { CodexEntry } from "../api";

const state = vi.hoisted(() => ({ enabled: false, width: 1200, panel: false }));
vi.mock("../connections/connectionsAvailability", () => ({
  get CODEX_CONNECTIONS_UI_ENABLED() {
    return state.enabled;
  },
}));
vi.mock("@/runtime/useViewportProfile", () => ({
  useViewportProfile: () => ({
    profile: state.width < 720 ? "phone" : "desktop",
    ref: () => {},
  }),
}));
vi.mock("@/features/layout/multiwindow/panelWindow", () => ({
  isPanelWindow: () => state.panel,
}));
vi.mock("../components/RelationSection", () => ({
  RelationSection: () => <div>階層欄</div>,
}));
vi.mock("../components/ChildrenBudgetSelector", () => ({
  ChildrenBudgetSelector: () => null,
}));
vi.mock("../components/CodexTypedRelationsSection", () => ({
  CodexTypedRelationsSection: () => <div>関係欄</div>,
}));
// 呼ぶたびに新しい配列を返すと、entries に依存する effect が描き直しを繰り返すので固定する。
const codexState = vi.hoisted(() => ({
  entries: [] as CodexEntry[],
  completionTargets: [] as CodexEntry[],
  completionTargetsProjectId: "project",
  types: [] as [],
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (selector: (s: typeof codexState) => unknown) =>
    selector(codexState),
}));

import { RelationsTab } from "../components/RelationsTab";

const entry = {
  id: "entry",
  projectId: "project",
  name: "現在",
  type: "character",
} as CodexEntry;
const renderTab = (item = entry) =>
  render(
    <RelationsTab
      entry={item}
      childrenBudget="compact"
      onChildrenBudgetChange={() => {}}
    />,
  );
const renderEntry = async () => {
  const { ConnectionsEntry } = await import("../connections/ConnectionsEntry");
  return render(<ConnectionsEntry entry={entry} />);
};

beforeEach(() => {
  state.enabled = false;
  state.width = 1200;
  state.panel = false;
});

describe("関係タブのつながり入口", () => {
  it("旗が閉じていれば入口を出さない", async () => {
    state.enabled = true;
    const enabledView = await renderEntry();
    expect(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    ).toBeTruthy();
    enabledView.unmount();

    state.enabled = false;
    await renderEntry();
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
  });
  it("別の窓では入口を出さない", async () => {
    state.enabled = true;
    const normalView = await renderEntry();
    expect(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    ).toBeTruthy();
    normalView.unmount();

    state.panel = true;
    await renderEntry();
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
  });
  it("入口の説明文を階層欄より上に表示する", async () => {
    state.enabled = true;
    const { container } = renderTab();
    const entry = await screen.findByRole("button", {
      name: "つながりを調べる",
    });
    const hint = container.querySelector(".text-xs.leading-5");
    const hierarchy = screen.getByText("階層欄");
    expect(hint).toHaveTextContent(
      "この項目と別の項目が、どの関係でつながっているかを調べます。",
    );
    expect(
      entry.compareDocumentPosition(hint!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      hint!.compareDocumentPosition(hierarchy) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("開いている小窓は幅が 720 px 未満になると閉じる", async () => {
    state.enabled = true;
    const view = renderTab();
    fireEvent.click(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    );
    expect(await screen.findByRole("dialog")).toBeTruthy();
    state.width = 719;
    view.rerender(
      <RelationsTab
        entry={entry}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("表示項目の切替で開いた小窓と相手を持ち越さない", async () => {
    state.enabled = true;
    const view = renderTab();
    fireEvent.click(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    );
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "相手の項目" }), {
      target: { value: "持ち越さない" },
    });
    view.rerender(
      <RelationsTab
        entry={{ ...entry, id: "other", name: "別" }}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    );
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "相手の項目" })).toHaveValue("");
  });
});
