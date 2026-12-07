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
  retryChronicleProposalApply: vi.fn(),
}));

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
  readBundle.mockReset();
  retry.mockReset().mockImplementation(async (ref) => applied(ref));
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

  it("tries every approved proposal in review-only mode", async () => {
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

  it("sends no applies if stopped during bundle loading", async () => {
    const targets = [target("first"), target("second", "other")];
    const loading = deferred<GetRunReviewBundleResult>();
    readBundle.mockReturnValueOnce(loading.promise);
    let stop = false;
    const batch = run(targets, { shouldStop: () => stop });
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
