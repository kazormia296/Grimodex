import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import type { CodexEntry } from "../api";
const store = vi.hoisted(() => ({
  entries: [] as CodexEntry[],
  get completionTargets() {
    return this.entries;
  },
  completionTargetsProjectId: "p",
  types: [] as never[],
  listRelations: vi.fn(),
  resolveHidden: vi.fn(),
}));
vi.mock("./connectionsAvailability", () => ({
  CODEX_CONNECTIONS_UI_ENABLED: true,
}));
vi.mock("@/features/layout/multiwindow/panelWindow", () => ({
  isPanelWindow: () => false,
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
  useCodexStore: (selector: (state: typeof store) => unknown) =>
    selector(store),
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: (...args: unknown[]) => store.listRelations(...args),
}));
vi.mock("./readRelationRecordIds", () => ({
  readRelationRecordIds: vi.fn(async () => ["link"]),
}));
vi.mock("../codexRelationEvents", () => ({
  subscribeCodexRelationsChanged: () => () => {},
}));
vi.mock("./connectionsChatBridge", () => ({
  resolveConnectionsHiddenEntryIds: (...args: unknown[]) =>
    store.resolveHidden(...args),
}));
import { ConnectionsDialog } from "./ConnectionsDialog";
import { ConnectionsEntry } from "./ConnectionsEntry";
import { RelationsTab } from "../components/RelationsTab";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

beforeEach(() => {
  store.listRelations.mockReset().mockResolvedValue([]);
  store.resolveHidden.mockReset().mockResolvedValue(new Set());
});

const self = {
  id: "self",
  projectId: "p",
  name: "現在の項目",
  type: "character",
  contextMode: "mentioned",
} as CodexEntry;
const japaneseName = "長い名前".repeat(8);
const unbrokenName = "A".repeat(80);

// 英字の単語ごとに、文字が 1 行に収まっている（矩形の上端がそろう）ことを見る。
function expectWholeWords(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let checked = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const match of (node.textContent ?? "").matchAll(/[A-Za-z]+/g)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const tops = [...range.getClientRects()].map((r) => Math.round(r.top));
      expect([match[0], new Set(tops).size]).toEqual([match[0], 1]);
      checked += 1;
    }
  }
  expect(checked).toBeGreaterThan(0);
}

