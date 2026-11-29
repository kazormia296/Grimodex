import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MutationAuthority } from "@/features/concurrency/mutationAuthority";
import type { CodexEntityReviewProposal } from "./codexStructureExtractionStore";
import {
  carryOverCodexJudgments,
  markCarriedOverProposals,
} from "./codexStructureCarryover";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  plan: vi.fn(),
  appendDecision: vi.fn(),
  appendRevision: vi.fn(),
  reviseAndDecide: vi.fn(),
}));

vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionCodexCarryoverSource: mocks.read,
}));
vi.mock("@/application/narrative-extraction/proposalRepository", () => ({
  appendDecision: mocks.appendDecision,
  appendRevision: mocks.appendRevision,
  reviseAndDecide: mocks.reviseAndDecide,
}));
vi.mock("@/features/concurrency/mutationAuthority", () => ({
  runAuthoritativeMutation: async (
    _authority: unknown,
    mutation: () => Promise<unknown>,
  ) => ({ status: "current", value: await mutation() }),
}));
vi.mock("./extraction/carryover", () => ({ planCodexCarryover: mocks.plan }));

function review(id: string, entityRef = "K0001"): CodexEntityReviewProposal {
  return {
    proposalId: id,
    revisionId: `${id}-r1`,
    reconciliationEnvelopeDigest: `${id}-digest`,
    status: "unreviewed",
    displayTitle: id,
    proposal: {
      target: { kind: "existing", entityRef },
      payload: {
        narrativeEntityId: id,
        canonicalName: id,
        binding: { kind: "bind-existing", entityRef },
      },
    },
  } as unknown as CodexEntityReviewProposal;
}

const judgment = (proposalId: string) => ({
  source: { runId: "old-run", proposalId, carried: false },
});

const run = (
  proposals: CodexEntityReviewProposal[],
  canAddSurfaceAlias = async () => true,
) =>
  carryOverCodexJudgments({
    projectId: "p",
    folderId: "f",
    runId: "new-run",
    workspaceBinding: {} as never,
    authority: {} as MutationAuthority,
    proposals,
    ruleProposalIds: new Set(),
    catalog: { entities: [], types: [] },
    refresh: (value) => value,
    canAddSurfaceAlias,
  });

const source = { latestRunId: "old-run", judgments: [], truncated: false };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.read.mockResolvedValue(source);
  mocks.appendRevision.mockResolvedValue({ revisionId: "r2" });
  mocks.reviseAndDecide.mockResolvedValue({ revisionId: "r3" });
  mocks.appendDecision.mockResolvedValue({});
});

describe("carryOverCodexJudgments", () => {
  it("writes a decision alone, a revision alone, or both in one call", async () => {
    const both = review("both");
    mocks.plan.mockReturnValue({
      skipped: 0,
      actions: [
        {
          proposalId: "decided",
          judgment: judgment("old-1"),
          nextPayload: null,
          addsSurfaceAlias: false,
          decision: "rejected",
        },
        {
          proposalId: "edited",
          judgment: judgment("old-2"),
          nextPayload: {
            canonicalName: "renamed",
            binding: { kind: "bind-existing", entityRef: "K0002" },
          },
          addsSurfaceAlias: false,
          decision: null,
        },
        {
          proposalId: "both",
          judgment: judgment("old-3"),
          nextPayload: {
            canonicalName: "both",
            binding: both.proposal.payload.binding,
          },
          addsSurfaceAlias: false,
          decision: "deferred",
        },
      ],
    });
    const result = await run([review("decided"), review("edited"), both]);

    expect(mocks.appendDecision).toHaveBeenCalledWith({
      runId: "new-run",
      projectId: "p",
      proposalId: "decided",
      revisionId: "decided-r1",
      createdBy: "codex-structure-carryover",
      decision: "rejected",
      decisionJson: {
        source: "carryover",
        fromRunId: "old-run",
        fromProposalId: "old-1",
      },
    });
    expect(mocks.appendRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        proposalId: "edited",
        expectedCurrentRevisionId: "edited-r1",
        createdBy: "codex-structure-carryover",
        inheritReconciliationEnvelope: {
          parentRevisionId: "edited-r1",
          expectedEnvelopeDigest: "edited-digest",
        },
      }),
    );
    expect(mocks.reviseAndDecide).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "both", decision: "deferred" }),
    );
    expect(
      result.proposals.map((p) => [p.status, p.revisionId, p.carriedOver]),
    ).toEqual([
      ["rejected", "decided-r1", true],
      ["unreviewed", "r2", true],
      ["deferred", "r3", true],
    ]);
    expect(result.proposals[1]!.displayTitle).toBe("renamed");
    expect(result.bindingChanged).toBe(true);
    expect(result.notice).toEqual({
      applied: 3,
      skipped: 0,
      failed: 0,
      truncated: false,
    });
  });

  it("counts a failed write or a refused alias as not carried and goes on", async () => {
    const decide = (proposalId: string, addsSurfaceAlias = false) => ({
      proposalId,
      judgment: judgment(proposalId),
      nextPayload: addsSurfaceAlias
        ? { canonicalName: proposalId, binding: { kind: "create-new" } }
        : null,
      addsSurfaceAlias,
      decision: "rejected",
    });
    mocks.plan.mockReturnValue({
      skipped: 2,
      actions: [decide("fails"), decide("alias", true), decide("ok")],
    });
    mocks.appendDecision.mockRejectedValueOnce(new Error("stale"));
    const result = await run(
      [review("fails"), review("alias"), review("ok")],
      async () => false,
    );

    expect(mocks.reviseAndDecide).not.toHaveBeenCalled();
    expect(result.notice).toEqual({
      applied: 1,
      skipped: 2,
      failed: 2,
      truncated: false,
    });
    expect([...result.carriedProposalIds]).toEqual(["ok"]);
    expect(result.proposals[0]).toEqual(review("fails"));
  });

  it("says nothing when there is nothing to carry, unless older ones were left unread", async () => {
    mocks.plan.mockReturnValue({ skipped: 0, actions: [] });
    expect((await run([review("a")])).notice).toBeUndefined();

    mocks.read.mockResolvedValue({ ...source, truncated: true });
    expect((await run([review("a")])).notice).toEqual({
      applied: 0,
      skipped: 0,
      failed: 0,
      truncated: true,
    });
  });

  it("keeps the analysis when the earlier judgments cannot be read", async () => {
    mocks.read.mockRejectedValue(new Error("unavailable"));
    const result = await run([review("a")]);

    expect(result.proposals).toEqual([review("a")]);
    expect(result.notice).toEqual({
      applied: 0,
      skipped: 0,
      failed: 0,
      truncated: false,
      unavailable: true,
    });
    expect(mocks.appendDecision).not.toHaveBeenCalled();
  });
});

describe("markCarriedOverProposals", () => {
  it("marks only proposals of the reopened run whose judgment is entirely carried", () => {
    const projection = {
      runId: "latest",
      proposals: [review("carried"), review("touched"), review("older")],
    } as never;
    const from = (proposalId: string, runId: string, carried: boolean) => ({
      source: { runId, proposalId, carried },
    });
    const marked = markCarriedOverProposals(projection, {
      latestRunId: "latest",
      truncated: false,
      judgments: [
        from("carried", "latest", true),
        from("touched", "latest", false),
        from("older", "previous", true),
      ] as never,
    });

    expect(marked.proposals.map((p) => p.carriedOver === true)).toEqual([
      true,
      false,
      false,
    ]);
  });
});
