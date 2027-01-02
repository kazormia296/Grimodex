// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import i18next from "@/lib/i18n";
import { PlotThreadExtractionDialog } from "./PlotThreadExtractionDialog";
import { SavedPlotCard } from "./SavedPlotCard";
import { captureMutationAuthority } from "@/features/concurrency/mutationAuthority";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  reopen: vi.fn(),
  decide: vi.fn(),
  prepare: vi.fn(),
  apply: vi.fn(),
  undo: vi.fn(),
  discard: vi.fn(),
  threads: vi.fn(),
  load: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionListResumableRuns: api.list,
  narrativeExtractionAppendHumanDecision: api.decide,
  narrativeExtractionPrepareCommit: api.prepare,
  narrativeExtractionApplyCommit: api.apply,
  narrativeExtractionUndoCommit: api.undo,
  narrativeExtractionDiscardUnreadableD4Proposal: api.discard,
}));
vi.mock("@/application/narrative-extraction/runRepository", () => ({
  getRun: async () => ({ run: { specJson: { domain: "plot-thread" } } }),
}));
vi.mock("@/application/narrative-extraction/projectSnapshotAdapter", () => ({
  flushProjectNarrativeScope: async () => ({ status: "clean" }),
}));
vi.mock("@/application/narrative-extraction/d4PlotReviewSave", () => ({
  reopenD4PlotReview: api.reopen,
}));
vi.mock("@/application/editor/openEditorDocument", () => ({
  openEditorDocument: api.navigate,
}));
vi.mock("@/features/editor/editorNavigationPorts", () => ({
  defaultEditorNavigationPorts: {},
}));
vi.mock("../api", () => ({ listPlotThreads: api.threads }));
vi.mock("../plotThreadStore", () => ({
  usePlotThreadStore: { getState: () => ({ load: api.load }) },
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (select: (s: object) => unknown) =>
    select({
      projectId: "p",
      nodes: [
        { id: "a", nodeType: "folder", title: "序章" },
        { id: "b", nodeType: "folder", title: "終章" },
      ],
    }),
}));
vi.mock("@/application/narrative-extraction/plotReviewMaterial", () => ({
  collectPlotReviewMaterial: async ({
    scope,
  }: {
    scope: { kind: string; folderIds: string[] };
  }) =>
    scope.kind === "project"
      ? {
          ok: false,
          reason: "over-estimate",
          estimate: { scenes: 61, totalChars: 120000 },
        }
      : {
          ok: true,
          estimate: { scenes: scope.folderIds.length * 12, totalChars: 9800 },
        },
}));

const ref = { projectId: "p", runId: "r" };
const row = {
  proposalId: "one",
  currentRevisionId: "v",
  status: "unreviewed",
  freshness: "fresh",
  payloadJson: {
    thread: { name: "港の朝の約束", binding: { kind: "create-new" } },
    markers: [{}, {}, {}],
    blocked: false,
  },
  quotes: [
    {
      evidenceRef: "e",
      sceneId: "s",
      sceneTitle: "港",
      quote: "……第七桟橋、青い切符を二枚。",
    },
  ],
};
const review = {
  ...ref,
  proposals: [row],
  proposalSet: { proposalSetId: "set" },
  unreadable: [],
};
const close = vi.fn();
const show = () =>
  render(<PlotThreadExtractionDialog open onOpenChange={close} />);
async function click(name: string) {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
  });
}
async function resume() {
  show();
  await click("続きを見る");
  await screen.findByText("候補 1");
}

