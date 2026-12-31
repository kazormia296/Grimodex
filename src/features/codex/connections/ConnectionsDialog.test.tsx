// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CodexEntry } from "../api";

const holder = vi.hoisted(() => ({
  entries: [] as CodexEntry[],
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

describe("相手の項目を選ぶ小窓", () => {
  it("部分一致した同じ作品の項目を 8 件まで出し、この項目と別の作品の項目は出さない", async () => {
    holder.entries = [
      self,
      ...Array.from({ length: 10 }, (_, i) =>
        entry(`e${i}`, `候補${String(i).padStart(2, "0")}`),
      ),
      entry("else", "候補別作品", "q"),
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
    expect(screen.queryByText("候補別作品")).toBeNull();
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
    await user.click(screen.getByRole("button", { name: "記録あり" }));
    await screen.findByText("絞り込みに合うつながりが見つかりません。");
    await user.click(screen.getByRole("button", { name: "記録なし" }));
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
    expect(screen.getAllByRole("group")).toHaveLength(1);
    expect(within(group).getAllByRole("button")).toHaveLength(3);
    expect(
      within(group).getByRole("button", { name: "別の分類" }),
    ).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "未分類" }));
    await screen.findByText("仲介");
    expect(screen.queryByText("直接つながっている")).toBeNull();
    await user.click(screen.getByRole("button", { name: "絞り込みを解除" }));
    await screen.findByText("直接つながっている");
    await user.click(screen.getByRole("button", { name: /分類 .*未分類/ }));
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
      await user.click(await screen.findByRole("button", { name }));
      await screen.findByText("直接つながっている");
      expect(screen.getByRole("button", { name })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      const refresh = async () => {
        await act(async () => holder.relationChanged.mock.calls.at(-1)![1]());
        await screen.findByText("直接つながっている");
      };
      const reads = holder.listRelations.mock.calls.length;
      holder.listRelations.mockResolvedValue([other]);
      await refresh();
      expect(screen.queryByRole("button", { name })).toBeNull();
      holder.listRelations.mockResolvedValue([link, other]);
      await refresh();
      expect(screen.getByRole("button", { name })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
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