describe("つながり小窓のブラウザ配置", () => {
  it("幅 720 px と 1200 px で長い名前と除外札が小窓に収まる", async () => {
    const hidden = {
      ...self,
      id: "other",
      name: unbrokenName,
      contextMode: "hidden",
    } as CodexEntry;
    store.entries = [
      self,
      hidden,
      { ...self, id: "japanese", name: japaneseName },
    ];
    for (const width of [720, 1200]) {
      await page.viewport(width, 800);
      const { unmount } = render(
        <ConnectionsDialog entry={self} open onOpenChange={() => {}} />,
      );
      const dialog = screen.getByRole("dialog").getBoundingClientRect();
      for (const [query, name] of [
        ["A", unbrokenName],
        ["長い名前", japaneseName],
      ]) {
        fireEvent.change(screen.getByRole("textbox", { name: "相手の項目" }), {
          target: { value: query },
        });
        const candidateButton = screen.getByRole("button", {
          name: new RegExp(name),
        });
        const candidate = candidateButton.getBoundingClientRect();
        expect(dialog.left).toBeGreaterThanOrEqual(0);
        expect(dialog.right).toBeLessThanOrEqual(width);
        expect(candidate.left).toBeGreaterThanOrEqual(dialog.left);
        expect(candidate.right).toBeLessThanOrEqual(dialog.right);
        if (name === unbrokenName) {
          expect(screen.getByText("（AI から除外）")).toBeTruthy();
        }
        fireEvent.click(candidateButton);
        const selected = screen
          .getByText(`相手の項目：${name}`)
          .getBoundingClientRect();
        expect(selected.left).toBeGreaterThanOrEqual(dialog.left);
        expect(selected.right).toBeLessThanOrEqual(dialog.right);
        if (name !== japaneseName) {
          fireEvent.click(screen.getByRole("button", { name: "選び直す" }));
        }
      }
      unmount();
    }
  });

  it("幅 720 px で一覧が小窓の中に収まる", async () => {
    await page.viewport(720, 800);
    const other = { ...self, id: "other", name: unbrokenName } as CodexEntry;
    store.entries = [self, other];
    store.listRelations.mockResolvedValue([
      {
        id: "link",
        fromCodexId: "self",
        toCodexId: "other",
        directionality: "directed",
        relationType: "友人",
        label: "友人",
      },
    ]);
    const view = render(
      <ConnectionsDialog entry={self} open onOpenChange={() => {}} />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "相手の項目" }), {
      target: { value: "A" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp(unbrokenName) }),
    );
    await screen.findByText("直接つながっている");
    fireEvent.click(screen.getByRole("button", { name: "根拠を見る" }));
    expect(screen.getByText(/^根拠の記録あり/)).toBeTruthy();
    const panel = screen.getByRole("dialog");
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    const dialog = panel.getBoundingClientRect();
    const list = screen.getByText("直接つながっている").getBoundingClientRect();
    expect(list.left).toBeGreaterThanOrEqual(dialog.left);
    expect(list.right).toBeLessThanOrEqual(dialog.right);
    view.unmount();
  });
  it("分類と根拠だけを表示し、両方を選んでから一度に解除できる", async () => {
    await page.viewport(720, 800);
    store.entries = [self, { ...self, id: "other", name: "ミナ" }];
    const link = {
      id: "link",
      fromCodexId: "self",
      toCodexId: "other",
      directionality: "directed",
      relationType: "友人",
      category: "A".repeat(40),
    };
    store.listRelations.mockResolvedValue([
      link,
      { ...link, id: "plain", category: null, relationType: "先生" },
    ]);
    render(<ConnectionsDialog entry={self} open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "ミナ" },
    });
    await userEvent.click(screen.getByRole("button", { name: /ミナ/ }));
    await screen.findByRole("group", { name: "分類" });
    expect(screen.getByRole("group", { name: "根拠の記録" })).toBeTruthy();
    expect(screen.getAllByRole("group")).toHaveLength(2);
    const dialog = screen.getByRole("dialog");
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    await userEvent.click(screen.getByRole("button", { name: link.category }));
    await screen.findByText(/（友人）/);
    expect(screen.queryByText(/（先生）/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "記録なし" }));
    await screen.findByText("絞り込みに合うつながりが見つかりません。");
    await userEvent.click(
      screen.getByRole("button", { name: "絞り込みを解除" }),
    );
    await screen.findByText(/（先生）/);
    expect(screen.getByText(/（友人）/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "絞り込みを解除" })).toBeNull();
  });

  it.each([
    ["家族", "記録なし"],
    ["記録なし", "家族"],
  ])("絞り込みの焦点と連続選択（%s、%s）", async (first, second) => {
    await page.viewport(720, 800);
    store.entries = [self, { ...self, id: "other", name: "ミナ" }];
    const link = {
      id: "link",
      fromCodexId: "self",
      toCodexId: "other",
      directionality: "directed",
      relationType: "親子",
      category: "家族",
    };
    const rows = [
      link,
      { ...link, id: "plain", category: null, relationType: "友人" },
    ];
    store.listRelations.mockResolvedValue(rows);
    render(<ConnectionsDialog entry={self} open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "ミナ" },
    });
    await userEvent.click(screen.getByRole("button", { name: /ミナ/ }));
    const one = await screen.findByRole("button", { name: first });
    const two = screen.getByRole("button", { name: second });
    let finish!: () => void;
    store.listRelations.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve(rows);
      }),
    );
    try {
      for (const button of [one, two]) {
        await userEvent.click(button);
        expect(screen.getByText("つながりを調べています…")).toBeTruthy();
        expect(document.activeElement).toBe(button);
        expect(button).toHaveAttribute("aria-pressed", "true");
      }
      expect(one).toHaveAttribute("aria-pressed", "true");
    } finally {
      finish();
    }
    await screen.findByText("絞り込みに合うつながりが見つかりません。");
    expect(document.activeElement).toBe(two);
    expect(one).toHaveAttribute("aria-pressed", "true");
    expect(two).toHaveAttribute("aria-pressed", "true");
  });

  it("英語の名前を単語の途中で折らない", async () => {
    await page.viewport(720, 800);
    const me = { ...self, name: "Minato Haibara" } as CodexEntry;
    const other = { ...self, id: "other", name: "Yui Shiramine" } as CodexEntry;
    const keeper = {
      ...self,
      id: "keeper",
      name: "Aldridge, the aging record keeper of the third northern observatory",
    } as CodexEntry;
    store.entries = [me, other, keeper];
    store.listRelations.mockResolvedValue([
      {
        id: "a",
        fromCodexId: "self",
        toCodexId: "keeper",
        directionality: "directed",
        relationType: "acquaintance",
        label: "acquaintance",
      },
      {
        id: "b",
        fromCodexId: "keeper",
        toCodexId: "other",
        directionality: "directed",
        relationType: "acquaintance",
        label: "acquaintance",
      },
    ]);
    render(<ConnectionsDialog entry={me} open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByRole("textbox", { name: "相手の項目" }), {
      target: { value: "Yui" },
    });
    expectWholeWords(screen.getByRole("dialog"));
    fireEvent.click(screen.getByRole("button", { name: /Yui Shiramine/ }));
    await screen.findByText("間に 1 項目");
    expectWholeWords(screen.getByRole("dialog"));
  });
  it("入口は本物の viewport 判定で 720 px 未満には出ない", async () => {
    await page.viewport(719, 800);
    const hiddenView = render(<ConnectionsEntry entry={self} />);
    expect(
      screen.queryByRole("button", { name: "つながりを調べる" }),
    ).toBeNull();
    hiddenView.unmount();
    await page.viewport(720, 800);
    render(<ConnectionsEntry entry={self} />);
    expect(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    ).toBeTruthy();
  });

  it("RelationsTab の項目切替で小窓と相手を持ち越さない", async () => {
    await page.viewport(1200, 800);
    const props = (item: CodexEntry) => (
      <RelationsTab
        entry={item}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />
    );
    const view = render(props(self));
    fireEvent.click(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "相手の項目" }), {
      target: { value: "持ち越さない" },
    });
    view.rerender(props({ ...self, id: "replacement", name: "別の項目" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(
      await screen.findByRole("button", { name: "つながりを調べる" }),
    );
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "相手の項目" })).toHaveValue("");
  });

  it("小窓を閉じた後に入口へ focus を戻す", async () => {
    await page.viewport(1200, 800);
    const { getByRole } = render(<ConnectionsEntry entry={self} />);
    const trigger = getByRole("button", { name: "つながりを調べる" });
    await userEvent.click(trigger);
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
