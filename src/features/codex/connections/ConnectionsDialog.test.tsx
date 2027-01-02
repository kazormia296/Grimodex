// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CodexEntry } from "../api";

const holder = vi.hoisted(() => ({
  entries: [] as CodexEntry[],
  get completionTargets() {
    return this.entries;
  },
  completionTargetsProjectId: "p",
  types: [] as { slug: string; label: string }[],
  relations: [] as Record<string, unknown>[],
  listRelations:
    vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>(),
  readRecords: vi.fn<(projectId: string) => Promise<string[]>>(),
  resolveHidden: vi.fn(),
  relationChanged: vi.fn(
    (_projectId: string, _callback: () => void) => () => {},
  ),
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (selector: (s: typeof holder) => unknown) => selector(holder),
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: (projectId: string) => holder.listRelations(projectId),
}));
vi.mock("./readRelationRecordIds", () => ({
  readRelationRecordIds: holder.readRecords,
}));
vi.mock("../codexRelationEvents", () => ({
  subscribeCodexRelationsChanged: (projectId: string, callback: () => void) =>
    holder.relationChanged(projectId, callback),
}));
vi.mock("./connectionsChatBridge", () => ({
  resolveConnectionsHiddenEntryIds: (
    projectId: string,
    entryIds: readonly string[],
  ) => holder.resolveHidden(projectId, entryIds),
}));
import { ConnectionsDialog } from "./ConnectionsDialog";

function entry(
  id: string,
  name: string,
  projectId = "p",
  contextMode = "mentioned",
  type = "character",
) {
  return { id, name, projectId, contextMode, type } as CodexEntry;
}
const self = entry("self", "主人公");
const open = (onOpenChange = vi.fn()) =>
  render(<ConnectionsDialog entry={self} open onOpenChange={onOpenChange} />);

beforeEach(() => {
  holder.entries = [self];
  holder.types = [];
  holder.relations = [];
  holder.readRecords.mockReset().mockResolvedValue([]);
  holder.listRelations.mockClear();
  holder.resolveHidden.mockClear();
  holder.relationChanged.mockClear();
  holder.listRelations.mockResolvedValue([]);
  holder.resolveHidden.mockResolvedValue(new Set());
  holder.relationChanged.mockReturnValue(() => {});
});

const names = "関係の名前";
const kinds = "間に入る項目の種類";
const zero = "絞り込みに合うつながりが見つかりません。";
const disconnected = "この 2 つの項目は、つながっていません。";
const choice = (group: string, name: string) =>
  within(screen.getByRole("group", { name: group })).getByRole("button", {
    name,
  });
const clearFilters = () =>
  fireEvent.click(screen.getByRole("button", { name: "絞り込みを解除" }));
const link = (
  id: string,
  label: string,
  fromCodexId = "self",
  toCodexId = "other",
  category: string | null = null,
) => ({
  id,
  label,
  fromCodexId,
  toCodexId,
  category,
  directionality: "directed",
  relationType: "関係",
});
const friend = link("friend", " 友人 ", "self", "other", "知人");
const reverse = link("reverse", "友人", "other", "self");
const teacher = link("teacher", "師弟");
const unrelated = link("else", "場所", "a", "b");
const links = [friend, reverse, teacher, unrelated];
const groupNames = () =>
  screen
    .getAllByRole("group")
    .map((group) => group.querySelector("legend")?.textContent);
async function pick(name: string) {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: new RegExp(name) }));
  await waitFor(() =>
    expect(screen.queryByText("つながりを調べています…")).toBeNull(),
  );
}
async function lookup(rows = links) {
  holder.entries = [
    self,
    entry("other", "ミナ"),
    entry("port", "港町", "p", "mentioned", "location"),
    entry("guild", "商会", "p", "mentioned", "guild"),
  ];
  holder.listRelations.mockResolvedValue(rows);
  const view = open();
  await pick("ミナ");
  return view;
}
async function refresh() {
  act(() => holder.relationChanged.mock.calls.at(-1)![1]());
  await waitFor(() =>
    expect(screen.queryByText("つながりを調べています…")).toBeNull(),
  );
}
const select = (group: string, name: string) =>
  fireEvent.click(choice(group, name));