beforeEach(async () => {
  vi.resetAllMocks();
  await i18next.changeLanguage("ja");
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  publishCurrentProjectId("p");
  api.list.mockResolvedValue([
    { ...ref, status: "completed", surfacePathId: "d4.review" },
  ]);
  api.reopen.mockResolvedValue(review);
  api.threads.mockResolvedValue([{ name: "港の約束", projectId: "p" }]);
  api.decide.mockImplementation(({ decision }) => ({
    proposalId: "one",
    revisionId: "v",
    decision,
    status: decision,
  }));
  api.prepare.mockImplementation(({ requestId }) => ({
    ok: true,
    preparedCommitId: "c",
    requestId,
    version: 0,
    operationCount: 1,
  }));
  api.apply.mockResolvedValue({ status: "applied", commitId: "c" });
  api.undo.mockResolvedValue({ status: "undone", commitId: "c" });
});
afterEach(() => {
  cleanup();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

it("開くまでは読まず、続きがなければ範囲と見積もりだけを出す", async () => {
  api.list.mockResolvedValue([]);
  const view = render(
    <PlotThreadExtractionDialog open={false} onOpenChange={close} />,
  );
  expect(api.list).not.toHaveBeenCalled();
  view.rerender(<PlotThreadExtractionDialog open onOpenChange={close} />);
  await screen.findByText("どの範囲を抽出しますか");
  screen.getByText("候補を見て選んでから、作品に入れます。");
  screen.getByText(
    "この範囲の本文と、項目・筋の設定（Codex の設定を含む）を、抽出のために選んだ AI に送ります。",
  );
  expect(screen.queryByText("続きを見る")).toBeNull();
  expect(screen.getByRole("button", { name: "抽出" })).toBeDisabled();
  expect(screen.getByLabelText("章を選ぶ")).toBeChecked();
  await act(async () => {
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "a" } });
  });
  await screen.findByText("選んだ範囲：場面 12 件・約 9,800 字");
  await act(async () => {
    fireEvent.click(screen.getByLabelText("いくつかの章"));
  });
  await act(async () => {
    fireEvent.click(screen.getByLabelText("終章"));
  });
  await screen.findByText("選んだ範囲：場面 24 件・約 9,800 字");
  await act(async () => {
    fireEvent.click(screen.getByLabelText("作品全体"));
  });
  await screen.findByText(
    "範囲が大きすぎるため抽出できません。章を減らしてください。",
  );
  expect(api.prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("閉じる"));
  expect(close).toHaveBeenCalledWith(false);
});

it.each([
  ["running", "AI で抽出しています…"],
  [
    "settings",
    "AI の設定が使えないため抽出できませんでした。設定を確かめてください。",
  ],
  [
    "truncated",
    "返事が途中で切れたため、候補を出せませんでした。範囲を狭めて、もう一度抽出してください。",
  ],
  ["changed", "抽出している間に本文が変わりました。もう一度抽出してください。"],
  ["no-candidates", "候補はありませんでした。"],
  ["all-dropped", "候補はすべて外されています。"],
  [
    "limit",
    "一度に出せるのは 20 件までです。残りは、範囲を分けて抽出してください。",
  ],
  [
    "blocked",
    "この作品の設定で、AI への送信が止められているため、抽出しませんでした。",
  ],
] as const)("抽出の状態を区別する：%s", async (status, text) => {
  api.list.mockResolvedValue([]);
  render(
    <PlotThreadExtractionDialog open onOpenChange={close} status={status} />,
  );
  await screen.findByText(text);
  if (status !== "no-candidates")
    expect(screen.queryByText("候補はありませんでした。")).toBeNull();
});

it("開き直し中に作品が替わったら前の候補を見せない", async () => {
  let release!: () => void;
  api.reopen.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => review),
  );
  await act(async () => {
    show();
  });
  expect(api.reopen).toHaveBeenCalled();
  api.list.mockResolvedValue([]);
  await act(async () => {
    publishCurrentProjectId("q");
    release();
  });
  await screen.findByText("どの範囲を抽出しますか");
  expect(screen.queryByText("続きを見る")).toBeNull();
});

