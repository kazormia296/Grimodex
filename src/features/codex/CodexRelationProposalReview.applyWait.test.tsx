// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { CodexRelationProposalReview } from "./CodexRelationProposalReview";
import {
  decideCodexStructureProposal,
  reviseCodexStructureRelation,
  swapCodexStructureRelationEndpoints,
} from "./codexStructureExtractionApi";
import {
  relationEditWaitPolicy,
  settleRelationEdits,
} from "./relationEditQueue";
import {
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexRelationReviewProposal,
} from "./codexStructureExtractionStore";

const toastMocks = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));

const projectMocks = vi.hoisted(() => ({ id: "p1" }));
vi.mock("@/features/project/projectStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/project/projectStore")>()),
  getCurrentProjectId: () => projectMocks.id,
}));

vi.mock("./codexStructureExtractionApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codexStructureExtractionApi")>()),
  decideCodexStructureProposal: vi.fn(async () => {}),
  swapCodexStructureRelationEndpoints: vi.fn(async () => {}),
  reviseCodexStructureRelation: vi.fn(async () => {}),
}));

const hypothesis: CodexRelationHypothesis = {
  hypothesisId: "h-rel-1",
  observationRefs: ["obs-1"],
  subjectResolved: true,
  objectResolved: true,
  payload: {
    subjectEntityId: "ne-1",
    objectEntityId: "ne-2",
    predicate: "師匠",
    family: "social",
    validity: "current",
    directionality: "directed",
    forwardLabelSuggestion: "師匠",
    inverseLabelSuggestion: "弟子",
  },
  epistemic: {
    polarity: "affirmed",
    commitment: "story-fact",
    support: "direct",
    narrativeFrame: "primary",
  },
};

function relationReview(options: {
  readonly id: string;
  readonly forwardLabel: string;
}): CodexRelationReviewProposal {
  const proposal = createCodexRelationProposalFromHypothesis({
    hypothesis,
    gate: { kind: "proposal", validity: "current" },
    logicalRef: options.id,
    relation: {
      relationType: options.forwardLabel,
      directionality: "directed",
      forwardLabel: options.forwardLabel,
      inverseLabel: "弟子",
    },
    dependencyProposalIds: [],
    createId: () => options.id,
  });
  if (!proposal) throw new Error("expected relation proposal");
  return {
    proposalId: proposal.proposalId,
    revisionId: `rev-${options.id}`,
    proposalKey: `key-${options.id}`,
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: `ライカ → ${options.forwardLabel} → ベルカ`,
    proposal,
    evidence: [],
    subjectLabel: "ライカ",
    objectLabel: "ベルカ",
  };
}

function reviewElement(proposals: readonly CodexRelationReviewProposal[]) {
  return (
    <CodexRelationProposalReview
      boundToStore
      proposals={proposals}
      selectedProposalId="rel-1"
    />
  );
}

/**
 * 送信の解決を試験から切り替える。試験が途中で落ちても、解けないまま後続の試験へ送信中の数を
 * 残さないよう、後始末で未解決のものを解く。
 */
const unresolvedSaves: (() => void)[] = [];
afterEach(() => {
  for (const release of unresolvedSaves.splice(0)) release();
});

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let release!: () => void;
  const promise = new Promise<void>((res) => {
    release = () => res();
  });
  unresolvedSaves.push(release);
  return { promise, resolve: release };
}

const forwardInput = () =>
  screen.getByTestId("codex-relation-forward-label") as HTMLInputElement;
const approveButton = () =>
  screen.getByTestId("codex-relation-approve-rel-1") as HTMLButtonElement;
const revise = () => vi.mocked(reviseCodexStructureRelation);
const decide = () => vi.mocked(decideCodexStructureProposal);
const swap = () => vi.mocked(swapCodexStructureRelationEndpoints);

