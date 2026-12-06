// @vitest-environment happy-dom
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { CodexEntityProposalReview } from "./CodexEntityProposalReview";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexStructureExtractionReviewProjection,
} from "./codexStructureExtractionStore";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("./identityCorrectionApi", () => ({
  listIdentityCorrectionRules: mocks.list,
  createIdentityCorrectionRule: vi.fn(),
  supersedeIdentityCorrectionRule: vi.fn(),
  reapplyIdentityCorrectionRule: vi.fn(),
}));
vi.mock("./codexStructureExtractionApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codexStructureExtractionApi")>()),
  decideCodexStructureProposal: vi.fn(async () => {}),
  reviseCodexStructureProposal: vi.fn(async () => {}),
}));

function bindProposal(surface: string): CodexEntityReviewProposal {
  return {
    proposalId: "p1",
    revisionId: "rev-p1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: surface,
    proposal: bindExistingCodexEntityProposal(
      {
        narrativeEntityId: "ne-1",
        canonicalName: surface,
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "bind-existing",
          entityRef: "K0001",
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId: "p1" },
    ),
    evidence: [
      {
        anchorId: "a-1",
        quote: "引用（架空）",
        documentRef: "D000001",
        sceneId: "scene-1",
        sceneTitle: "第1章",
        method: "exact",
      },
    ],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
  };
}

function publish() {
  const projection: CodexStructureExtractionReviewProjection = {
    runId: "run-1",
    projectId: "project-a",
    workspacePath: "/workspace-a",
    openRevision: 1,
    proposalSetId: "ps-1",
    status: "completed",
    coverage: { mode: "full", windowCount: 1, completedWindows: 1, gaps: [] },
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: [bindProposal("ミラ")],
    relationProposals: [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: 1,
    relationCount: 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 0,
    catalog: {
      entities: [
        {
          ref: "K0001",
          sourceKey: "entry-hawk",
          name: "ミラ・ホーク",
          typeRef: "T0001",
          expectedVersion: 1,
          aliases: [],
        },
      ],
      types: [
        {
          ref: "T0001",
          sourceKey: "character",
          slug: "character",
          label: "人物",
        },
      ],
    },
    existingRelations: [],
  };
  const store = useCodexStructureExtractionStore.getState();
  store.setProjection(projection);
  store.selectProposal("p1");
}

describe("CodexEntityProposalReview: 次からも覚える", () => {
  beforeEach(() => {
    resetCodexStructureExtractionStoreForTests();
    mocks.list.mockReset().mockResolvedValue([]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("旗が閉じている間は、規則を読まず区画も出さない", async () => {
    publish();
    render(<CodexEntityProposalReview />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("codex-remember-rule")).not.toBeInTheDocument();
  });

  it("旗を開くと、既存の項目に結んだ提案に区画を出す（遅延 chunk）", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    publish();
    render(<CodexEntityProposalReview />);
    expect(
      await screen.findByTestId(
        "codex-remember-rule-offer",
        {},
        { timeout: 10_000 },
      ),
    ).toHaveTextContent("次の解析から「ミラ」を「ミラ・ホーク」に結びます");
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("project-a"));
  });
});