describe("つながりの五つの絞り込み", () => {
  it("欄を順に並べ、空白を除いた名前を重複なく出し空の名前と逆の名前は使わない", async () => {
    const blank = { ...link("blank", "  "), inverseLabel: "教え子" };
    await lookup([...links, blank]);
    expect(groupNames()).toEqual([names, "向き", kinds, "根拠の記録", "分類"]);
    const group = within(screen.getByRole("group", { name: names }));
    expect(
      group.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["友人", "場所", "師弟"].sort());
  });
  it("名前は複数のどれかに合う関係を使い、向きも選ぶと両方で絞る", async () => {
    await lookup();
    select(names, "友人");
    await screen.findByText("→（友人）→");
    expect(screen.getByText("←（友人）←")).toBeTruthy();
    expect(screen.queryByText("→（師弟）→")).toBeNull();
    select("向き", "登録の向きどおり");
    await screen.findByText("→（友人）→");
    expect(screen.queryByText("→（師弟）→")).toBeNull();
    expect(screen.queryByText("←（友人）←")).toBeNull();
    select("向き", "登録の向きどおり");
    select("向き", "逆向き");
    await screen.findByText("←（友人）←");
    expect(screen.queryByText("→（友人）→")).toBeNull();
    select("向き", "逆向き");
    select(names, "師弟");
    await screen.findByText("→（師弟）→");
    expect(screen.getByText("→（友人）→")).toBeTruthy();
    select("向き", "登録の向きどおり");
    await screen.findByText("→（友人）→");
    expect(screen.queryByText("←（友人）←")).toBeNull();
  });
  it("種類で間の場所を選ぶと直接の関係も出し、作者の種別を通る経路は出さない", async () => {
    await lookup([
      friend,
      ...["port", "guild"].flatMap((id) => [
        link(id, "往路", "self", id),
        link(`${id}-end`, "復路", id),
      ]),
    ]);
    expect(screen.getByText("商会")).toBeTruthy();
    expect(
      within(screen.getByRole("group", { name: kinds })).getAllByRole("button"),
    ).toHaveLength(4);
    select(kinds, "場所");
    await screen.findByText("港町");
    expect(screen.queryByText("商会")).toBeNull();
    expect(screen.getByText("直接つながっている")).toBeTruthy();
  });
  it("結果がゼロでも作品の名前を同じ順で並べ、解除で全件を表示する", async () => {
    await lookup();
    const options = () =>
      within(screen.getByRole("group", { name: names }))
        .getAllByRole("button")
        .map((button) => button.textContent);
    const before = options();
    select(names, "場所");
    await screen.findByText(zero);
    expect(options()).toEqual(before);
    clearFilters();
    await screen.findByText("→（友人）→");
    expect(screen.getByText("→（師弟）→")).toBeTruthy();
  });
  it("つながっていない相手にも作品の関係の欄を出す", async () => {
    await lookup([unrelated]);
    expect(screen.getByText(disconnected)).toBeTruthy();
    expect(groupNames()).toEqual([names, "向き", kinds, "根拠の記録"]);
  });
  it("関係がない作品では向きと種類と根拠の欄を出す", async () => {
    await lookup([]);
    expect(screen.getByText(disconnected)).toBeTruthy();
    expect(groupNames()).toEqual(["向き", kinds, "根拠の記録"]);
  });
  it("記録も分類もない時も名前と向きと種類を使える", async () => {
    holder.readRecords.mockRejectedValue(new Error());
    await lookup([reverse, teacher]);
    expect(groupNames()).toEqual([names, "向き", kinds]);
    select(names, "友人");
    select(kinds, "場所");
    select("向き", "登録の向きどおり");
    await screen.findByText(zero);
    expect(choice(kinds, "場所")).toHaveAttribute("aria-pressed", "true");
  });
  it("名前と分類の削除は一度に選択へ反映し、再登録しても自動で選ばない", async () => {
    await lookup();
    select(names, "友人");
    select("分類", "知人");
    await screen.findByText("→（友人）→");
    const reads = holder.listRelations.mock.calls.length;
    holder.listRelations.mockResolvedValue([teacher, unrelated]);
    await refresh();
    // 選択を外すと、結果を出した後の effect がもう 1 回読む。
    // 表示はその開始より先に整うので、数える前に 2 回目を待つ。
    await waitFor(() =>
      expect(holder.listRelations).toHaveBeenCalledTimes(reads + 2),
    );
    await screen.findByText("→（師弟）→");
    expect(screen.queryByText("絞り込みを解除")).toBeNull();
    const total = holder.listRelations.mock.calls.length;
    expect(total - reads).toBeLessThanOrEqual(2);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    expect(holder.listRelations).toHaveBeenCalledTimes(total);
    holder.listRelations.mockResolvedValue(links);
    await refresh();
    expect(choice(names, "友人")).toHaveAttribute("aria-pressed", "false");
    expect(choice("分類", "知人")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("→（師弟）→")).toBeTruthy();
  });
  it.each([true, false])(
    "記録が読めない間は解除の時だけ根拠の選択を外す（解除：%s）",
    async (clear) => {
      holder.readRecords.mockResolvedValue(["friend"]);
      await lookup();
      select("根拠の記録", "記録あり");
      if (clear) select(names, "友人");
      await screen.findByText("→（友人）→");
      expect(screen.queryByText("←（友人）←")).toBeNull();
      holder.readRecords.mockRejectedValue(new Error());
      await refresh();
      expect(screen.queryByRole("group", { name: "根拠の記録" })).toBeNull();
      expect(screen.getByText("←（友人）←")).toBeTruthy();
      if (!clear) expect(screen.queryByText("絞り込み中")).toBeNull();
      if (clear) clearFilters();
      else select(names, "友人");
      await screen.findByText("←（友人）←");
      holder.readRecords.mockResolvedValue(["friend"]);
      await refresh();
      expect(choice("根拠の記録", "記録あり")).toHaveAttribute(
        "aria-pressed",
        String(!clear),
      );
      expect(!!screen.queryByText("←（友人）←")).toBe(clear);
    },
  );
  it("五つの欄を一度に解除する", async () => {
    holder.readRecords.mockResolvedValue(["friend"]);
    await lookup();
    const options = [
      [names, "友人"],
      ["向き", "登録の向きどおり"],
      [kinds, "物"],
      ["根拠の記録", "記録あり"],
      ["分類", "知人"],
    ];
    for (const [group, name] of options) select(group, name);
    await screen.findByText("→（友人）→");
    for (const [group, name] of options)
      expect(choice(group, name)).toHaveAttribute("aria-pressed", "true");
    clearFilters();
    await screen.findByText("→（師弟）→");
    for (const [group, name] of options)
      expect(choice(group, name)).toHaveAttribute("aria-pressed", "false");
  });
  it("相手の選び直しでは条件を保ち、閉じて開き直すと外す", async () => {
    const view = await lookup([
      ...links,
      link("port-friend", "友人", "self", "port"),
      link("port-teacher", "師弟", "self", "port"),
    ]);
    select(names, "友人");
    await screen.findByText("→（友人）→");
    fireEvent.click(screen.getByRole("button", { name: "選び直す" }));
    await pick("港町");
    expect(screen.getByText("→（友人）→")).toBeTruthy();
    expect(screen.queryByText("→（師弟）→")).toBeNull();
    view.rerender(
      <ConnectionsDialog entry={self} open={false} onOpenChange={() => {}} />,
    );
    view.rerender(
      <ConnectionsDialog entry={self} open onOpenChange={() => {}} />,
    );
    await pick("ミナ");
    expect(choice(names, "友人")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("→（師弟）→")).toBeTruthy();
  });
});

