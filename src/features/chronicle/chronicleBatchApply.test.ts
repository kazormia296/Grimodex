import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHRONICLE_EXTRACT_ARTIFACT_KINDS } from "@/application/narrative-extraction/extractionContract";
import {
  narrativeExtractionGetRunReviewBundle,
  type GetRunReviewBundleResult,
} from "@/application/narrative-extraction/nativeApi";
import {
  getAllProjectScenesInOrder,
  type TreeNodeData,
} from "@/features/tree/treeStore";
import { CHRONICLE_EVENT_PROPOSAL_KIND } from "@/features/narrative-extraction/proposals/chronicleEventProposal";
import { DEFAULT_NARRATIVE_RUNTIME_POLICY } from "@/features/narrative-extraction/runtime/narrativeRuntimePolicy";
import { getNarrativeRuntimePolicy } from "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi";
import i18next from "@/lib/i18n";
import { tryAcquireChronicleAction } from "./chronicleActionLock";
import {
  chronicleBatchApplyResultText,
  ensureChronicleActionResultTranslations,
} from "./chronicleActionResultText";
import {
  applyChronicleBatch,
  type ChronicleBatchApplyTarget,
} from "./chronicleBatchApply";
import {
  getChronicleProposalActionTarget,
  retryChronicleProposalApply,
  type ChronicleProposalActionRef,
  type ChronicleProposalActionResult,
} from "./extraction/chronicleProposalActions";

vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/nativeApi")
    >()),
    narrativeExtractionGetRunReviewBundle: vi.fn(),
  }),
);
vi.mock("./extraction/chronicleProposalActions", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./extraction/chronicleProposalActions")
  >()),
  getChronicleProposalActionTarget: vi.fn(),
  retryChronicleProposalApply: vi.fn(),
}));
vi.mock(
  "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi",
  () => ({
    getNarrativeRuntimePolicy: vi.fn(),
  }),
);

const policy = vi.mocked(getNarrativeRuntimePolicy);
const enabled = {
  ...DEFAULT_NARRATIVE_RUNTIME_POLICY,
  runtimeMode: "manual-apply",
  effectiveMode: "manual-apply",
  maintenancePreviewAllowed: false,
  version: 0,
} as const;
const reread = vi.mocked(getChronicleProposalActionTarget, {
  partial: true,
  deep: true,
});
const readBundle = vi.mocked(narrativeExtractionGetRunReviewBundle);
const retry = vi.mocked(retryChronicleProposalApply);
const projectId = "project";

function target(
  proposalId: string,
  runId = "run",
  ...evidenceSceneIds: string[]
): ChronicleBatchApplyTarget {
  return {
    ref: { projectId, runId, proposalId, revisionId: `revision-${proposalId}` },
    evidenceSceneIds,
  };
}

function bundle(
  planned: readonly ChronicleBatchApplyTarget[],
  proposalSetId = "set",
  createdAt = "2026-12-06 08:00:00",
): GetRunReviewBundleResult {
  const runId = planned[0].ref.runId;
  return {
    runId,
    projectId,
    stageReceipts: [],
    proposalSet: {
      runId,
      projectId,
      proposalSetId,
      createdAt,
      updatedAt: createdAt,
      setKind: "chronicle.extract.review@1",
      status: "draft",
      summaryJson: {},
      version: 0,
    },
    proposals: planned
      .map(({ ref }, index): GetRunReviewBundleResult["proposals"][number] => ({
        proposalId: ref.proposalId,
        proposalSetId,
        proposalKey: `event-${ref.proposalId}:${index}`,
        currentRevisionId: ref.revisionId,
        kind: CHRONICLE_EVENT_PROPOSAL_KIND,
        status: "approved",
        payloadJson: {},
        createdAt,
        updatedAt: createdAt,
        latestDecision: null,
      }))
      .reverse(),
    artifacts: [
      {
        runId,
        artifactKind: CHRONICLE_EXTRACT_ARTIFACT_KINDS.proposals,
        artifactId: "plan",
        taskId: null,
        attemptId: null,
        createdAt,
        payloadStorage: "inline-json",
        payloadJson: {
          proposalSetId,
          planned: planned.map(({ ref }) => ({
            proposal: { eventId: `event-${ref.proposalId}` },
          })),
        },
        payloadDigest: "digest",
        payloadRef: null,
      },
    ],
  };
}

