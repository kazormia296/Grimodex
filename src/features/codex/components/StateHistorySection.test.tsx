// @vitest-environment happy-dom
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import i18next from "@/lib/i18n";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useCodexStateHistoryStore } from "../stores/stateHistoryStore";
import { StateHistorySection } from "./StateHistorySection";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => "project-1",
  subscribeCurrentProjectChange: () => () => false,
}));

// 年表タブが読む tree の節の名前。試験ごとに入れ替える。
const tree = vi.hoisted(() => ({
  nodes: [] as Array<{ id: string; nodeType: string; title: string }>,
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: Object.assign(
    (selector: (s: typeof tree) => unknown) => selector(tree),
    {
      getState: () => tree,
    },
  ),
}));

const invokeMock = vi.mocked(invoke);
const WORKSPACE = { path: "/works/a", openRevision: 1 };

interface ChangeOptions {
  readonly deleted?: boolean;
  readonly sceneId?: string;
  readonly placement?: unknown;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly facetKey?: string;
  readonly version?: number;
}

const change = (changeId: string, options: ChangeOptions = {}) => ({
  kind: "change",
  changeId,
  version: options.version ?? 1,
  deleted: options.deleted ?? false,
  facetKey: options.facetKey ?? "role.current",
  sceneId: options.sceneId ?? "scene-1",
  startUtf16: 0,
  placement: options.placement ?? { kind: "inReadingOrder", rank: 0 },
  before: options.before ?? { kind: "unknown" },
  after: options.after ?? { kind: "text", text: "隊長" },
});

const page = (items: unknown[], nextCursor: string | null = null) => ({
  items,
  nextCursor,
});

const fail = (reason: string) => Promise.reject(new Error(reason));

const listItems = (): HTMLElement[] => screen.getAllByRole("listitem");

/** 行の番号（左端の数字）を、表示の順に返す。 */
const rowNumbers = (): string[] =>
  listItems().map(
    (item) => item.querySelector(".tabular-nums")?.textContent ?? "",
  );

beforeAll(async () => {
  // 承認済みの文言（ja）で確かめる。試験の既定の言語は英語に変わることがあるので、明示する。
  await i18next.changeLanguage("ja");
});

beforeEach(() => {
  invokeMock.mockReset();
  tree.nodes = [];
  useCodexStateHistoryStore.getState().discard();
  setCurrentWorkspaceIdentity(WORKSPACE);
});

afterEach(() => {
  cleanup();
  useCodexStateHistoryStore.getState().discard();
});

