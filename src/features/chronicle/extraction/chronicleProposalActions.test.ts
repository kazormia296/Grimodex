import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHRONICLE_EXTRACT_ARTIFACT_KINDS as kinds } from "@/application/narrative-extraction/extractionContract";
import type {
  PrepareCommitPayload,
  ReviewBundleProposalApplication,
} from "@/application/narrative-extraction/nativeApi";
import {
  CHRONICLE_EVENT_PROPOSAL_KIND,
  type CreateChronicleEventProposalPayloadV1,
} from "@/features/narrative-extraction/proposals/chronicleEventProposal";
import { IpcInvokeError } from "@/lib/tauri";

const { currentProject, invoke, listEvents, loadProjectNarrativeSourceRows } =
  vi.hoisted(() => ({
    currentProject: { value: "" },
    invoke: vi.fn(),
    listEvents: vi.fn(),
    loadProjectNarrativeSourceRows: vi.fn(),
  }));

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke,
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => currentProject.value,
}));
vi.mock("../api", () => ({ listEvents }));
vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/api")>()),
  loadProjectNarrativeSourceRows,
}));

import {
  approveAndApplyChronicleProposal,
  getChronicleProposalActionTarget,
  recordChronicleProposalRejectionOrHold,
  resolveChronicleProposalCandidates,
  resolveChronicleProposalDuplicate,
  retryChronicleProposalApply,
} from "./chronicleProposalActions";

const ref = {
  projectId: "project",
  runId: "run",
  proposalId: "p1",
  revisionId: "r1",
};
const bound = { ...ref, proposalSetId: "set" };
const commands = {
  bundle: "narrative_extraction_get_run_review_bundle",
  revise: "narrative_extraction_create_human_derived_revision",
  decide: "narrative_extraction_append_human_decision",
  prepare: "narrative_extraction_prepare_commit",
  apply: "narrative_extraction_apply_commit",
};
const proposalPayload: CreateChronicleEventProposalPayloadV1 = {
  eventId: "event-1",
  title: "The gate opens",
  note: null,
  actuality: "actual",
  significance: "scene-level",
  evidenceAnchorIds: ["anchor-1", "anchor-2", "anchor-3"],
  evidenceDocumentRefs: ["D1", "D2"],
  disclosure: { secret: false, revealDocumentRef: "D1" },
  unresolvedMetadata: {
    participantSurfaces: [],
    locationSurface: null,
    temporalExpressions: [],
  },
};
const timeline: string[] = [];
const readBundle = vi.fn();
const revise = vi.fn();
const decide = vi.fn();
const prepare = vi.fn<(payload: PrepareCommitPayload) => Promise<unknown>>();
const apply = vi.fn();

function bundle({
  secret = false,
  revisionId = ref.revisionId,
  title = proposalPayload.title,
  probable = false,
  current = false,
  approved = false,
  proposalSetId = "set",
  application,
}: {
  secret?: boolean;
  revisionId?: string;
  title?: string;
  probable?: boolean;
  current?: boolean;
  approved?: boolean;
  proposalSetId?: string;
  application?: ReviewBundleProposalApplication;
} = {}) {
  const artifact = (artifactKind: string, payloadJson: object) => ({
    runId: ref.runId,
    artifactKind,
    payloadJson,
    payloadStorage: "inline-json",
  });
  return {
    projectId: ref.projectId,
    runId: ref.runId,
    proposalSet: {
      proposalSetId: "set",
      projectId: ref.projectId,
      runId: ref.runId,
      setKind: "chronicle.extract.review@1",
    },
    proposals: [
      {
        proposalId: ref.proposalId,
        proposalSetId,
        currentRevisionId: revisionId,
        kind: CHRONICLE_EVENT_PROPOSAL_KIND,
        proposalKey: "event-1:0",
        payloadJson: {
          ...proposalPayload,
          title,
          disclosure: { ...proposalPayload.disclosure, secret },
        },
        reconciliationEnvelopeSchemaVersion: 2,
        reconciliationEnvelopeDigest: "parent-envelope",
        status: approved ? "approved" : "unreviewed",
        application,
        latestDecision: approved
          ? {
              revisionId,
              proposalId: ref.proposalId,
              decision: "approved",
              actorKind: "human",
              decisionJson: {},
            }
          : null,
      },
      { proposalId: "undecided-sibling", status: "unreviewed" },
      { proposalId: "held-sibling", status: "held" },
    ],
    artifacts: [
      artifact(kinds.proposals, {
        proposalSetId: "set",
        planned: [
          {
            proposal: proposalPayload,
            match: { status: probable ? "probable-duplicate" : "none" },
          },
        ],
      }),
      artifact(kinds.snapshot, {
        ...(current && {
          existingEventsCatalog: {
            kind: "chronicle.existing-events-catalog@1",
            events: [],
          },
        }),
        snapshot: {
          documents: ["D1", "D2"].map((doc, i) => ({
            ref: doc,
            sourceKey: `project:scene:scene-${i + 1}`,
            origin: {
              kind: "project-node",
              nodeId: `scene-${i + 1}`,
              sourceVersion: i + 5,
              sourceUpdatedAt: "before",
            },
          })),
        },
      }),
      artifact(kinds.resolvedEvidence, {
        anchors: [
          { id: "anchor-1", documentRef: "D1" },
          { id: "anchor-2", documentRef: "D1" },
          { id: "anchor-3", documentRef: "D2" },
        ],
      }),
    ],
  };
}

