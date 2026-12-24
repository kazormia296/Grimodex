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
  it("旗が閉じていれば入口を出さない", () => {
    renderTab();
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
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