describe("相手の項目を選ぶ小窓", () => {
  it("部分一致した作品の項目を 8 件まで出し、この項目は出さない", async () => {
    holder.entries = [
      self,
      ...Array.from({ length: 10 }, (_, i) =>
        entry(`e${i}`, `候補${String(i).padStart(2, "0")}`),
      ),
    ];
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "候補",
    );
    expect(
      screen
        .getAllByRole("button")
        .filter((button) => button.textContent?.includes("候補")),
    ).toHaveLength(8);
    expect(screen.queryByText("主人公")).toBeNull();
  });
  it("AI から除外の項目にも札を付けて選べる", async () => {
    const hidden = entry("hidden", "秘密", "p", "hidden");
    holder.entries = [self, hidden];
    holder.resolveHidden.mockResolvedValue(new Set(["hidden"]));
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "秘密",
    );
    const candidate = screen.getByRole("button", { name: /秘密/ });
    expect(within(candidate).getByText("（AI から除外）")).toBeTruthy();
    await user.click(candidate);
    expect(screen.getByText("相手の項目：秘密")).toBeTruthy();
  });
  it("一致なしと同じ項目の入力を言い分ける", async () => {
    const user = userEvent.setup();
    open();
    const input = screen.getByRole("textbox", { name: "相手の項目" });
    await user.type(input, "なし");
    expect(screen.getByRole("status").textContent).toBe(
      "一致する項目はありません。",
    );
    await user.clear(input);
    await user.type(input, "主人公");
    expect(screen.getByRole("status").textContent).toBe(
      "同じ項目は選べません。別の項目を選んでください。",
    );
  });
  it("選ぶと相手の項目を出し、選び直すで入力欄に戻る", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    expect(screen.getByText("相手の項目：ミナ")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "選び直す" }));
    expect(screen.getByRole("textbox", { name: "相手の項目" })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("textbox", { name: "相手の項目" }),
      ),
    );
  });
  it("関係を読めない時は確かめられない旨を出し、つながっていないと出さない", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    holder.listRelations.mockRejectedValueOnce(new Error("read failed"));
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    expect(
      await screen.findByText(
        "内容を確かめられませんでした。もう一度お試しください",
      ),
    );
    expect(
      screen.queryByText("この 2 つの項目は、つながっていません。"),
    ).toBeNull();
  });
  it("根拠の記録で検索前に絞り込み、読み直しに失敗したら根拠の欄だけ隠す", async () => {
    holder.entries = [self, entry("mid", "仲介"), entry("other", "ミナ")];
    holder.listRelations.mockResolvedValue(
      [
        ["self", "mid"],
        ["mid", "other"],
      ].map(([fromCodexId, toCodexId]) => ({
        id: `${fromCodexId}-${toCodexId}`,
        fromCodexId,
        toCodexId,
        relationType: "友人",
        directionality: "directed",
      })),
    );
    holder.readRecords.mockResolvedValue(["self-mid"]);
    const user = userEvent.setup();
    open();
    await user.type(screen.getByRole("textbox"), "ミナ");
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    await screen.findByText("仲介");
    expect(holder.readRecords).toHaveBeenCalledWith("p");
    expect(screen.getByText("根拠の記録")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "分類" })).toBeNull();
    await user.click(screen.getByText("根拠を見る"));
    expect(screen.getByText(/^根拠の記録あり/)).toBeTruthy();
    expect(screen.getByText(/^根拠の記録なし/)).toBeTruthy();
    await user.click(choice("根拠の記録", "記録あり"));
    await screen.findByText("絞り込みに合うつながりが見つかりません。");
    await user.click(choice("根拠の記録", "記録なし"));
    await screen.findByText("仲介");
    await user.click(screen.getByRole("button", { name: "絞り込みを解除" }));
    await screen.findByText("仲介");
    holder.readRecords.mockRejectedValue(new Error("read failed"));
    await act(async () => holder.relationChanged.mock.calls.at(-1)![1]());
    await screen.findByText("仲介");
    expect(screen.queryByText("根拠の記録")).toBeNull();
    expect(screen.queryByText("根拠を見る")).toBeNull();
    expect(screen.queryByText(/^根拠の記録なし/)).toBeNull();
  });
  it("記録が読めなくても作品の分類で絞り、未分類という名前と分類なしを区別する", async () => {
    holder.entries = [self, entry("mid", "仲介"), entry("other", "ミナ")];
    const relation = (
      fromCodexId: string,
      toCodexId: string,
      category: string | null,
    ) => ({
      id: fromCodexId + toCodexId,
      fromCodexId,
      toCodexId,
      category,
      relationType: "友人",
      directionality: "directed",
    });
    holder.listRelations.mockResolvedValue([
      relation("self", "other", "未分類"),
      relation("self", "mid", null),
      relation("mid", "other", null),
      relation("else", "extra", "別の分類"),
      relation("extra", "else", "別の分類"),
    ]);
    holder.readRecords.mockRejectedValue(new Error("read failed"));
    const user = userEvent.setup();
    open();
    await user.type(screen.getByRole("textbox"), "ミナ");
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    const group = await screen.findByRole("group", { name: "分類" });
    expect(screen.getAllByRole("group")).toHaveLength(3);
    expect(within(group).getAllByRole("button")).toHaveLength(3);
    expect(
      within(group).getByRole("button", { name: "別の分類" }),
    ).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "未分類" }));
    await screen.findByText("仲介");
    expect(screen.queryByText("直接つながっている")).toBeNull();
    await user.click(screen.getByRole("button", { name: "絞り込みを解除" }));
    await screen.findByText("直接つながっている");
    await user.click(
      within(group).getByRole("button", { name: /分類 .*未分類/ }),
    );
    await screen.findByText("直接つながっている");
    expect(screen.queryByText("仲介")).toBeNull();
    holder.listRelations.mockResolvedValue([
      relation("self", "mid", null),
      relation("mid", "other", null),
    ]);
    await act(async () => holder.relationChanged.mock.calls.at(-1)![1]());
    await screen.findByText("仲介");
    expect(screen.queryByRole("group", { name: "分類" })).toBeNull();
  });

  it.each(["家族", "未分類"])(
    "作品の分類一覧に合わせて選択を更新する（%s）",
    async (name) => {
      holder.entries = [self, entry("other", "ミナ")];
      const link = {
        id: "family",
        fromCodexId: "self",
        toCodexId: "other",
        directionality: "directed",
        relationType: "親子",
        category: "家族",
      };
      const other = {
        ...link,
        id: "other-link",
        relationType: "友人",
        category: name === "未分類" ? null : "知人",
      };
      holder.listRelations.mockResolvedValue([link, other]);
      const user = userEvent.setup();
      open();
      await user.type(screen.getByRole("textbox"), "ミナ");
      await user.click(screen.getByRole("button", { name: /ミナ/ }));
      await screen.findByRole("group", { name: "分類" });
      await user.click(choice("分類", name));
      await screen.findByText("直接つながっている");
      expect(choice("分類", name)).toHaveAttribute("aria-pressed", "true");
      const refresh = async () => {
        await act(async () => holder.relationChanged.mock.calls.at(-1)![1]());
        await screen.findByText("直接つながっている");
      };
      const reads = holder.listRelations.mock.calls.length;
      holder.listRelations.mockResolvedValue([other]);
      await refresh();
      const category = screen.queryByRole("group", { name: "分類" });
      expect(
        category && within(category).queryByRole("button", { name }),
      ).toBeNull();
      holder.listRelations.mockResolvedValue([link, other]);
      await refresh();
      expect(choice("分類", name)).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByText(/（親子）/)).toBeTruthy();
      expect(screen.getByText(/（友人）/)).toBeTruthy();
      expect(
        holder.listRelations.mock.calls.length - reads,
      ).toBeLessThanOrEqual(3);
    },
  );

  it("同じ相手の選び直しと読取エラーでは絞り込み欄を表示しない", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    const user = userEvent.setup();
    open();
    const pick = async () => {
      await user.type(screen.getByRole("textbox"), "ミナ");
      await user.click(screen.getByRole("button", { name: /ミナ/ }));
    };
    await pick();
    await screen.findByRole("group", { name: "根拠の記録" });
    await user.click(screen.getByRole("button", { name: "選び直す" }));
    let finish!: () => void;
    holder.listRelations.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve([]);
      }),
    );
    try {
      await pick();
      await screen.findByText("つながりを調べています…");
      expect(screen.queryByRole("group")).toBeNull();
    } finally {
      finish();
    }
    await screen.findByRole("group", { name: "根拠の記録" });
    holder.listRelations.mockRejectedValueOnce(new Error());
    await act(async () => holder.relationChanged.mock.calls.at(-1)![1]());
    await screen.findByText(/内容を確かめられませんでした/);
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("調べている間の文を出す", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    holder.listRelations.mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "つながりを調べています…",
    );
  });
  it("古い相手の結果で上書きしない", async () => {
    holder.entries = [self, entry("first", "ミナ"), entry("second", "ユリ")];
    let releaseFirst!: (rows: Record<string, unknown>[]) => void;
    holder.listRelations
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = resolve;
          }),
      )
      .mockResolvedValueOnce([
        {
          id: "second-link",
          fromCodexId: "self",
          toCodexId: "second",
          relationType: "友人",
          label: "友人",
          directionality: "directed",
        },
      ]);
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    await waitFor(() => expect(holder.listRelations).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "選び直す" }));
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ユリ",
    );
    await user.click(screen.getByRole("button", { name: /ユリ/ }));
    expect(await screen.findByText("直接つながっている")).toBeTruthy();
    releaseFirst([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText("相手の項目：ユリ")).toBeTruthy();
    expect(screen.getByText("直接つながっている")).toBeTruthy();
  });
  it("時期で AI から除外になる項目に札と渡せない理由を出す", async () => {
    const hidden = entry("hidden", "秘密");
    holder.entries = [self, hidden];
    holder.listRelations.mockResolvedValue([
      {
        id: "hidden-link",
        fromCodexId: "self",
        toCodexId: "hidden",
        relationType: "知人",
        label: "知人",
        directionality: "directed",
      },
    ]);
    holder.resolveHidden.mockResolvedValue(new Set(["hidden"]));
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "秘密",
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("button", { name: /秘密/ })).getByText(
          "（AI から除外）",
        ),
      ).toBeTruthy(),
    );
    await user.click(screen.getByRole("button", { name: /秘密/ }));
    expect(
      await screen.findByText(
        "「AI から除外」の項目を通るため、AI に渡せません",
      ),
    ).toBeTruthy();
    expect(screen.getByText("秘密")).toBeTruthy();
  });
  it("読み直しで候補の除外確認が後から返っても、結果の札と文を変えない", async () => {
    holder.entries = [
      self,
      entry("mid", "仲介"),
      entry("near", "ミナの師"),
      entry("other", "ミナ"),
    ];
    holder.listRelations.mockResolvedValue(
      [
        ["self", "mid"],
        ["mid", "other"],
        ["self", "near"],
        ["near", "other"],
      ].map(([fromCodexId, toCodexId]) => ({
        id: `${fromCodexId}-${toCodexId}`,
        fromCodexId,
        toCodexId,
        relationType: "知人",
        label: "知人",
        directionality: "directed",
      })),
    );
    // 結果の確認は経路の起点を含み、候補の確認は含まない。
    const candidateReplies: ((hidden: ReadonlySet<string>) => void)[] = [];
    holder.resolveHidden.mockImplementation(
      (_projectId: string, ids: readonly string[]) =>
        ids.includes("self")
          ? Promise.resolve(new Set(["mid"]))
          : new Promise((resolve) => candidateReplies.push(resolve)),
    );
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const view = open(onOpenChange);
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ$/ }));
    await screen.findByText("仲介");
    const repliesBeforeReload = candidateReplies.length;
    holder.entries = holder.entries.map((item) => ({ ...item }));
    view.rerender(
      <ConnectionsDialog entry={self} open onOpenChange={onOpenChange} />,
    );
    expect(candidateReplies.length).toBeGreaterThan(repliesBeforeReload);
    const notice = "「AI から除外」の項目を通るため、AI に渡せません";
    const tag = "（AI から除外）";
    const expectResultExclusions = () => {
      const hiddenPath = within(screen.getByText("仲介").closest("li")!);
      expect(hiddenPath.getByText(tag)).toBeTruthy();
      expect(hiddenPath.getByText(notice)).toBeTruthy();
      const otherPath = within(screen.getByText("ミナの師").closest("li")!);
      expect(otherPath.queryByText(tag)).toBeNull();
      expect(otherPath.queryByText(notice)).toBeNull();
    };
    await screen.findByText("仲介");
    expectResultExclusions();
    await act(async () => candidateReplies.at(-1)!(new Set(["near"])));
    expectResultExclusions();
  });
  it("除外の解き直しに失敗しても項目の設定で札を付ける", async () => {
    holder.entries = [self, entry("hidden", "秘密", "p", "hidden")];
    holder.resolveHidden.mockRejectedValue(new Error("phase read failed"));
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "秘密",
    );
    expect(await screen.findByText("（AI から除外）")).toBeTruthy();
  });
  it("除外の確認に失敗した項目は、確かめられない札と AI に渡せない文を出す", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    holder.listRelations.mockResolvedValue([
      {
        id: "link",
        fromCodexId: "self",
        toCodexId: "other",
        relationType: "知人",
        label: "知人",
        directionality: "directed",
      },
    ]);
    holder.resolveHidden.mockRejectedValue(new Error("phase read failed"));
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    const candidate = screen.getByRole("button", { name: /ミナ/ });
    expect(await within(candidate).findByText("確かめられません")).toBeTruthy();
    await user.click(candidate);
    const path = within(
      (await screen.findByText("直接つながっている")).closest("li")!,
    );
    expect(path.getAllByText("確かめられません")).toHaveLength(2);
    expect(
      path.getByText("除外の確認ができないため、この項目は AI に渡せません。"),
    ).toBeTruthy();
  });
  it("関係が変わったら読み直す", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    let changed = () => {};
    holder.relationChanged.mockImplementation((_id, callback) => {
      changed = callback as () => void;
      return () => {};
    });
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    await waitFor(() => expect(holder.listRelations).toHaveBeenCalled());
    const calls = holder.listRelations.mock.calls.length;
    changed();
    await waitFor(() =>
      expect(holder.listRelations.mock.calls.length).toBeGreaterThan(calls),
    );
  });
  it("閉じて開き直すと相手は未定に戻る", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const view = open(onOpenChange);
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    view.rerender(
      <ConnectionsDialog
        entry={self}
        open={false}
        onOpenChange={onOpenChange}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("相手の項目：ミナ")).toBeNull(),
    );
    view.rerender(
      <ConnectionsDialog entry={self} open onOpenChange={onOpenChange} />,
    );
    expect(screen.getByRole("textbox", { name: "相手の項目" })).toBeTruthy();
  });
});