const neighborChanged = new Error("NEX_ORDER_NEIGHBOR_CHANGED: tail moved");
const duplicateRequired = new Error(
  "NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED: Proposal 'p1' revision 'r1' requires create-as-new approval",
);
const reviewOnly = new Error(
  "NARRATIVE_REVIEW_ONLY: domain apply requires manual-apply or automatic runtime mode",
);

beforeEach(() => {
  currentProject.value = ref.projectId;
  for (const mock of [
    invoke,
    listEvents,
    loadProjectNarrativeSourceRows,
    readBundle,
    revise,
    decide,
    prepare,
    apply,
  ])
    mock.mockReset();
  timeline.length = 0;
  const handlers = {
    [commands.bundle]: readBundle,
    [commands.revise]: revise,
    [commands.decide]: decide,
    [commands.prepare]: prepare,
    [commands.apply]: apply,
  };
  invoke.mockImplementation(
    (command: string, { payload }: { payload: unknown }) => {
      timeline.push(command);
      const handler = handlers[command];
      if (!handler) throw new Error(`Unexpected command ${command}`);
      return handler(payload as PrepareCommitPayload);
    },
  );
  listEvents.mockImplementation(async () => {
    timeline.push("list-events");
    return [];
  });
  readBundle.mockResolvedValue(bundle());
  revise.mockResolvedValue({
    revisionId: "r2",
    reconciliationEnvelopeDigest: "child-envelope",
  });
  decide.mockResolvedValue({});
  prepare.mockResolvedValue({
    ok: true,
    preparedCommitId: "prepared",
    version: 7,
  });
  apply.mockResolvedValue({ commitId: "commit", status: "applied" });
});