function applied(
  ref: ChronicleProposalActionRef,
): ChronicleProposalActionResult {
  return {
    kind: "applied",
    ref: { ...ref, proposalSetId: "set" },
    commitId: "commit",
    applied: true,
  };
}

function failure(ref: ChronicleProposalActionRef) {
  return {
    kind: "failed",
    ref,
    stage: "apply",
    code: "NEX_RAW_ERROR NIR IR Revision",
    applied: false,
    approvalRecorded: true,
    retry: "apply-only",
    evidenceChanged: false,
    changedSceneIds: [],
  } as const;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function run(
  targets: readonly ChronicleBatchApplyTarget[],
  options: Partial<Parameters<typeof applyChronicleBatch>[0]> = {},
) {
  return applyChronicleBatch({
    projectId,
    targets,
    sceneIdsInReadingOrder: [],
    release: vi.fn(),
    shouldStop: () => false,
    ...options,
  });
}

beforeEach(() => {
  policy.mockReset().mockResolvedValue(enabled);
  reread.mockReset().mockImplementation(async (ref) => current(ref));
  readBundle.mockReset();
  retry.mockReset().mockImplementation(async (ref) => applied(ref));
});

function current(ref: ChronicleProposalActionRef, candidate = false) {
  return {
    kind: "target",
    target: {
      proposal: {
        status: "approved",
        latestDecision: {
          proposalId: ref.proposalId,
          revisionId: ref.revisionId,
          decision: "approved",
          actorKind: "human",
          decisionJson: {},
        },
        existingEvents: candidate
          ? [{ eventId: "e", reasons: ["same-quote"] as const }]
          : [],
      },
    },
  } as const;
}

describe("Chronicle batch candidates", () => {
  const first = target("a");
  const { ref } = first;
  const candidate = current(ref, true);
  const { proposal } = candidate.target;
  const { latestDecision } = proposal;

  beforeEach(() => {
    readBundle.mockResolvedValue(bundle([first]));
    reread.mockResolvedValue(candidate);
  });

  it("counts a candidate without applying it", async () => {
    const onProgress = vi.fn();
    const { items, counts } = await run([first], { onProgress });
    expect(items[0].result).toEqual({ kind: "candidate-events", ref });
    expect(counts["candidate-events"]).toBe(1);
    expect(retry).not.toHaveBeenCalled();
    expect(onProgress).toHaveBeenCalledExactlyOnceWith({
      ...items[0],
      index: 1,
      total: 1,
    });
  });

  it("applies as before when the reread has no candidates", async () => {
    reread.mockResolvedValue(current(ref));
    const { items } = await run([first]);
    expect(retry).toHaveBeenCalledExactlyOnceWith(ref);
    expect(items[0].result).toEqual(applied(ref));
  });

  it.each(["human", "ai"] as const)(
    "honors create-as-new only from a human (%s)",
    async (actorKind) => {
      reread.mockResolvedValue({
        kind: "target",
        target: {
          proposal: {
            ...proposal,
            latestDecision: {
              ...latestDecision,
              actorKind,
              decisionJson: { probableDuplicateChoice: "create-as-new" },
            },
          },
        },
      });
      const { items } = await run([first]);
      expect(items[0].result.kind).toBe(
        actorKind === "human" ? "applied" : "candidate-events",
      );
      expect(retry).toHaveBeenCalledTimes(actorKind === "human" ? 1 : 0);
    },
  );

  it.each(["review-only", "disabled"] as const)(
    "bypasses candidate checks when effectively %s",
    async (effectiveMode) => {
      policy.mockResolvedValue({ ...enabled, effectiveMode });
      await run([first]);
      expect(reread).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledExactlyOnceWith(ref);
    },
  );

  it.each(["error", "malformed"])(
    "checks candidates on policy %s",
    async (reason) => {
      if (reason === "error")
        policy.mockRejectedValue(new Error("unavailable"));
      else
        policy.mockResolvedValue({
          ...enabled,
          effectiveMode: "review-only",
          version: null,
        });
      expect((await run([first])).counts["candidate-events"]).toBe(1);
      expect(retry).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "stale", ref },
    { ...failure(ref), stage: "target", retry: "reload", code: "IPC_TIMEOUT" },
  ] as const)(
    "passes through a $kind reread without applying",
    async (result) => {
      reread.mockResolvedValue(result);
      expect((await run([first])).items[0].result).toEqual(result);
      expect(retry).not.toHaveBeenCalled();
    },
  );

  it("rereads each proposal only after the previous run has applied", async () => {
    const second = target("b", "run-2");
    readBundle.mockImplementation(async ({ runId }) =>
      bundle([runId === ref.runId ? first : second]),
    );
    let imported = false;
    reread.mockImplementation(async (item) => current(item, imported));
    retry.mockImplementation(async (item) => {
      await Promise.resolve();
      imported = true;
      return applied(item);
    });
    const { items } = await run([first, second]);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(reread.mock.calls).toEqual([[ref], [second.ref]]);
    expect(retry).toHaveBeenCalledExactlyOnceWith(ref);
    expect(items.map(({ result }) => result)).toEqual([
      applied(ref),
      { kind: "candidate-events", ref: second.ref },
    ]);
  });

  it("does not send a write or read the next proposal if stopped during a reread", async () => {
    const targets = [first, target("b")];
    readBundle.mockResolvedValue(bundle(targets));
    let stop = false;
    reread.mockImplementationOnce(async () => {
      stop = true;
      return current(ref);
    });
    expect(
      (await run(targets, { shouldStop: () => stop })).counts.stopped,
    ).toBe(2);
    expect(reread).toHaveBeenCalledExactlyOnceWith(ref);
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([
    { application: { commitId: "old" } },
    { status: "held" },
    { latestDecision: null },
    { latestDecision: { ...latestDecision, decision: "held" } },
    { latestDecision: { ...latestDecision, revisionId: "old" } },
    { latestDecision: { ...latestDecision, proposalId: "other" } },
  ] as const)(
    "defers applied or no longer approved proposals to retry: %j",
    async (change) => {
      reread.mockResolvedValue({
        kind: "target",
        target: { proposal: { ...proposal, ...change } },
      });
      const result: ChronicleProposalActionResult =
        "application" in change
          ? {
              kind: "already-applied",
              applied: true,
              ref: { ...ref, proposalSetId: "set" },
              commitId: "old",
            }
          : { kind: "stale", ref };
      retry.mockResolvedValue(result);
      expect((await run([first])).items[0].result).toEqual(result);
      expect(retry).toHaveBeenCalledExactlyOnceWith(ref);
    },
  );
});

describe("Chronicle batch apply", () => {
  it("uses the earliest evidence, sealed plan order, then set creation time and set ID", async () => {
    const node = (
      id: string,
      parentId: string | null,
      sortOrder: string,
      nodeType: TreeNodeData["nodeType"] = "scene",
    ): TreeNodeData => ({
      id,
      parentId,
      nodeType,
      sortOrder,
      projectId,
      title: id,
      synopsis: null,
      intent: null,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: "",
      updatedAt: "",
    });
    const sceneIdsInReadingOrder = getAllProjectScenesInOrder([
      node("a-later", null, "a1"),
      node("z-earliest", "chapter", "a0"),
      node("chapter", null, "a0", "folder"),
    ]).map(({ id }) => id);
    const older = [
      target("last-id", "z-run", "gone", "a-later", "z-earliest"),
      target("first-id", "z-run", "z-earliest"),
    ];
    const tiedLow = [
      target("tie-b", "m-run", "z-earliest"),
      target("later-scene", "m-run", "a-later"),
      target("missing-one", "m-run", "gone"),
    ];
    const tiedHigh = [
      target("tie-a", "a-run", "z-earliest"),
      target("missing-two", "a-run", "missing"),
      target("missing-three", "a-run"),
    ];
    const bundles = new Map([
      ["z-run", bundle(older, "z-set", "2026-12-06 07:00:00")],
      ["m-run", bundle(tiedLow, "a-set")],
      ["a-run", bundle(tiedHigh, "b-set")],
    ]);
    readBundle.mockImplementation(async ({ runId }) => bundles.get(runId)!);

    const { items } = await run([...tiedHigh, ...tiedLow, ...older].reverse(), {
      sceneIdsInReadingOrder,
    });
    expect(items.map(({ ref }) => ref.proposalId)).toEqual([
      "last-id",
      "tie-b",
      "tie-a",
      "first-id",
      "later-scene",
      "missing-two",
      "missing-one",
      "missing-three",
    ]);
    expect(retry.mock.calls.map(([ref]) => ref.proposalId)).toEqual(
      items.map(({ ref }) => ref.proposalId),
    );
    expect(readBundle.mock.calls.map(([scope]) => scope)).toEqual([
      { projectId, runId: "z-run" },
      { projectId, runId: "m-run" },
      { projectId, runId: "a-run" },
    ]);
  });

  it("continues after each result and reports uncertainty without resending", async () => {
    const targets = [
      "failed",
      "choice",
      "review-only",
      "stale",
      "unknown",
      "already",
      "engine-disabled",
      "applied",
    ].map((id) => target(id));
    readBundle.mockResolvedValue(bundle(targets));
    const onProgress = vi.fn();
    retry.mockImplementation(async (ref) => {
      const bound = { ...ref, proposalSetId: "set" };
      switch (ref.proposalId) {
        case "failed":
          return failure(ref);
        case "choice":
          return {
            kind: "duplicate-review-required",
            ref: bound,
            origin: "apply",
            approvalRecorded: true,
            applied: false,
          };
        case "review-only":
        case "engine-disabled":
          return {
            kind: "approved-not-applied",
            ref: bound,
            reason: ref.proposalId,
            approvalRecorded: true,
            applied: false,
          };
        case "stale":
          return { kind: "stale", ref };
        case "unknown":
          return { ...failure(ref), applied: "unknown", retry: "reload" };
        case "already":
          return {
            kind: "already-applied",
            ref: bound,
            applied: true,
            commitId: "old",
          };
        default:
          return applied(ref);
      }
    });
    const result = await run([...targets, targets[4]], { onProgress });

    expect(retry.mock.calls.map(([ref]) => ref)).toEqual(
      targets.map(({ ref }) => ref),
    );
    expect(result.counts).toEqual({
      applied: 1,
      "already-applied": 1,
      "approved-not-applied": 2,
      "duplicate-review-required": 1,
      "candidate-events": 0,
      stale: 1,
      failed: 1,
      "confirmation-pending": 1,
      stopped: 0,
    });
    expect(result.items[0].result).toMatchObject({
      stage: "apply",
      retry: "apply-only",
    });
    expect(result.items[2].result).toMatchObject({ reason: "review-only" });
    expect(result.items[4].result).toMatchObject({
      kind: "confirmation-pending",
      failure: { applied: "unknown", retry: "reload" },
    });
    expect(result.items[5].result).toMatchObject({
      kind: "already-applied",
      applied: true,
      commitId: "old",
    });
    expect(result.items[6].result).toMatchObject({ reason: "engine-disabled" });
    expect(onProgress.mock.calls).toEqual(
      result.items.map((item, index) => [
        { ...item, index: index + 1, total: targets.length },
      ]),
    );

    ensureChronicleActionResultTranslations();
    const ja = chronicleBatchApplyResultText(i18next.getFixedT("ja"), result);
    const en = chronicleBatchApplyResultText(i18next.getFixedT("en"), result);
    expect(ja).toBe(
      "1 件を年表に追加、1 件はすでに取り込み済み、1 件は選択待ち、1 件は提案の状態が変化、1 件は取り込みに失敗、1 件は確認待ち、1 件は承認済み・年表への取り込みは設定で止まっています、1 件は現在取り込み不可。",
    );
    expect(en).toBe(
      "Added 1 to the timeline, 1 already in the timeline, 1 awaiting a choice, 1 changed since loading, 1 could not be added, 1 awaiting confirmation, 1 approved and waiting for timeline import to be enabled in settings, 1 currently unavailable to import.",
    );
    expect(`${ja} ${en}`).not.toMatch(/\b(?:NIR|IR|Revision|NEX_RAW_ERROR)\b/u);
  });

  it("shows the candidate-events count with the existing Japanese sentence", () => {
    ensureChronicleActionResultTranslations();
    const counts = {
      applied: 0,
      "already-applied": 0,
      "approved-not-applied": 0,
      "duplicate-review-required": 0,
      "candidate-events": 2,
      stale: 0,
      failed: 0,
      "confirmation-pending": 0,
      stopped: 0,
    };
    const ja = chronicleBatchApplyResultText(i18next.getFixedT("ja"), {
      counts,
      items: [],
    });
    const en = chronicleBatchApplyResultText(i18next.getFixedT("en"), {
      counts,
      items: [],
    });
    expect(ja).toBe("2 件は、似た出来事があるため 1 件ずつ確かめてください。");
    // 英語の訳は無く、英語の画面でも同じ日本語の文が出る（画面に見える制限）。
    expect(en).toBe("2 件は、似た出来事があるため 1 件ずつ確かめてください.");
    expect(
      chronicleBatchApplyResultText(i18next.getFixedT("ja"), {
        counts: { ...counts, "candidate-events": 0 },
        items: [],
      }),
    ).toBe("");
  });

  it("tries every approved proposal in review-only mode", async () => {
    policy.mockResolvedValue({
      ...enabled,
      runtimeMode: "review-only",
      effectiveMode: "review-only",
    });
    const targets = [target("p1"), target("p2"), target("p3")];
    readBundle.mockResolvedValue(bundle(targets));
    retry.mockImplementation(async (ref) => ({
      kind: "approved-not-applied",
      ref: { ...ref, proposalSetId: "set" },
      reason: "review-only",
      approvalRecorded: true,
      applied: false,
    }));
    const result = await run(targets);
    expect(retry).toHaveBeenCalledTimes(3);
    expect(result.counts["approved-not-applied"]).toBe(3);
    expect(
      result.items.every(
        ({ result }) =>
          result.kind === "approved-not-applied" &&
          result.reason === "review-only",
      ),
    ).toBe(true);
  });

  it("keeps a timed-out prepare pending and continues after a rejected call", async () => {
    const targets = [target("timeout"), target("rejected"), target("next")];
    readBundle.mockResolvedValue(bundle(targets));
    retry
      .mockResolvedValueOnce({
        ...failure(targets[0].ref),
        stage: "prepare",
        code: "IPC_TIMEOUT",
        retry: "reload",
      })
      .mockRejectedValueOnce(new Error("unexpected rejection"));

    const { items } = await run(targets);
    expect(items.map(({ result }) => result.kind)).toEqual([
      "confirmation-pending",
      "failed",
      "applied",
    ]);
    expect(retry.mock.calls.map(([ref]) => ref)).toEqual(
      targets.map(({ ref }) => ref),
    );
  });

  it("waits for each result and leaves the caller's lock held", async () => {
    const targets = [target("a"), target("b")];
    const first = deferred<ChronicleProposalActionResult>();
    const entered = deferred<ChronicleProposalActionRef>();
    const release = tryAcquireChronicleAction(projectId)!;
    readBundle.mockResolvedValue(bundle(targets));
    retry.mockImplementationOnce((ref) => {
      entered.resolve(ref);
      return first.promise;
    });
    try {
      const batch = run(targets, { release });
      expect(await entered.promise).toEqual(targets[0].ref);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(tryAcquireChronicleAction(projectId)).toBeNull();
      first.resolve(applied(targets[0].ref));
      expect((await batch).counts.applied).toBe(2);
      expect(retry).toHaveBeenNthCalledWith(2, targets[1].ref);
      expect(tryAcquireChronicleAction(projectId)).toBeNull();
    } finally {
      release();
    }
  });

  it.each(["stop button", "project switch", "Run switch", "Run A→B→A"])(
    "stops sending after %s while keeping the in-flight result",
    async (trigger) => {
      const targets = [target("a"), target("b"), target("c")];
      readBundle.mockResolvedValue(bundle(targets));
      const first = deferred<ChronicleProposalActionResult>();
      const entered = deferred<ChronicleProposalActionRef>();
      const startScope = { projectId, runId: "run" };
      let scope = startScope;
      let stopPressed = false;
      retry.mockImplementationOnce((ref) => {
        entered.resolve(ref);
        return first.promise;
      });
      const batch = run(targets, {
        shouldStop: () => stopPressed || scope !== startScope,
      });
      expect(await entered.promise).toEqual(targets[0].ref);
      switch (trigger) {
        case "stop button":
          stopPressed = true;
          break;
        case "project switch":
          scope = { ...scope, projectId: "other" };
          break;
        case "Run switch":
          scope = { ...scope, runId: "other" };
          break;
        default:
          scope = { ...scope, runId: "other" };
          scope = { ...scope, runId: "run" };
      }
      first.resolve(applied(targets[0].ref));
      const result = await batch;
      expect(retry).toHaveBeenCalledExactlyOnceWith(targets[0].ref);
      expect(reread).toHaveBeenCalledExactlyOnceWith(targets[0].ref);
      expect(result.counts.stopped).toBe(2);
      expect(result.items.map(({ result }) => result.kind)).toEqual([
        "applied",
        "stopped",
        "stopped",
      ]);
      ensureChronicleActionResultTranslations();
      expect(
        chronicleBatchApplyResultText(i18next.getFixedT("ja"), result),
      ).toContain("2 件は停止で未処理");
      expect(
        chronicleBatchApplyResultText(i18next.getFixedT("en"), result),
      ).toContain("2 left unprocessed after stopping");
    },
  );

  it("does not load a run if stopped during the policy read", async () => {
    let stop = false;
    policy.mockImplementationOnce(async () => {
      stop = true;
      return enabled;
    });
    const result = await run([target("a")], { shouldStop: () => stop });
    expect(result.counts.stopped).toBe(1);
    expect(readBundle).not.toHaveBeenCalled();
    expect(reread).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it("sends no applies if stopped during bundle loading", async () => {
    const targets = [target("first"), target("second", "other")];
    const loading = deferred<GetRunReviewBundleResult>();
    const entered = deferred<void>();
    readBundle.mockImplementationOnce(() => {
      entered.resolve();
      return loading.promise;
    });
    let stop = false;
    const batch = run(targets, { shouldStop: () => stop });
    await entered.promise;
    stop = true;
    loading.resolve(bundle([targets[0]]));
    expect((await batch).counts.stopped).toBe(2);
    expect(readBundle).toHaveBeenCalledExactlyOnceWith({
      projectId,
      runId: "run",
    });
    expect(retry).not.toHaveBeenCalled();
  });

  it("does not append proposals whose plan could not be loaded", async () => {
    const targets = [target("missing-plan"), target("ready", "other")];
    readBundle
      .mockRejectedValueOnce(new Error("plan unavailable"))
      .mockResolvedValueOnce(bundle([targets[1]]));

    const { items } = await run(targets);
    expect(
      items.find(({ ref }) => ref === targets[0].ref)?.result,
    ).toMatchObject({ kind: "failed", stage: "target", retry: "reload" });
    expect(retry).toHaveBeenCalledExactlyOnceWith(targets[1].ref);
  });
});