describe("StateHistorySection", () => {
  it("reads the entry's first page with deleted changes hidden by default", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")]));

    render(<StateHistorySection entryId="entry-1" />);

    expect(await screen.findByText("（不明） → 隊長")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("codex_state_history_list", {
      projectId: "project-1",
      entryId: "entry-1",
      includeDeleted: false,
      limit: 50,
      cursor: null,
    });
    expect(
      screen.getByRole("button", { name: "削除した変化を表示" }),
    ).toBeTruthy();
    // 節は一覧だけを読む。本文や別の道具は呼ばない。
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "codex_state_history_list",
    ]);
  });

  it("shows deleted changes with a deleted badge after the toggle, and the label changes", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")]))
      .mockResolvedValueOnce(
        page([change("c1"), change("d1", { deleted: true })]),
      );
    render(<StateHistorySection entryId="entry-1" />);
    await screen.findByText("（不明） → 隊長");

    fireEvent.click(screen.getByRole("button", { name: "削除した変化を表示" }));

    expect(await screen.findByText("削除済み")).toBeTruthy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ includeDeleted: true, cursor: null }),
    );
    expect(
      screen.getByRole("button", { name: "削除した変化を隠す" }),
    ).toBeTruthy();
  });

  it("numbers the visible rows, so a row's number changes when deleted changes are shown", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1"), change("c2")]))
      .mockResolvedValueOnce(
        page([change("c1"), change("d1", { deleted: true }), change("c2")]),
      );
    render(<StateHistorySection entryId="entry-1" />);
    await screen.findAllByRole("listitem");
    expect(rowNumbers()).toEqual(["1", "2"]);

    fireEvent.click(screen.getByRole("button", { name: "削除した変化を表示" }));

    await screen.findByText("削除済み");
    // 隠した変化は数えない。表示を切り替えると、後ろの行の番号が変わる（統合へ報告する制限）。
    expect(rowNumbers()).toEqual(["1", "2", "3"]);
  });

  it("shows the empty message for a page with no changes, not the EntryNotFound message", async () => {
    invokeMock.mockResolvedValueOnce(page([]));

    render(<StateHistorySection entryId="entry-1" />);

    expect(
      await screen.findByText("この項目の変化は、まだありません。"),
    ).toBeTruthy();
    expect(
      screen.queryByText("この項目は、この作品に見つかりません。"),
    ).toBeNull();
  });

  it("shows EntryNotFound as its own message and offers no retry", async () => {
    invokeMock.mockImplementationOnce(() => fail("EntryNotFound"));

    render(<StateHistorySection entryId="missing" />);

    expect(
      await screen.findByText("この項目は、この作品に見つかりません。"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再試行" })).toBeNull();
  });

  it("shows Unavailable with a retry that reads the first page again", async () => {
    invokeMock
      .mockImplementationOnce(() => fail("Unavailable"))
      .mockResolvedValueOnce(page([change("c1")]));

    render(<StateHistorySection entryId="entry-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "再試行" }));

    expect(await screen.findByText("（不明） → 隊長")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("loads the next page with the cursor it was given", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockResolvedValueOnce(page([change("c2")], null));
    render(<StateHistorySection entryId="entry-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "続きを読む" }));

    await screen.findAllByText("（不明） → 隊長", { exact: false });
    await vi.waitFor(() => {
      expect(rowNumbers()).toEqual(["1", "2"]);
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ cursor: "n1" }),
    );
  });

  it("keeps the rows and offers a reading from the beginning when the cursor is invalid", async () => {
    invokeMock
      .mockResolvedValueOnce(page([change("c1")], "n1"))
      .mockImplementationOnce(() => fail("InvalidCursor"))
      .mockResolvedValueOnce(page([change("c1")], null));
    render(<StateHistorySection entryId="entry-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "続きを読む" }));

    expect(
      await screen.findByText(
        "続きを読めませんでした。先頭から読み直してください。",
      ),
    ).toBeTruthy();
    expect(rowNumbers()).toEqual(["1"]);
    expect(screen.queryByRole("button", { name: "続きを読む" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "先頭から読み直す" }));

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenLastCalledWith(
        "codex_state_history_list",
        expect.objectContaining({ cursor: null }),
      );
    });
  });

  it("resolves the scene name from the tree, and says so when the scene is missing", async () => {
    tree.nodes = [{ id: "scene-1", nodeType: "scene", title: "第一場" }];
    invokeMock.mockResolvedValueOnce(
      page([
        change("c1", {
          sceneId: "scene-1",
          placement: { kind: "inReadingOrder", rank: 0 },
        }),
        change("c2", {
          sceneId: "scene-gone",
          placement: { kind: "outsideReadingOrder" },
        }),
      ]),
    );

    render(<StateHistorySection entryId="entry-1" />);

    const [first, second] = await screen.findAllByRole("listitem");
    expect(within(first).getByText("第一場 · 読む順 1")).toBeTruthy();
    expect(
      within(second).getByText("場面が見つかりません · 読む順の外"),
    ).toBeTruthy();
  });

  it("shows an unreadable change as its number and the unreadable label only", async () => {
    invokeMock.mockResolvedValueOnce(
      page([{ kind: "unreadable", changeId: "change:9" }]),
    );

    render(<StateHistorySection entryId="entry-1" />);

    const [row] = await screen.findAllByRole("listitem");
    expect(within(row).getByText("この変化は読めません")).toBeTruthy();
    // 文字だけでなく属性（title・aria-label・data-*）にも出さないよう、マークアップ全体で確かめる。
    expect(row.innerHTML).not.toContain("change:9");
  });

  it("never shows a raw internal id, a scene id or a facet key in the text", async () => {
    tree.nodes = [
      { id: "scene:internal-9", nodeType: "scene", title: "第一場" },
    ];
    invokeMock.mockResolvedValueOnce(
      page([
        change("change:internal-7", {
          sceneId: "scene:internal-9",
          facetKey: "role.current",
          deleted: true,
        }),
      ]),
    );

    const { container } = render(<StateHistorySection entryId="entry-1" />);
    await screen.findAllByRole("listitem");

    // 文字だけでなく属性（title・aria-label・data-*）にも出さないよう、マークアップ全体で確かめる。
    expect(container.textContent).toContain("役割");
    const markup = container.innerHTML;
    for (const raw of [
      "change:internal-7",
      "scene:internal-9",
      "role.current",
    ]) {
      expect(markup).not.toContain(raw);
    }
  });

  // 一覧の wire に引用らしい欄が混じっても、行にも画面にも出さない（行は決まった欄だけを取り出す）。
  it("does not show a quotation even when the wire carries one", async () => {
    invokeMock.mockResolvedValueOnce(
      page([
        {
          ...change("c1"),
          quote: "本文から引いた一文",
          text: "本文から引いた一文",
        },
      ]),
    );

    const { container } = render(<StateHistorySection entryId="entry-1" />);
    await screen.findAllByRole("listitem");

    expect(container.innerHTML).not.toContain("本文から引いた一文");
  });

  it("drops the list when the section unmounts", async () => {
    invokeMock.mockResolvedValueOnce(page([change("c1")]));
    const { unmount } = render(<StateHistorySection entryId="entry-1" />);
    await screen.findAllByRole("listitem");

    unmount();

    expect(useCodexStateHistoryStore.getState()).toMatchObject({
      entryId: null,
      items: [],
      status: "idle",
    });
  });

  it("reads the new entry and drops the previous entry's rows when the entry changes", async () => {
    invokeMock
      .mockResolvedValueOnce(
        page([change("c1", { before: { kind: "text", text: "旧の項目" } })]),
      )
      .mockResolvedValueOnce(
        page([change("c9", { before: { kind: "text", text: "新の項目" } })]),
      );
    const { rerender } = render(<StateHistorySection entryId="entry-1" />);
    await screen.findByText("旧の項目 → 隊長");

    rerender(<StateHistorySection entryId="entry-2" />);

    expect(await screen.findByText("新の項目 → 隊長")).toBeTruthy();
    expect(screen.queryByText("旧の項目 → 隊長")).toBeNull();
    expect(invokeMock).toHaveBeenLastCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ entryId: "entry-2" }),
    );
  });
});