describe("single Chronicle proposal", () => {
  it("returns stale before calling Native for a card from another project", async () => {
    currentProject.value = "other-project";
    const stale = { kind: "stale", ref };
    await expect(getChronicleProposalActionTarget(ref)).resolves.toEqual(stale);
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toEqual(stale);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns stale without writing if the project changes during the bundle read", async () => {
    readBundle.mockImplementationOnce(async () => {
      currentProject.value = "other-project";
      return bundle({ secret: true });
    });
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toEqual({
      kind: "stale",
      ref,
    });
    expect(timeline).toEqual([commands.bundle]);
  });

  it("reports a successful apply if the project changes as it completes", async () => {
    apply.mockImplementationOnce(async () => {
      currentProject.value = "other-project";
      return { commitId: "commit", status: "applied" };
    });
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "applied",
      commitId: "commit",
      applied: true,
    });
  });

  it("binds the target to the specified project, run, set and current revision", async () => {
    await expect(getChronicleProposalActionTarget(ref)).resolves.toMatchObject({
      kind: "target",
      target: { ref: bound, payload: proposalPayload },
    });
    expect(readBundle).toHaveBeenCalledExactlyOnceWith({
      projectId: "project",
      runId: "run",
    });
  });

  it.each([
    { requested: { ...ref, revisionId: "old" }, returned: bundle() },
    { requested: { ...ref, runId: "other" }, returned: bundle() },
    { requested: { ...ref, proposalSetId: "other" }, returned: bundle() },
    { requested: ref, returned: bundle({ proposalSetId: "other" }) },
    { requested: { ...ref, proposalId: "missing" }, returned: bundle() },
  ])(
    "returns stale without writing for $requested",
    async ({ requested, returned }) => {
      readBundle.mockResolvedValue(returned);
      await expect(
        approveAndApplyChronicleProposal(requested),
      ).resolves.toEqual({ kind: "stale", ref: requested });
      expect(timeline).toEqual([commands.bundle]);
    },
  );

  it("revises secret, approves the returned child and applies only that child", async () => {
    readBundle.mockResolvedValue(bundle({ secret: true }));
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "applied",
      ref: { ...bound, revisionId: "r2" },
      commitId: "commit",
    });
    expect(timeline).toEqual([
      commands.bundle,
      commands.revise,
      commands.decide,
      "list-events",
      commands.prepare,
      commands.apply,
    ]);
    expect(revise).toHaveBeenCalledExactlyOnceWith({
      projectId: "project",
      request: {
        proposalId: "p1",
        expectedCurrentRevisionId: "r1",
        parentRevisionId: "r1",
        expectedParentEnvelopeDigest: "parent-envelope",
        proposalPayload,
        adapter: { id: "chronicle.scene-event", version: "1" },
        surfaceId: "chronicle-review",
      },
    });
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      ...ref,
      revisionId: "r2",
      decision: "approved",
      decisionJson: undefined,
      createdBy: "chronicle-extract-dialog",
    });
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      projectId: "project",
      runId: "run",
      proposalSetId: "set",
      expectedTailOrdinal: null,
      requestId: expect.any(String),
      sessionId: expect.any(String),
      planDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      surface: "chronicle.extract",
      applications: [{ proposalId: "p1", revisionId: "r2" }],
      operations: [
        {
          kind: "chronicle.event.create",
          proposalId: "p1",
          revisionId: "r2",
          payload: {
            eventId: "event-1",
            title: proposalPayload.title,
            note: null,
            kind: "generic",
            precision: "unknown",
            placement: { mode: "append-tail", afterOrdinal: null },
            secret: false,
            revealSceneId: null,
            evidenceSceneLinks: [
              {
                sceneId: "scene-1",
                expectedSceneVersion: 5,
                evidenceAnchorIds: ["anchor-1", "anchor-2"],
              },
              {
                sceneId: "scene-2",
                expectedSceneVersion: 6,
                evidenceAnchorIds: ["anchor-3"],
              },
            ],
            detail: null,
            primaryCodexId: null,
            locationCodexId: null,
            participants: [],
            startTime: null,
            endTime: null,
            startGranularity: "none",
            endGranularity: "none",
          },
        },
      ],
    });
    const prepared = prepare.mock.calls[0][0];
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      projectId: "project",
      preparedCommitId: "prepared",
      requestId: prepared.requestId,
      sessionId: prepared.sessionId,
      expectedVersion: 7,
    });
  });

  it("skips revision for an unmarked proposal and uses the project's maximum ordinal", async () => {
    listEvents.mockImplementationOnce(async () => {
      timeline.push("list-events");
      return [{ ordinal: "a1" }, { ordinal: "a9" }, { ordinal: "b0" }];
    });
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "applied",
    });
    expect(timeline).toEqual([
      commands.bundle,
      commands.decide,
      "list-events",
      commands.prepare,
      commands.apply,
    ]);
    expect(listEvents).toHaveBeenCalledExactlyOnceWith("project");
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTailOrdinal: "b0",
        applications: [{ proposalId: "p1", revisionId: "r1" }],
      }),
    );
  });

  it.each([
    { stage: "prepare", error: reviewOnly, reason: "review-only" },
    { stage: "apply", error: reviewOnly, reason: "review-only" },
    {
      stage: "prepare",
      error: new Error(
        "NARRATIVE_ENGINE_DISABLED: narrative engine hard-disabled",
      ),
      reason: "engine-disabled",
    },
  ] as const)(
    "reports approval without applying when $reason is enforced at $stage",
    async ({ stage, error, reason }) => {
      (stage === "prepare" ? prepare : apply).mockRejectedValueOnce(
        new IpcInvokeError(commands[stage], {
          code: "UNKNOWN",
          message: error.message,
          retryable: false,
          outcome: "failed",
        }),
      );
      await expect(approveAndApplyChronicleProposal(ref)).resolves.toEqual({
        kind: "approved-not-applied",
        ref: bound,
        reason,
        applied: false,
        approvalRecorded: true,
      });
      expect(timeline).toEqual([
        commands.bundle,
        commands.decide,
        "list-events",
        commands.prepare,
        ...(stage === "apply" ? [commands.apply] : []),
      ]);
    },
  );

  it("reports an existing approval when a retry is refused in review-only mode", async () => {
    readBundle.mockResolvedValue(bundle({ approved: true }));
    prepare.mockRejectedValueOnce(reviewOnly);

    await expect(retryChronicleProposalApply(ref)).resolves.toEqual({
      kind: "approved-not-applied",
      ref: bound,
      reason: "review-only",
      applied: false,
      approvalRecorded: true,
    });
    expect(timeline).toEqual([
      commands.bundle,
      "list-events",
      commands.prepare,
    ]);
  });

  it.each([
    ["same revision", "prepare"],
    ["same revision", "apply"],
    ["missing record", "prepare"],
    ["different revision", "prepare"],
    ["compensation", "prepare"],
    ["failed read", "prepare"],
  ] as const)(
    "checks the application after a %s refusal at %s",
    async (record, stage) => {
      readBundle.mockResolvedValueOnce(bundle({ approved: true }));
      const application: ReviewBundleProposalApplication = {
        commitId: "confirmed-commit",
        revisionId:
          record === "different revision" ? "old-revision" : ref.revisionId,
        applicationKind: record === "compensation" ? "compensation" : "normal",
        appliedEntityKind: "chronicle-event",
        appliedEntityId: "event-1",
        createdAt: "2026-12-07",
        compensatesApplicationId: null,
      };
      if (record === "failed read") {
        readBundle.mockRejectedValueOnce(new Error("bundle read failed"));
      } else {
        readBundle.mockResolvedValueOnce(
          bundle({
            approved: true,
            application: record === "missing record" ? undefined : application,
          }),
        );
      }
      (stage === "prepare" ? prepare : apply).mockRejectedValueOnce(
        new Error("NEX_PROPOSAL_ALREADY_APPLIED: proposal was applied"),
      );

      await expect(retryChronicleProposalApply(ref)).resolves.toEqual(
        record === "same revision"
          ? {
              kind: "already-applied",
              ref: bound,
              applied: true,
              commitId: application.commitId,
            }
          : { kind: "stale", ref: bound },
      );
      const scope = { projectId: ref.projectId, runId: ref.runId };
      expect(readBundle.mock.calls).toEqual([[scope], [scope]]);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledTimes(stage === "apply" ? 1 : 0);
    },
  );

  it.each(["NARRATIVE_APPROVAL_REQUIRED", "NARRATIVE_RUNTIME_POLICY_CONFLICT"])(
    "reports %s as a failure after approval",
    async (code) => {
      prepare.mockRejectedValueOnce(new Error(`${code}: refused`));
      await expect(
        approveAndApplyChronicleProposal(ref),
      ).resolves.toMatchObject({
        kind: "failed",
        stage: "prepare",
        code,
        applied: false,
        approvalRecorded: true,
        retry: "apply-only",
      });
      expect(timeline).toEqual([
        commands.bundle,
        commands.decide,
        "list-events",
        commands.prepare,
      ]);
    },
  );

  it("reports failure when a review-only refusal prevents recording approval", async () => {
    decide.mockRejectedValueOnce(reviewOnly);

    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "decision",
      code: "NARRATIVE_REVIEW_ONLY",
      applied: false,
      approvalRecorded: false,
      retry: "approve",
    });
    expect(timeline).toEqual([commands.bundle, commands.decide]);
  });

  it.each(["prepare", "apply"] as const)(
    "re-reads the tail once after a refusal at %s",
    async (stage) => {
      listEvents.mockImplementationOnce(async () => {
        timeline.push("list-events");
        return [];
      });
      listEvents.mockImplementationOnce(async () => {
        timeline.push("list-events");
        return [{ ordinal: "a0" }];
      });
      (stage === "prepare" ? prepare : apply).mockRejectedValueOnce(
        neighborChanged,
      );
      await expect(
        approveAndApplyChronicleProposal(ref),
      ).resolves.toMatchObject({ kind: "applied" });
      expect(timeline).toEqual([
        commands.bundle,
        commands.decide,
        "list-events",
        commands.prepare,
        ...(stage === "apply" ? [commands.apply] : []),
        "list-events",
        commands.prepare,
        commands.apply,
      ]);
      const [first, second] = prepare.mock.calls.map(([payload]) => payload);
      expect(first.expectedTailOrdinal).toBeNull();
      expect(second.expectedTailOrdinal).toBe("a0");
      expect(second.requestId).not.toBe(first.requestId);
      expect(second.sessionId).toBe(first.sessionId);
      expect(second.planDigest).not.toBe(first.planDigest);
      expect(second.operations).toEqual(first.operations);
    },
  );

  it("returns the second tail refusal without attempting a third prepare", async () => {
    apply.mockRejectedValueOnce(neighborChanged);
    prepare
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(neighborChanged);
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "prepare",
      code: "NEX_ORDER_NEIGHBOR_CHANGED",
      approvalRecorded: true,
      applied: false,
      retry: "apply-only",
    });
    expect(listEvents).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("preserves approval after Apply fails and retries only the commit", async () => {
    apply.mockRejectedValueOnce(new Error("NEX_COMMIT_INVALIDATED: refused"));
    const result = await approveAndApplyChronicleProposal(ref);
    expect(result).toMatchObject({
      kind: "failed",
      ref: bound,
      stage: "apply",
      applied: false,
      approvalRecorded: true,
      retry: "apply-only",
    });
    expect(listEvents).toHaveBeenCalledTimes(1);
    readBundle.mockResolvedValue(bundle({ approved: true }));
    timeline.length = 0;
    await expect(
      retryChronicleProposalApply(result.ref),
    ).resolves.toMatchObject({ kind: "applied" });
    expect(timeline).toEqual([
      commands.bundle,
      "list-events",
      commands.prepare,
      commands.apply,
    ]);
  });

  it("identifies the evidence scene named by a source or scene version refusal", async () => {
    prepare.mockRejectedValueOnce(
      new Error(
        "NEX_SOURCE_BASIS_STALE: source 'project:scene:scene-2' expected 'old' but found 'new'",
      ),
    );
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "prepare",
      applied: false,
      approvalRecorded: true,
      retry: "reextract-or-reject",
      evidenceChanged: true,
      changedSceneIds: ["scene-2"],
    });
    apply.mockRejectedValueOnce(
      new Error(
        "NEX_SCENE_VERSION_MISMATCH: scene 'scene-1' expected version 5, found 6",
      ),
    );
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "apply",
      evidenceChanged: true,
      changedSceneIds: ["scene-1"],
    });
  });

  it("identifies a deleted evidence scene when Native returns no error code", async () => {
    prepare.mockRejectedValueOnce(
      new Error("scene 'scene-2' not found in project 'project'"),
    );
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "prepare",
      evidenceChanged: true,
      changedSceneIds: ["scene-2"],
      applied: false,
      approvalRecorded: true,
      retry: "reextract-or-reject",
    });
  });

  it.each([
    {
      stage: "decision",
      command: commands.decide,
      mock: decide,
      applied: false,
      approvalRecorded: "unknown",
    },
    {
      stage: "prepare",
      command: commands.prepare,
      mock: prepare,
      applied: false,
      approvalRecorded: true,
    },
    {
      stage: "apply",
      command: commands.apply,
      mock: apply,
      applied: "unknown",
      approvalRecorded: true,
    },
  ])(
    "requires reload after an unknown $stage outcome",
    async ({ stage, command, mock, applied, approvalRecorded }) => {
      mock.mockRejectedValueOnce(
        new IpcInvokeError(command, {
          code: "IPC_TIMEOUT",
          message: "native outcome is unknown",
          retryable: false,
          outcome: "unknown",
        }),
      );
      await expect(
        approveAndApplyChronicleProposal(ref),
      ).resolves.toMatchObject({
        kind: "failed",
        stage,
        code: "IPC_TIMEOUT",
        applied,
        approvalRecorded,
        retry: "reload",
      });
      const steps = [
        commands.bundle,
        commands.decide,
        "list-events",
        commands.prepare,
        commands.apply,
      ];
      expect(timeline).toEqual(steps.slice(0, steps.indexOf(command) + 1));
    },
  );

  it("returns the child id when its approval fails, and does not apply", async () => {
    readBundle.mockResolvedValue(bundle({ secret: true }));
    decide.mockRejectedValueOnce(new Error("decision failed"));
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      ref: { ...bound, revisionId: "r2" },
      stage: "decision",
      applied: false,
      approvalRecorded: false,
      retry: "approve",
    });
    expect(timeline).toEqual([
      commands.bundle,
      commands.revise,
      commands.decide,
    ]);
    readBundle.mockResolvedValue(bundle({ revisionId: "r2" }));
    await expect(
      approveAndApplyChronicleProposal({ ...ref, revisionId: "r2" }),
    ).resolves.toMatchObject({ kind: "applied" });
    expect(revise).toHaveBeenCalledTimes(1);
  });

  it("compares evidence scene freshness when Native does not name the changed source", async () => {
    prepare.mockRejectedValueOnce(
      new Error("NEX_READ_SET_STALE: V2 material source changed"),
    );
    loadProjectNarrativeSourceRows.mockResolvedValueOnce([
      { nodeId: "scene-1", version: 5, updatedAt: "before" },
      { nodeId: "scene-2", version: 6, updatedAt: "after" },
    ]);
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "prepare",
      evidenceChanged: true,
      changedSceneIds: ["scene-2"],
      applied: false,
      approvalRecorded: true,
    });
    expect(loadProjectNarrativeSourceRows).toHaveBeenCalledExactlyOnceWith(
      "project",
      ["scene-1", "scene-2"],
    );
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("returns a revision conflict without deciding or applying", async () => {
    readBundle.mockResolvedValue(bundle({ secret: true }));
    revise.mockRejectedValue(
      new Error("NEX_PROPOSAL_REVISION_CONFLICT: expected r1"),
    );
    await expect(approveAndApplyChronicleProposal(ref)).resolves.toMatchObject({
      kind: "failed",
      stage: "revision",
      approvalRecorded: false,
      retry: "reload",
    });
    expect(timeline).toEqual([commands.bundle, commands.revise]);
  });

  it.each([
    {
      stage: "decision",
      mock: decide,
      secret: false,
      command: commands.decide,
    },
    { stage: "revision", mock: revise, secret: true, command: commands.revise },
  ])(
    "returns stale when Native reports an application during $stage",
    async ({ mock, secret, command }) => {
      readBundle.mockResolvedValue(bundle({ secret }));
      mock.mockRejectedValueOnce(
        new Error("NEX_PROPOSAL_ALREADY_APPLIED: proposal 'p1'"),
      );
      await expect(approveAndApplyChronicleProposal(ref)).resolves.toEqual({
        kind: "stale",
        ref: bound,
      });
      expect(timeline).toEqual([commands.bundle, command]);
    },
  );

  it.each(["rejected", "held"] as const)(
    "only records the author decision for %s",
    async (decision) => {
      readBundle.mockResolvedValue(bundle({ secret: true }));
      await expect(
        recordChronicleProposalRejectionOrHold(ref, decision),
      ).resolves.toMatchObject({
        kind: "decision-recorded",
        decision,
        applied: false,
      });
      expect(timeline).toEqual([commands.bundle, commands.decide]);
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        ...ref,
        decision,
        decisionJson: undefined,
        createdBy: "chronicle-extract-dialog",
      });
    },
  );

  describe("displayed event candidates", () => {
    const ids = ["b", "a", "c"] as const;
    const answers = [
      ["skip-as-same", "rejected", "a", { existingEventId: "a" }],
      ["create-as-new", "approved", undefined, { differentEventIds: ids }],
      ["hold", "held", undefined, {}],
    ] as const;

    describe.each([
      { current: true, approved: false },
      { current: true, approved: true },
      { current: false, approved: false },
      { current: false, approved: true },
    ])("current=$current, approved=$approved", (options) => {
      it.each(answers)(
        "records %s without a sealed match",
        async (choice, decision, same, fields) => {
          readBundle.mockResolvedValue(bundle(options));
          const result = await resolveChronicleProposalCandidates(
            ref,
            choice,
            ids,
            same,
          );
          expect(decide).toHaveBeenCalledTimes(1);
          expect(decide.mock.calls[0][0]).toStrictEqual({
            ...ref,
            decision,
            decisionJson: {
              probableDuplicateChoice: choice,
              ...(options.current ? fields : {}),
            },
            createdBy: "chronicle-extract-dialog",
          });
          if (decision === "approved") {
            expect(result).toMatchObject({
              kind: "applied",
              commitId: "commit",
            });
            expect(apply).toHaveBeenCalledTimes(1);
          } else {
            expect(result).toEqual({
              kind: "decision-recorded",
              ref: bound,
              decision,
              applied: false,
            });
            expect(timeline).toEqual([commands.bundle, commands.decide]);
          }
        },
      );
    });

    async function duplicateReview(current = true) {
      readBundle.mockResolvedValue(
        bundle({ current, probable: true, secret: true }),
      );
      const review = await approveAndApplyChronicleProposal(ref);
      if (review.kind !== "duplicate-review-required")
        throw new Error("expected duplicate prompt");
      return review;
    }

    it.each(answers)(
      "adds only the relevant IDs to duplicate review: %s",
      async (choice, decision, same, fields) => {
        const review = await duplicateReview();
        await resolveChronicleProposalDuplicate(review, choice, ids, same);
        expect(decide.mock.calls[0][0]).toMatchObject({ decision });
        expect(decide.mock.calls[0][0].decisionJson).toStrictEqual({
          probableDuplicateChoice: choice,
          ...fields,
        });
      },
    );

    it.each([
      [true, "skip-as-same", undefined, undefined],
      [true, "skip-as-same", ids, undefined],
      [true, "create-as-new", [], undefined],
      [false, "create-as-new", ids, undefined],
      [false, "skip-as-same", ids, "b"],
    ] as const)(
      "keeps ID-free duplicate answers (current=%s, %s, %j)",
      async (current, choice, displayed, same) => {
        const review = await duplicateReview(current);
        await resolveChronicleProposalDuplicate(
          review,
          choice,
          displayed,
          same,
        );
        expect(decide.mock.calls[0][0].decisionJson).toStrictEqual({
          probableDuplicateChoice: choice,
        });
      },
    );

    it.each([
      ["create-as-new", [...ids, "d"], undefined],
      ["create-as-new", ["a", "a"], undefined],
      ["create-as-new", ["a", ""], undefined],
      ["skip-as-same", ids, "other"],
      ["hold", ids, "other"],
      ["create-as-new", [], "a"],
    ] as const)(
      "rejects invalid IDs before any write on either path: %s, %j, %s",
      async (choice, displayed, same) => {
        readBundle.mockResolvedValue(bundle({ current: true, secret: true }));
        await expect(
          resolveChronicleProposalCandidates(ref, choice, displayed, same),
        ).resolves.toMatchObject({ kind: "stale" });
        const review = await duplicateReview();
        await expect(
          resolveChronicleProposalDuplicate(review, choice, displayed, same),
        ).resolves.toMatchObject({ kind: "stale" });
        expect(timeline.every((command) => command === commands.bundle)).toBe(
          true,
        );
      },
    );

    it.each([
      ["create-as-new", []],
      ["hold", []],
      ["skip-as-same", ids],
    ] as const)(
      "requires candidates and a partner for same: %s",
      async (choice, displayed) => {
        readBundle.mockResolvedValue(bundle({ current: true, secret: true }));
        await expect(
          resolveChronicleProposalCandidates(ref, choice, displayed),
        ).resolves.toMatchObject({ kind: "stale" });
        expect(timeline.every((command) => command === commands.bundle)).toBe(
          true,
        );
      },
    );

    it.each([
      ["skip-as-same", "NEX_CHRONICLE_EXISTING_EVENT_INVALID"],
      ["create-as-new", "NEX_CHRONICLE_DIFFERENT_EVENT_INVALID"],
    ] as const)(
      "requires reload if Native refuses %s",
      async (choice, code) => {
        readBundle.mockResolvedValue(bundle({ current: true }));
        decide.mockRejectedValueOnce(
          new Error(`${code}: not a live candidate`),
        );
        await expect(
          resolveChronicleProposalCandidates(ref, choice, ids, "b"),
        ).resolves.toMatchObject({
          kind: "failed",
          stage: "decision",
          code,
          retry: "reload",
        });
        expect(timeline).toEqual([commands.bundle, commands.decide]);
      },
    );

    it("records the displayed IDs on the revised secret proposal and applies that child", async () => {
      readBundle.mockResolvedValue(bundle({ current: true, secret: true }));
      await expect(
        resolveChronicleProposalCandidates(ref, "create-as-new", ids),
      ).resolves.toMatchObject({
        kind: "applied",
        ref: { ...bound, revisionId: "r2" },
      });
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        ...ref,
        revisionId: "r2",
        decision: "approved",
        decisionJson: {
          probableDuplicateChoice: "create-as-new",
          differentEventIds: ids,
        },
        createdBy: "chronicle-extract-dialog",
      });
      expect(prepare.mock.calls[0][0].applications).toEqual([
        { proposalId: ref.proposalId, revisionId: "r2" },
      ]);
    });

    it("returns the existing application instead of recording another answer", async () => {
      readBundle.mockResolvedValue(
        bundle({
          current: true,
          approved: true,
          application: {
            commitId: "original",
            revisionId: ref.revisionId,
            applicationKind: "normal",
            appliedEntityKind: "chronicle-event",
            appliedEntityId: "event-1",
            createdAt: "2026-12-07",
            compensatesApplicationId: null,
          },
        }),
      );
      await expect(
        resolveChronicleProposalCandidates(ref, "hold", ids),
      ).resolves.toEqual({
        kind: "already-applied",
        ref: bound,
        applied: true,
        commitId: "original",
      });
      expect(timeline).toEqual([commands.bundle]);
    });
  });

  it.each([{ probable: true }, { title: "An edited title" }])(
    "requires duplicate choice before revising or approving ($probable $title)",
    async (options) => {
      readBundle.mockResolvedValue(bundle({ ...options, secret: true }));
      const result = await approveAndApplyChronicleProposal(ref);
      expect(result).toEqual({
        kind: "duplicate-review-required",
        ref: bound,
        origin: "review",
        applied: false,
        approvalRecorded: false,
      });
      expect(timeline).toEqual([commands.bundle]);
      if (result.kind !== "duplicate-review-required")
        throw new Error("expected duplicate prompt");
      await expect(
        resolveChronicleProposalDuplicate(result, "create-as-new"),
      ).resolves.toMatchObject({ kind: "applied" });
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        ...ref,
        revisionId: "r2",
        decision: "approved",
        decisionJson: { probableDuplicateChoice: "create-as-new" },
        createdBy: "chronicle-extract-dialog",
      });
      expect(timeline).toEqual([
        commands.bundle,
        commands.bundle,
        commands.revise,
        commands.decide,
        "list-events",
        commands.prepare,
        commands.apply,
      ]);
    },
  );

  it.each(["prepare", "apply"] as const)(
    "continues on the same approved revision after a new duplicate at %s",
    async (stage) => {
      (stage === "prepare" ? prepare : apply).mockRejectedValueOnce(
        duplicateRequired,
      );
      const result = await approveAndApplyChronicleProposal(ref);
      expect(result).toEqual({
        kind: "duplicate-review-required",
        ref: bound,
        origin: "apply",
        applied: false,
        approvalRecorded: true,
      });
      expect(listEvents).toHaveBeenCalledTimes(1);
      if (result.kind !== "duplicate-review-required")
        throw new Error("expected duplicate prompt");
      readBundle.mockResolvedValue(bundle({ approved: true }));
      timeline.length = 0;
      await expect(
        resolveChronicleProposalDuplicate(result, "create-as-new"),
      ).resolves.toMatchObject({ kind: "applied" });
      expect(timeline).toEqual([
        commands.bundle,
        commands.decide,
        "list-events",
        commands.prepare,
        commands.apply,
      ]);
      expect(decide).toHaveBeenLastCalledWith({
        ...ref,
        decision: "approved",
        createdBy: "chronicle-extract-dialog",
        decisionJson: { probableDuplicateChoice: "create-as-new" },
      });
    },
  );

  it("reports approval when duplicate resolution cannot apply in review-only mode", async () => {
    readBundle.mockResolvedValue(bundle({ probable: true }));
    const review = await approveAndApplyChronicleProposal(ref);
    if (review.kind !== "duplicate-review-required")
      throw new Error("expected duplicate prompt");
    apply.mockRejectedValueOnce(reviewOnly);

    await expect(
      resolveChronicleProposalDuplicate(review, "create-as-new"),
    ).resolves.toEqual({
      kind: "approved-not-applied",
      ref: bound,
      reason: "review-only",
      applied: false,
      approvalRecorded: true,
    });
    expect(timeline).toEqual([
      commands.bundle,
      commands.bundle,
      commands.decide,
      "list-events",
      commands.prepare,
      commands.apply,
    ]);
  });

  it.each([
    ["skip-as-same", "rejected"],
    ["hold", "held"],
  ] as const)("records %s without applying", async (choice, decision) => {
    prepare.mockRejectedValueOnce(duplicateRequired);
    const result = await approveAndApplyChronicleProposal(ref);
    if (result.kind !== "duplicate-review-required")
      throw new Error("expected duplicate prompt");
    readBundle.mockResolvedValue(bundle({ approved: true }));
    await expect(
      resolveChronicleProposalDuplicate(result, choice),
    ).resolves.toMatchObject({ kind: "decision-recorded", decision });
    expect(decide).toHaveBeenLastCalledWith(
      expect.objectContaining({
        decision,
        decisionJson: { probableDuplicateChoice: choice },
      }),
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it("will not resolve a duplicate after the displayed revision changes", async () => {
    apply.mockRejectedValueOnce(duplicateRequired);
    const result = await approveAndApplyChronicleProposal(ref);
    if (result.kind !== "duplicate-review-required")
      throw new Error("expected duplicate prompt");
    readBundle.mockResolvedValue(bundle({ approved: true, revisionId: "r2" }));
    await expect(
      resolveChronicleProposalDuplicate(result, "create-as-new"),
    ).resolves.toMatchObject({ kind: "stale" });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
