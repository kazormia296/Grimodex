// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexRelationHypothesis } from "@/features/narrative-extraction/ir/inferences/codexRelationHypothesis";
import { createCodexRelationProposalFromHypothesis } from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import { CodexRelationProposalReview } from "./CodexRelationProposalReview";
import { reviseCodexStructureRelation } from "./codexStructureExtractionApi";
import type { CodexRelationReviewProposal } from "./codexStructureExtractionStore";

const toastMocks = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));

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
  readonly applicability?: CodexRelationReviewProposal["applicability"];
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
    applicability: options.applicability ?? "applicable",
    displayTitle: `ライカ → ${options.forwardLabel} → ベルカ`,
    proposal,
    evidence: [],
    subjectLabel: "ライカ",
    objectLabel: "ベルカ",
  };
}

function reviewElement(
  proposals: readonly CodexRelationReviewProposal[],
  selectedProposalId: string,
) {
  return (
    <CodexRelationProposalReview
      boundToStore
      proposals={proposals}
      selectedProposalId={selectedProposalId}
    />
  );
}

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const forwardInput = () =>
  screen.getByTestId("codex-relation-forward-label") as HTMLInputElement;
const inverseInput = () =>
  screen.getByTestId("codex-relation-inverse-label") as HTMLInputElement;
const revise = () => vi.mocked(reviseCodexStructureRelation);

describe("関係の名前の打ちかけ（確定は blur・Enter・画面を閉じる時）", () => {
  beforeEach(() => {
    toastMocks.error.mockReset();
    revise().mockReset();
    revise().mockResolvedValue(undefined);
  });

  it("打つ間は送らず、Enter で 1 回だけ送る。その後の blur では送らない", async () => {
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    expect(revise()).not.toHaveBeenCalled();

    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });

    fireEvent.blur(forwardInput());
    expect(revise()).toHaveBeenCalledTimes(1);
    await act(async () => {});
  });

  it("日本語の変換中の Enter では送らず、変換が終わった後の Enter で送る", async () => {
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    const input = forwardInput();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "仲間" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(revise()).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });
    await act(async () => {});
  });

  it("変換中に欄を離れた時は、変換が終わるまで送らない", async () => {
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    const input = forwardInput();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "仲間" } });
    fireEvent.blur(input);
    expect(revise()).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });
    await act(async () => {});
  });

  it("blur が届かずに外れた時（画面を閉じた時）も、打ちかけを送る", async () => {
    const { unmount } = render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    unmount();
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });
    await act(async () => {});
  });

  it("変換中に閉じた時は、未確定の変換文字を送らず、変換の直前の値を送る", async () => {
    const { unmount } = render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.compositionStart(forwardInput());
    fireEvent.change(forwardInput(), { target: { value: "仲間か" } });
    unmount();
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });
    await act(async () => {});
  });

  it("フォーカスして離れただけでは送らない", async () => {
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.focus(forwardInput());
    fireEvent.blur(forwardInput());
    expect(revise()).not.toHaveBeenCalled();
    await act(async () => {});
  });

  it("裏の名前は打つ間は空白を残し、確定の時に整えて送る", async () => {
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(inverseInput(), { target: { value: " 仲間 " } });
    expect(inverseInput().value).toBe(" 仲間 ");

    fireEvent.blur(inverseInput());
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { inverseLabel: "仲間" },
    });
    await act(async () => {});
  });

  it("表の名前を空にして確定しても送らず、保存済みの名前に戻す", async () => {
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "" } });
    fireEvent.blur(forwardInput());
    expect(revise()).not.toHaveBeenCalled();
    expect(forwardInput().value).toBe("師匠");
    await act(async () => {});
  });

  it("保存中に打ち直した分は残り、送り終えた後の確定で送られる", async () => {
    const first = deferred();
    revise().mockReturnValueOnce(first.promise);
    const { rerender } = render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "A" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.change(forwardInput(), { target: { value: "AB" } });

    // store が「A」を反映した後に 1 件目が解決する。打ち直した「AB」は残る。
    rerender(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "A" })],
        "rel-1",
      ),
    );
    await act(async () => first.resolve());
    expect(forwardInput().value).toBe("AB");

    const second = deferred();
    revise().mockReturnValueOnce(second.promise);
    fireEvent.blur(forwardInput());
    expect(revise()).toHaveBeenCalledTimes(2);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "AB" },
    });

    rerender(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "AB" })],
        "rel-1",
      ),
    );
    await act(async () => second.resolve());
    expect(forwardInput().value).toBe("AB");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("一致で欄が無くなった後は、送信中の残りを通知せず送らない", async () => {
    const first = deferred();
    revise().mockReturnValueOnce(first.promise);
    const { rerender } = render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.change(forwardInput(), { target: { value: "仲間の" } });

    rerender(
      reviewElement(
        [
          relationReview({
            id: "rel-1",
            forwardLabel: "仲間",
            applicability: "already-satisfied",
          }),
        ],
        "rel-1",
      ),
    );
    expect(screen.queryByTestId("codex-relation-editor")).toBeNull();

    await act(async () => first.resolve());
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("一致の後に、先に送った直しが拒まれても通知しない", async () => {
    const first = deferred();
    const second = deferred();
    revise()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { rerender } = render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    fireEvent.change(forwardInput(), { target: { value: "仲間の" } });
    fireEvent.blur(forwardInput());
    expect(revise()).toHaveBeenCalledTimes(2);

    rerender(
      reviewElement(
        [
          relationReview({
            id: "rel-1",
            forwardLabel: "仲間",
            applicability: "already-satisfied",
          }),
        ],
        "rel-1",
      ),
    );
    await act(async () => first.resolve());
    await act(async () =>
      second.reject(
        new Error("Cannot revise already-satisfied Relation rel-1"),
      ),
    );
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("一致していない関係の保存の失敗は、従来どおり知らせる", async () => {
    revise().mockRejectedValueOnce(
      new Error("NEX_PROPOSAL_REVISION_CONFLICT: x"),
    );
    render(
      reviewElement(
        [relationReview({ id: "rel-1", forwardLabel: "師匠" })],
        "rel-1",
      ),
    );
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });
    fireEvent.keyDown(forwardInput(), { key: "Enter" });
    await act(async () => {});
    expect(toastMocks.error).toHaveBeenCalledWith("関係の保存に失敗しました");
  });

  it("提案を切り替えると、打ちかけは前の提案へ送られ、次の提案の欄には混ざらない", async () => {
    const proposals = [
      relationReview({ id: "rel-1", forwardLabel: "師匠" }),
      relationReview({ id: "rel-2", forwardLabel: "友人" }),
    ];
    const { rerender } = render(reviewElement(proposals, "rel-1"));
    fireEvent.change(forwardInput(), { target: { value: "仲間" } });

    rerender(reviewElement(proposals, "rel-2"));
    expect(revise()).toHaveBeenCalledTimes(1);
    expect(revise()).toHaveBeenLastCalledWith({
      proposalId: "rel-1",
      patch: { forwardLabel: "仲間" },
    });
    expect(forwardInput().value).toBe("友人");
    await act(async () => {});
  });
});