it("読めない提案だけを確認して破棄する", async () => {
  const broken = {
    proposalId: "bad",
    code: "NEX_D4_UNREADABLE_ENVELOPE_BROKEN",
  };
  api.reopen.mockResolvedValue({ ...review, unreadable: [broken] });
  api.discard.mockResolvedValue(broken);
  await resume();
  screen.getByText("付帯情報が壊れているため、開けません。");
  await click("この提案を破棄");
  screen.getByText("この提案を破棄します。元に戻せません。");
  expect(api.discard).not.toHaveBeenCalled();
  await click("この提案を破棄");
  expect(api.discard).toHaveBeenCalledExactlyOnceWith("p", "bad");
  await screen.findByText("候補 1");
  expect(screen.queryByText("この提案を破棄")).toBeNull();
});

it("承認後に本文が変わったら取り込みを止める", async () => {
  api.prepare.mockRejectedValue(new Error("NEX_SOURCE_BASIS_STALE: private"));
  await resume();
  await click("採用");
  await click("取り込む");
  await screen.findByText(
    "この候補を、新しい筋として作品に入れます。よろしいですか？",
  );
  await click("取り込む");
  await screen.findByText(
    "取り込めません：場面の本文が変わっています。抽出し直してください。",
  );
  expect(api.apply).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "取り込む" })).toBeNull();
});

it("準備の後に作品が替わったら取り込まない", async () => {
  api.prepare.mockImplementation(({ requestId }) => {
    publishCurrentProjectId("q");
    return {
      ok: true,
      requestId,
      preparedCommitId: "c",
      version: 0,
      operationCount: 1,
    };
  });
  await resume();
  await click("採用");
  await click("取り込む");
  await screen.findByText(
    "この候補を、新しい筋として作品に入れます。よろしいですか？",
  );
  await click("取り込む");
  await screen.findByText("どの範囲を抽出しますか");
  expect(api.apply).not.toHaveBeenCalled();
});

it("前の候補を残したまま範囲を選び直せる", async () => {
  show();
  await screen.findByText("前に出した候補があります");
  screen.getByText("続きを見ますか？");
  await click("新しく抽出");
  await screen.findByText("どの範囲を抽出しますか");
  expect(api.discard).not.toHaveBeenCalled();
});

it("候補が二十件でも引用を省かず、開き直しで推測の理由を作らない", async () => {
  api.reopen.mockResolvedValue({
    ...review,
    proposals: Array.from({ length: 20 }, (_, i) => ({
      ...row,
      proposalId: `p${i}`,
      currentRevisionId: `v${i}`,
    })),
  });
  await resume();
  screen.getByText(
    "一度に出せるのは 20 件までです。残りは、範囲を分けて抽出してください。",
  );
  screen.getByText("候補 20");
  expect(
    screen.getAllByText("根拠：「……第七桟橋、青い切符を二枚。」"),
  ).toHaveLength(20);
  expect(screen.queryByText(/^推測の理由：/)).toBeNull();
});

it("その場の推測の理由と、引用した場面ごとの入口を出す", () => {
  const quote = { ...row.quotes[0], documentRef: "D000001" };
  render(
    <SavedPlotCard
      session={{
        projectId: "p",
        current: () => true,
        authority: captureMutationAuthority("p", () => "p"),
      }}
      proposal={{
        ...row,
        proposalKey: "one",
        proposalSetId: "set",
        kind: "plot.thread.review",
        createdAt: "",
        updatedAt: "",
        latestDecision: null,
        status: "unreviewed",
        freshness: "fresh",
        quotes: [
          quote,
          {
            ...quote,
            sceneId: "other",
            sceneTitle: "帰路",
            documentRef: "D000002",
            evidenceRef: "other",
            quote: "約束を守る",
          },
        ],
      }}
      index={0}
      note="約束が続いている"
      runId="r"
      proposalSetId="set"
      openScene={api.navigate}
    />,
  );
  screen.getByText("推測の理由：約束が続いている");
  screen.getByText("根拠：「約束を守る」");
  const buttons = screen.getAllByRole("button", { name: "場面を開く" });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[1]);
  expect(api.navigate).toHaveBeenCalledWith("other");
});

