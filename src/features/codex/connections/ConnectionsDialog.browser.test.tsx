import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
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

const choice = (group: string, name: string) =>
  within(screen.getByRole("group", { name: group })).getByRole("button", {
    name,
  });
const names = "関係の名前";
const kinds = "間に入る項目の種類";
const link = {
  id: "link",
  fromCodexId: "self",
  toCodexId: "other",
  directionality: "directed",
  relationType: "友人",
  label: "友人",
};
async function showFilters(rows: (typeof link)[]) {
  await page.viewport(720, 640);
  store.entries = [
    self,
    { ...self, id: "other", name: "ミナ" },
    { ...self, id: "mid", name: "港町", type: "location" },
  ];
  store.listRelations.mockResolvedValue(rows);
  render(<ConnectionsDialog entry={self} open onOpenChange={() => {}} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "ミナ" } });
  fireEvent.click(screen.getByRole("button", { name: /ミナ/ }));
  await screen.findByText("直接つながっている");
}

describe("つながり小窓のブラウザ配置", () => {
  it("幅 720 px で長い関係名と多数の名前を収め、キーで最後の名前へ移り結果まで送れる", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      ...link,
      id: `extra-${i}`,
      fromCodexId: "else",
      label: `項目の関係名${String(i).padStart(2, "0")}`,
    }));
    await showFilters([{ ...link, label: unbrokenName }, ...rows]);
    const dialog = screen.getByRole("dialog");
    const group = screen.getByRole("group", { name: names });
    const buttons = within(group).getAllByRole("button");
    expect(buttons).toHaveLength(41);
    const box = buttons[0].parentElement!;
    expect(box.contains(within(group).getByText("全部"))).toBe(false);
    expect(box.clientHeight).toBeLessThanOrEqual(180);
    expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
    expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    expect(dialog.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    expect(dialog.getBoundingClientRect().right).toBeLessThanOrEqual(720);
    const last = buttons.at(-1)!;
    for (
      let i = 0;
      i < buttons.length + 4 && document.activeElement !== last;
      i++
    )
      await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(last);
    expect(box.scrollTop).toBeGreaterThan(0);
    const bounds = box.getBoundingClientRect();
    expect(last.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      bounds.top - 1,
    );
    expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      bounds.bottom + 1,
    );
    expect(dialog.scrollHeight).toBeGreaterThan(dialog.clientHeight);
    dialog.scrollTop = dialog.scrollHeight;
    const result = screen
      .getByText("直接つながっている")
      .getBoundingClientRect();
    expect(result.top).toBeGreaterThanOrEqual(
      dialog.getBoundingClientRect().top,
    );
    expect(result.bottom).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().bottom,
    );
  });

  it.each([
    [
      [names, "友人"],
      ["向き", "逆向き"],
    ],
    [
      ["向き", "逆向き"],
      [kinds, "物"],
    ],
    [
      [kinds, "物"],
      [names, "師弟"],
    ],
  ])("検索中も連続選択の焦点と条件を保つ（%s、%s）", async (first, second) => {
    const rows = [
      link,
      {
        ...link,
        id: "a",
        label: "師弟",
        fromCodexId: "mid",
        toCodexId: "self",
      },
      {
        ...link,
        id: "b",
        label: "師弟",
        fromCodexId: "other",
        toCodexId: "mid",
      },
    ];
    await showFilters(rows);
    const one = choice(first[0], first[1]);
    const two = choice(second[0], second[1]);
    let finish!: () => void;
    store.listRelations.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve(rows);
      }),
    );
    try {
      for (const button of [one, two]) {
        await act(() => userEvent.click(button));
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
  it("名前のない関係で四つの欄を表示し、分類と根拠を一度に解除できる", async () => {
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
    expect(screen.getAllByRole("group")).toHaveLength(4);
    const dialog = screen.getByRole("dialog");
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    await userEvent.click(choice("分類", link.category));
    await screen.findByText(/（友人）/);
    expect(screen.queryByText(/（先生）/)).toBeNull();
    await userEvent.click(choice("根拠の記録", "記録なし"));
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
    await screen.findByRole("group", { name: "分類" });
    const buttonFor = (name: string) =>
      choice(name === "家族" ? "分類" : "根拠の記録", name);
    const one = buttonFor(first);
    const two = buttonFor(second);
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