/** 送った後の解決（複数の非同期の段）を、マクロタスクまで流しきる。 */
function flushAll() {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 確認の画面（store の投影）を、空の一覧で置く。画面が変わる時の確認に使う。 */
function publishEmptyReview(runId: string) {
  useCodexStructureExtractionStore.getState().setProjection({
    runId,
    projectId: "p1",
    workspacePath: "/w",
    openRevision: 1,
    proposalSetId: "ps-1",
    folderId: "f1",
    status: "completed",
    coverage: {},
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    },
    proposals: [],
    relationProposals: [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: 0,
    relationCount: 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 0,
    catalog: null,
  });
}

describe("関係の承認は、送信中の名前の直しが済んでから行う", () => {
  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
    projectMocks.id = "p1";
    toastMocks.error.mockReset();
    revise().mockReset();
    revise().mockResolvedValue(undefined);
    decide().mockReset();
    decide().mockResolvedValue(undefined);
    swap().mockReset();
    swap().mockResolvedValue(undefined);
  });

  it("名前を直していなければ、待たずに承認する", async () => {
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.click(approveButton());
    await flushAll();

    expect(revise()).not.toHaveBeenCalled();
    expect(decide()).toHaveBeenCalledTimes(1);
    expect(decide()).toHaveBeenCalledWith({
      proposalId: "rel-1",
      status: "approved",
      kind: "relation",
    });
  });

  it("送信中の直しが済むまで承認せず、済んだ後の名前で承認する", async () => {
    const save = deferred();
    let savedLabel: string | undefined;
    revise().mockImplementation(async (args) => {
      await save.promise;
      savedLabel = args.patch.forwardLabel;
    });
    let approvedLabel: string | undefined;
    decide().mockImplementation(async () => {
      approvedLabel = savedLabel;
    });
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    expect(revise()).toHaveBeenCalledTimes(1);

    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    save.resolve();
    await flushAll();
    expect(decide()).toHaveBeenCalledTimes(1);
    expect(approvedLabel).toBe("仲間");
  });

  it("まだ送っていない名前も、承認の前に送ってから待つ", async () => {
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    expect(revise()).not.toHaveBeenCalled();

    fireEvent.click(approveButton());
    await flushAll();
    expect(revise()).toHaveBeenCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });
    expect(decide()).not.toHaveBeenCalled();

    save.resolve();
    await flushAll();
    expect(decide()).toHaveBeenCalledTimes(1);
  });

  it("直しの保存が失敗したら承認せず、入力した名前を残す", async () => {
    revise().mockRejectedValue(new Error("save failed"));
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    await flushAll();
    expect(toastMocks.error).toHaveBeenCalledTimes(1);

    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();
    expect(forwardInput().value).toBe("仲間");
  });

  it("待つ間に確認の画面が変わったら、承認しない", async () => {
    publishEmptyReview("run-1");
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    useCodexStructureExtractionStore.getState().clearProjection();
    save.resolve();
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();
  });

  it("上限までに送信が済まない時は承認せず、承認ボタンを押せる状態に戻して知らせる", async () => {
    const limit = relationEditWaitPolicy.limitMs;
    relationEditWaitPolicy.limitMs = 20;
    try {
      publishEmptyReview("run-1");
      revise().mockImplementation(() => deferred().promise);
      render(
        reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
      );

      fireEvent.change(forwardInput(), { target: { value: "仲間" } });
      fireEvent.keyDown(forwardInput(), { key: "Enter" });
      fireEvent.click(approveButton());
      await waitFor(() => expect(approveButton()).not.toBeDisabled());

      expect(decide()).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
    } finally {
      relationEditWaitPolicy.limitMs = limit;
    }
  });

  it("上限を超えた後も、送信が済むまで押し直しは承認しない", async () => {
    const limit = relationEditWaitPolicy.limitMs;
    relationEditWaitPolicy.limitMs = 20;
    try {
      publishEmptyReview("run-1");
      const save = deferred();
      revise().mockImplementation(() => save.promise);
      render(
        reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
      );

      fireEvent.change(forwardInput(), { target: { value: "仲間" } });
      fireEvent.keyDown(forwardInput(), { key: "Enter" });
      fireEvent.click(approveButton());
      await waitFor(() => expect(approveButton()).not.toBeDisabled());
      fireEvent.click(approveButton());
      await waitFor(() => expect(approveButton()).not.toBeDisabled());
      expect(decide()).not.toHaveBeenCalled();
      expect(toastMocks.error).toHaveBeenCalledTimes(2);

      save.resolve();
      await flushAll();
      fireEvent.click(approveButton());
      await flushAll();
      expect(decide()).toHaveBeenCalledTimes(1);
    } finally {
      relationEditWaitPolicy.limitMs = limit;
    }
  });

  it("保存が失敗した後にもう一度承認を押すと、入力した名前を送り直してから承認する", async () => {
    publishEmptyReview("run-1");
    revise().mockRejectedValueOnce(new Error("save failed"));
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    fireEvent.click(approveButton());
    await flushAll();
    expect(revise()).toHaveBeenCalledTimes(2);
    expect(revise().mock.calls[1][0].patch.forwardLabel).toBe("仲間");
    expect(decide()).toHaveBeenCalledTimes(1);
  });

  it("別の確認の画面で送った直しは、承認の待ちの対象にしない", async () => {
    publishEmptyReview("run-1");
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    publishEmptyReview("run-2");

    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).toHaveBeenCalledTimes(1);
  });

  it("端の入れ替えの送信中も、承認は送信が済んでから行う", async () => {
    publishEmptyReview("run-1");
    const save = deferred();
    swap().mockImplementation(() => save.promise);
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.click(screen.getByTestId("codex-relation-swap-endpoints"));
    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    save.resolve();
    await flushAll();
    expect(decide()).toHaveBeenCalledTimes(1);
  });

  function setStoreRelationProposals(
    relationProposals: readonly CodexRelationReviewProposal[],
  ) {
    const projection = useCodexStructureExtractionStore.getState().projection;
    if (!projection) throw new Error("projection を準備できていません");
    useCodexStructureExtractionStore.setState({
      projection: { ...projection, relationProposals: [...relationProposals] },
    });
  }

  it("待つ間の名前の保存で関係が登録済みになったら、承認も保存失敗の知らせもしない", async () => {
    publishEmptyReview("run-1");
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    decide().mockRejectedValue(new Error("already-satisfied"));
    const proposal = relationReview({ id: "rel-1", forwardLabel: "師匠" });
    render(reviewElement([proposal]));

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    // 名前の保存が済み、関係は既存の関係と一致して登録済みになった
    setStoreRelationProposals([
      { ...proposal, applicability: "already-satisfied" },
    ]);
    save.resolve();
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("待つ間に作品が切り替わったら、承認しない", async () => {
    publishEmptyReview("run-1");
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    projectMocks.id = "p2";
    save.resolve();
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("名前欄が変換中なら、承認も送信もせず、変換が終わった後に名前を送る", async () => {
    publishEmptyReview("run-1");
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.compositionStart(forwardInput());
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.click(approveButton());
    await flushAll();
    expect(revise()).not.toHaveBeenCalled();
    expect(decide()).not.toHaveBeenCalled();

    fireEvent.compositionEnd(forwardInput());
    await flushAll();
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(decide()).not.toHaveBeenCalled();
  });

  it("まとめての適用の待ち中は、名前の欄を触れなくする", () => {
    publishEmptyReview("run-1");
    const proposals = [relationReview({ id: "rel-1", forwardLabel: "師匠" })];
    const view = render(reviewElement(proposals));
    expect(forwardInput().disabled).toBe(false);

    view.rerender(
      <CodexRelationProposalReview
        boundToStore
        applying
        proposals={proposals}
        selectedProposalId="rel-1"
      />,
    );
    expect(forwardInput().disabled).toBe(true);
  });

  // 押した承認は、画面を閉じても送り切る（基点は押した時点で送っていたため、承認が消えない）。
  it("待つ間に画面を閉じても、待ちが明けたら押した承認は送られる", async () => {
    publishEmptyReview("run-1");
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    const view = render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.click(approveButton());
    await flushAll();
    expect(decide()).not.toHaveBeenCalled();

    view.unmount();
    save.resolve();
    await flushAll();
    expect(decide()).toHaveBeenCalledTimes(1);
    expect(decide().mock.calls[0]?.[0]).toMatchObject({
      proposalId: "rel-1",
      status: "approved",
      kind: "relation",
    });
  });

  // 作品の ID が同じでも、作業場（path・開き直しの番号）が替わったら、待ち明けに承認は書かない。
  it("待つ間に作業場を切り替えたら、同じ作品 ID でも、待ち明けに承認は書かない", async () => {
    setCurrentWorkspaceIdentity({ path: "/w1", openRevision: 1 });
    try {
      publishEmptyReview("run-1");
      const save = deferred();
      revise().mockImplementation(() => save.promise);
      render(
        reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
      );

      fireEvent.change(forwardInput(), { target: { value: "仲間" } });
      fireEvent.keyDown(forwardInput(), { key: "Enter" });
      fireEvent.click(approveButton());
      await flushAll();
      expect(decide()).not.toHaveBeenCalled();

      // 別の作業場に替わる（作品の ID は p1 のまま）。
      setCurrentWorkspaceIdentity({ path: "/w2", openRevision: 2 });
      save.resolve();
      await flushAll();
      expect(decide()).not.toHaveBeenCalled();
    } finally {
      setCurrentWorkspaceIdentity(null);
    }
  });

  it.each([
    {
      label: "判断（却下）",
      send: decide,
      press: () =>
        fireEvent.click(screen.getByRole("button", { name: "拒否" })),
    },
    {
      label: "名前の直し",
      send: revise,
      press: () => {
        fireEvent.change(forwardInput(), { target: { value: "仲間" } });
        fireEvent.keyDown(forwardInput(), { key: "Enter" });
      },
    },
    {
      label: "端の入れ替え",
      send: swap,
      press: () =>
        fireEvent.click(screen.getByTestId("codex-relation-swap-endpoints")),
    },
  ])(
    "$labelを書かなかった時（false）は成功にせず、知らせも出さない。書いた時は成功のまま",
    async ({ send, press }) => {
      publishEmptyReview("run-1");
      render(
        reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
      );
      send().mockResolvedValueOnce(false);
      press();
      await expect(
        settleRelationEdits({ includeDecisions: true }),
      ).resolves.toBe("failed");
      await flushAll();
      expect(toastMocks.error).not.toHaveBeenCalled();

      press();
      await expect(
        settleRelationEdits({ includeDecisions: true }),
      ).resolves.toBe("saved");
      expect(send()).toHaveBeenCalledTimes(2);
    },
  );

  it("待つ間に二度押しされても、承認は 1 回だけ行う", async () => {
    const save = deferred();
    revise().mockImplementation(() => save.promise);
    render(
      reviewElement([relationReview({ id: "rel-1", forwardLabel: "師匠" })]),
    );

    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.click(approveButton());
    fireEvent.click(approveButton());
    await flushAll();

    save.resolve();
    await flushAll();
    expect(decide()).toHaveBeenCalledTimes(1);
  });
});