it("引用をそのまま読み、却下しても場面を開ける", async () => {
  await resume();
  expect(api.reopen).toHaveBeenCalledWith(ref);
  screen.getByText("筋の名前：「港の朝の約束」");
  screen.getByText("根拠：「……第七桟橋、青い切符を二枚。」");
  await click("却下");
  expect(api.decide).toHaveBeenCalledWith({
    ...ref,
    proposalId: "one",
    revisionId: "v",
    decision: "rejected",
  });
  await screen.findByRole("button", { name: "却下", pressed: true });
  await click("場面を開く");
  expect(api.navigate.mock.calls[0][0].target).toEqual({
    kind: "scene",
    documentId: "s",
  });
});

it("確認中に同名の筋が増えたら、知らせてからもう一度確認する", async () => {
  await resume();
  await click("採用");
  await click("取り込む");
  expect(screen.queryByText(/似ています/)).toBeNull();
  api.threads.mockResolvedValue([{ name: "港の朝の約束", projectId: "p" }]);
  await click("取り込む");
  screen.getByText("今ある「港の朝の約束」と似ています");
  expect(api.prepare).not.toHaveBeenCalled();
  await click("取り込む");
  expect(api.apply).toHaveBeenCalledTimes(1);
  api.undo.mockRejectedValue(
    new Error("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE: detail"),
  );
  await click("取り消す");
  screen.getByText("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE");
  expect(screen.queryByText("取り消しました。")).toBeNull();
});

it.each([true, false])(
  "取り込みの直前に同じ名前を確かめ、確認後一度だけ取り込む：同名 %s",
  async (same) => {
    await resume();
    await click("採用");
    api.threads.mockResolvedValue([
      { name: same ? "港の朝の約束" : "港の約束", projectId: "p" },
    ]);
    await click("取り込む");
    await screen.findByText(
      "この候補を、新しい筋として作品に入れます。よろしいですか？",
    );
    expect(!!screen.queryByText("今ある「港の朝の約束」と似ています")).toBe(
      same,
    );
    expect(screen.queryByText(/港の約束」と似ています/)).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
    await click("やめる");
    await click("取り込む");
    await screen.findByText(
      "この候補を、新しい筋として作品に入れます。よろしいですか？",
    );
    let finish!: () => void;
    api.apply.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }).then(() => ({ status: "applied", commitId: "c" })),
    );
    const button = screen.getByRole("button", { name: "取り込む" });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(button).toBeDisabled();
    expect(api.prepare).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...ref,
        proposalSetId: "set",
        operations: [],
        applications: [{ proposalId: "one", revisionId: "v" }],
      }),
    );
    expect(api.apply).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await screen.findByText("取り込みました：新しい筋 1 件、印 3 件。");
    if (!same)
      api.undo.mockRejectedValue(
        new Error("NEX_PLOT_AGGREGATE_REPLAY_UNSUPPORTED: detail"),
      );
    await click("取り消す");
    expect(api.undo).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p", commitId: "c" }),
    );
    await screen.findByText(
      same ? "取り消しました。" : "NEX_PLOT_AGGREGATE_REPLAY_UNSUPPORTED",
    );
  },
);

it.each([
  [
    "stale",
    "create-new",
    "取り込めません：場面の本文が変わっています。抽出し直してください。",
  ],
  [
    "fresh",
    "bind-existing",
    "取り込めません：今ある筋に追加することは、まだできません。",
  ],
])("取り込めない理由を区別する：%s %s", async (freshness, kind, text) => {
  api.reopen.mockResolvedValue({
    ...review,
    proposals: [
      {
        ...row,
        status: "approved",
        freshness,
        payloadJson: {
          ...row.payloadJson,
          thread: { name: "旅", binding: { kind } },
        },
      },
    ],
  });
  await resume();
  screen.getByText(text);
  expect(screen.queryByRole("button", { name: "取り込む" })).toBeNull();
});