describe("StateHistorySection の再開・遅れた応答・再試行", () => {
  // 作業場の識別を外してから元へ戻す（切替が断られた往復）。外から捨てられても、「読み込み中…」で止まらず
  // 読み直される。作業場が無い間は読まない。
  it("reads nothing while no workspace is bound, and reads again once it is back", async () => {
    invokeMock
      .mockResolvedValueOnce(
        page([change("c1", { before: { kind: "text", text: "最初の項目" } })]),
      )
      .mockResolvedValueOnce(
        page([
          change("c2", { before: { kind: "text", text: "元に戻した後" } }),
        ]),
      );
    render(<StateHistorySection entryId="entry-1" />);
    await screen.findByText("最初の項目 → 隊長");

    act(() => {
      setCurrentWorkspaceIdentity(null);
    });
    expect(screen.getByText(i18next.t("common.loading"))).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    act(() => {
      setCurrentWorkspaceIdentity(WORKSPACE);
    });
    expect(await screen.findByText("元に戻した後 → 隊長")).toBeTruthy();
    expect(screen.queryByText(i18next.t("common.loading"))).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("reads again in the other workspace when the workspace is switched while mounted", async () => {
    invokeMock
      .mockResolvedValueOnce(
        page([
          change("c1", { before: { kind: "text", text: "作業場 A の項目" } }),
        ]),
      )
      .mockResolvedValueOnce(
        page([
          change("c2", { before: { kind: "text", text: "作業場 B の項目" } }),
        ]),
      );
    render(<StateHistorySection entryId="entry-1" />);
    await screen.findByText("作業場 A の項目 → 隊長");

    act(() => {
      setCurrentWorkspaceIdentity({ path: "/works/b", openRevision: 1 });
    });

    expect(await screen.findByText("作業場 B の項目 → 隊長")).toBeTruthy();
    expect(screen.queryByText("作業場 A の項目 → 隊長")).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  // 項目を変えた後に前の項目の応答が遅れて届いても、節には出さない（store の要求の番号で捨てる）。
  it("drops a late answer for the previous entry after the section moves to another entry", async () => {
    let answerOld: (value: unknown) => void = () => undefined;
    invokeMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerOld = resolve;
          }),
      )
      .mockResolvedValueOnce(
        page([change("c9", { before: { kind: "text", text: "新の項目" } })]),
      );
    const { rerender } = render(<StateHistorySection entryId="entry-1" />);
    rerender(<StateHistorySection entryId="entry-2" />);
    expect(await screen.findByText("新の項目 → 隊長")).toBeTruthy();

    await act(async () => {
      answerOld(
        page([change("c1", { before: { kind: "text", text: "旧の項目" } })]),
      );
    });
    expect(screen.queryByText("旧の項目 → 隊長")).toBeNull();
    expect(screen.getByText("新の項目 → 隊長")).toBeTruthy();
  });

  // 読みが静止で取り消されると、項目は空で「再試行」を出す。押すと読み直す。
  it("offers a retry after a read was cancelled, and reads again on retry", async () => {
    invokeMock
      .mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("cancelled"), {
            code: "IPC_READ_CANCELLED",
          }),
        ),
      )
      .mockResolvedValueOnce(
        page([
          change("c1", { before: { kind: "text", text: "取り直した項目" } }),
        ]),
      );
    render(<StateHistorySection entryId="entry-1" />);

    // 取り消しは失敗ではない。idle の枝は「再試行」だけを出し、履歴を開けませんでした、は出さない。
    const retry = await screen.findByRole("button", { name: "再試行" });
    expect(
      screen.queryByText(i18next.t("codex.stateHistory.unavailable")),
    ).toBeNull();
    fireEvent.click(retry);

    expect(await screen.findByText("取り直した項目 → 隊長")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  // 続きが使えない（Unavailable）時は、読んだ頁と続きの指定を残し、同じ続きをもう一度読める。
  it("keeps the rows and offers loading more again when a continuation is unavailable", async () => {
    invokeMock
      .mockResolvedValueOnce(
        page(
          [change("c1", { before: { kind: "text", text: "先頭の項目" } })],
          "n1",
        ),
      )
      .mockImplementationOnce(() => fail("Unavailable"))
      .mockResolvedValueOnce(
        page(
          [change("c2", { before: { kind: "text", text: "続きの項目" } })],
          null,
        ),
      );
    render(<StateHistorySection entryId="entry-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "続きを読む" }));

    expect(
      await screen.findByText(
        "履歴を開けませんでした。もう一度お試しください。",
      ),
    ).toBeTruthy();
    expect(screen.getByText("先頭の項目 → 隊長")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "続きを読む" }));

    expect(await screen.findByText("続きの項目 → 隊長")).toBeTruthy();
    expect(screen.getByText("先頭の項目 → 隊長")).toBeTruthy();
    // 二度目も同じ続き（n1）を読んでいる。Unavailable の時に続きの指定を捨てていないこと。
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      "codex_state_history_list",
      expect.objectContaining({ cursor: "n1" }),
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      "codex_state_history_list",
      expect.objectContaining({ cursor: "n1" }),
    );
  });

  // 統合の指定の形：別の識別を公開してから元へ戻す。間に描画を挟む形。
  it("reads the entry again after another workspace is published and the first one is restored", async () => {
    invokeMock
      .mockResolvedValueOnce(
        page([
          change("c1", { before: { kind: "text", text: "作業場 A の項目" } }),
        ]),
      )
      .mockResolvedValueOnce(
        page([
          change("c2", { before: { kind: "text", text: "作業場 B の項目" } }),
        ]),
      )
      .mockResolvedValueOnce(
        page([
          change("c3", {
            before: { kind: "text", text: "A に戻った後の項目" },
          }),
        ]),
      );
    render(<StateHistorySection entryId="entry-1" />);
    await screen.findByText("作業場 A の項目 → 隊長");

    act(() => {
      setCurrentWorkspaceIdentity({ path: "/works/b", openRevision: 1 });
    });
    await screen.findByText("作業場 B の項目 → 隊長");

    act(() => {
      setCurrentWorkspaceIdentity(WORKSPACE);
    });

    expect(await screen.findByText("A に戻った後の項目 → 隊長")).toBeTruthy();
    expect(screen.queryByText(i18next.t("common.loading"))).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  // 同じ往復を一度の描画で行う形。読みは一度だけ（最後の作業場で開く）。
  it("reads once when the workspace is published and restored in one step", async () => {
    invokeMock
      .mockResolvedValueOnce(
        page([
          change("c1", { before: { kind: "text", text: "作業場 A の項目" } }),
        ]),
      )
      .mockResolvedValueOnce(
        page([
          change("c2", {
            before: { kind: "text", text: "一度で戻した後の項目" },
          }),
        ]),
      );
    render(<StateHistorySection entryId="entry-1" />);
    await screen.findByText("作業場 A の項目 → 隊長");

    act(() => {
      setCurrentWorkspaceIdentity({ path: "/works/b", openRevision: 1 });
      setCurrentWorkspaceIdentity(WORKSPACE);
    });

    expect(await screen.findByText("一度で戻した後の項目 → 隊長")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  // 項目の違う節が二つ並んでも、store の読みを奪い合って開き続けない（開くのは一方だけ）。
  // 開き続ける版では止まらずに読みが増えるので、開く回数を数えて、多すぎたら止めて失敗させる。
  it("does not keep reading when two sections for different entries are shown together", async () => {
    invokeMock.mockResolvedValue(page([]));
    const realOpen = useCodexStateHistoryStore.getState().open;
    let opens = 0;
    useCodexStateHistoryStore.setState({
      open: (entryId) => {
        opens += 1;
        if (opens > 3) throw new Error("the sections keep reopening the entry");
        return realOpen(entryId);
      },
    });
    try {
      render(
        <>
          <StateHistorySection entryId="entry-1" />
          <StateHistorySection entryId="entry-2" />
        </>,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(opens).toBe(1);
      expect(invokeMock).toHaveBeenCalledTimes(1);
    } finally {
      useCodexStateHistoryStore.setState({ open: realOpen });
    }
  });
});
