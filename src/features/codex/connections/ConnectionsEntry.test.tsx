// @vitest-environment happy-dom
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
vi.mock("../codexStore", () => ({
  useCodexStore: (
    selector: (s: { entries: CodexEntry[]; types: [] }) => unknown,
  ) => selector({ entries: [], types: [] }),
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
      key={item.id}
      entry={item}
      childrenBudget="compact"
      onChildrenBudgetChange={() => {}}
    />,
  );

beforeEach(() => {
  state.enabled = false;
  state.width = 1200;
  state.panel = false;
});

describe("関係タブのつながり入口", () => {
  it("旗が閉じていれば関係タブに入口を出さない", () => {
    state.enabled = false;
    renderTab();
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
  });
  it("旗が開くと関係タブの先頭に入口と説明が出る", async () => {
    const view = renderTab();
    state.enabled = true;
    view.rerender(
      <RelationsTab
        key={entry.id}
        entry={entry}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );
    const button = await screen.findByRole("button", {
      name: "つながりを調べる",
    });
    expect(button.parentElement?.textContent).toContain(
      "この項目と別の項目が、どの関係でつながっているかを調べます。",
    );
    expect(
      button.compareDocumentPosition(screen.getByText("階層欄")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("幅 719 px では入口を出さず、720 px では出す", async () => {
    state.enabled = true;
    state.width = 719;
    const first = renderTab();
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
    first.unmount();
    state.width = 720;
    renderTab();
    expect(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    ).toBeTruthy();
  });
  it("別の窓では入口を出さない", () => {
    state.enabled = true;
    state.panel = true;
    renderTab();
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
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
        key={entry.id}
        entry={entry}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("表示する項目が変わると小窓の状態を持ち越さない", async () => {
    state.enabled = true;
    const view = renderTab();
    fireEvent.click(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    );
    expect(await screen.findByRole("dialog")).toBeTruthy();
    view.rerender(
      <RelationsTab
        key="other"
        entry={{ ...entry, id: "other", name: "別" }}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
