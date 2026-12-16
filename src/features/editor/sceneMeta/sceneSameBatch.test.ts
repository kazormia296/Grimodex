// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SceneProposalItem,
  SceneProposalPage,
} from "@/application/narrative-extraction/nativeApi";
import type { SceneCardResult } from "./sceneProposalPresentation";
import {
  openSameTargets,
  readSceneSameTargets,
  runSceneSameBatch,
  type SceneSameTarget,
} from "./sceneSameBatch";

const list = vi.fn();
const readTarget = vi.fn();
const resolveCandidates = vi.fn();
const listEvents = vi.fn();
const refreshScene = vi.fn();

vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/nativeApi")
    >()),
    narrativeExtractionListSceneProposals: (...args: unknown[]) =>
      list(...args),
  }),
);
vi.mock("@/features/chronicle/extraction/chronicleProposalActions", () => ({
  getChronicleProposalActionTarget: (...args: unknown[]) => readTarget(...args),
  resolveChronicleProposalCandidates: (...args: unknown[]) =>
    resolveCandidates(...args),
}));
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEvents(...args),
}));
vi.mock("@/features/chronicle/refreshChronicleReviewAfterSceneWrite", () => ({
  refreshChronicleReviewAfterSceneWrite: (...args: unknown[]) =>
    refreshScene(...args),
}));

type Item = SceneProposalItem;
type Hint = Item["existingEvents"][number];

// The list item, built with a cast like the section tests' fixture.
const BASE = {
  proposalId: "p1",
  runId: "run1",
  revisionId: "r1",
  title: "転校生が来る",
  evidence: [],
  evidenceTruncated: false,
  otherSceneIds: [],
  reviewState: "unreviewed",
  sourceState: "fresh",
  chronicleState: "not-applied",
  existingEvents: [],
  probableDuplicate: "none",
  relatedUse: { likely: true, reasons: [] },
  rejectedBy: null,
  removedVia: null,
  rejectedAt: null,
  reapproval: { available: false, reason: null },
};

function item(over: Record<string, unknown> = {}): Item {
  return { ...BASE, ...over } as unknown as Item;
}

function same(eventId: string): Hint {
  return { eventId, reasons: ["previously-same"] } as unknown as Hint;
}

function hint(eventId: string, reasons: string[]): Hint {
  return { eventId, reasons } as unknown as Hint;
}

function ref(proposalId: string) {
  return { projectId: "proj", runId: "run1", proposalId, revisionId: "r1" };
}

/** The target read of one proposal: its latest decision, its application, its candidates. */
function targetOf(
  proposalId: string,
  existingEvents: readonly Hint[],
  latestDecision: unknown = null,
) {
  return {
    kind: "target",
    target: {
      proposal: {
        proposalId,
        revisionId: "r1",
        application: null,
        latestDecision,
        existingEvents,
      },
    },
  };
}

const TITLES = [
  { id: "e1", title: "転校の日" },
  { id: "e2", title: "別の出来事" },
];

const reads = new Map<string, unknown>();

function page(items: readonly Item[]): SceneProposalPage {
  return { items, nextCursor: null, limit: 20 };
}

/** A press target as the count makes it: the same event, the same rows. */
function sameTarget(
  proposalId: string,
  eventId: string,
  rowIds: readonly string[] = [eventId],
  hintIds: readonly string[] = [eventId],
): SceneSameTarget {
  return {
    proposalId,
    item: item({ proposalId, existingEvents: [same(eventId)] }),
    ref: ref(proposalId),
    eventId,
    hintIds,
    rowIds,
  };
}

const alwaysCurrent = () => true;

beforeEach(() => {
  vi.resetAllMocks();
  reads.clear();
  listEvents.mockImplementation(async () => TITLES);
  readTarget.mockImplementation(async (r: { proposalId: string }) =>
    reads.get(r.proposalId),
  );
  resolveCandidates.mockImplementation(async (r: { proposalId: string }) => ({
    kind: "decision-recorded",
    ref: r,
  }));
  refreshScene.mockResolvedValue(undefined);
});

describe("readSceneSameTargets", () => {
  it("counts only the proposals that are 'same as before' for one event and undecided", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", existingEvents: [same("e1")] }),
        // Two "same" answers: not a target, and not even read.
        item({
          proposalId: "p2",
          existingEvents: [same("e1"), same("e2")],
        }),
        // A "different" answer on one candidate: not a target.
        item({
          proposalId: "p3",
          existingEvents: [same("e1"), hint("e2", ["previously-different"])],
        }),
        // Already answered "same" for this revision: not a target.
        item({ proposalId: "p4", existingEvents: [same("e1")] }),
        item({ proposalId: "p5", existingEvents: [same("e2")] }),
      ]),
    );
    reads.set("p1", targetOf("p1", [same("e1")]));
    reads.set(
      "p4",
      targetOf("p4", [same("e1")], {
        proposalId: "p4",
        revisionId: "r1",
        decisionJson: { probableDuplicateChoice: "skip-as-same" },
      }),
    );
    reads.set("p5", targetOf("p5", [same("e2")]));

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => false,
    });

    expect(read.kind).toBe("ready");
    if (read.kind !== "ready") return;
    expect(read.targets.map((t) => [t.proposalId, t.eventId])).toEqual([
      ["p1", "e1"],
      ["p5", "e2"],
    ]);
    expect(read.targets[0]?.rowIds).toEqual(["e1"]);
    expect(readTarget).not.toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "p2" }),
    );
    expect(readTarget).not.toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: "p3" }),
    );
  });

  it("is unavailable when the chronicle titles cannot be read", async () => {
    list.mockResolvedValue(
      page([item({ proposalId: "p1", existingEvents: [same("e1")] })]),
    );
    listEvents.mockRejectedValue(new Error("offline"));

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => false,
    });

    expect(read).toEqual({ kind: "unavailable" });
  });

  it("is unavailable when the list read stops", async () => {
    list.mockResolvedValue(
      page([item({ proposalId: "p1", existingEvents: [same("e1")] })]),
    );

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => true,
    });

    expect(read).toEqual({ kind: "unavailable" });
    expect(readTarget).not.toHaveBeenCalled();
  });

  it("is unavailable, never partial, when one target read fails", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", existingEvents: [same("e1")] }),
        item({ proposalId: "p5", existingEvents: [same("e2")] }),
      ]),
    );
    reads.set("p1", { kind: "failed", ref: ref("p1"), retry: "reload" });
    reads.set("p5", targetOf("p5", [same("e2")]));

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => false,
    });

    expect(read).toEqual({ kind: "unavailable" });
  });

  it("leaves out only the proposal whose target is stale", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", existingEvents: [same("e1")] }),
        item({ proposalId: "p5", existingEvents: [same("e2")] }),
      ]),
    );
    reads.set("p1", { kind: "stale", ref: ref("p1") });
    reads.set("p5", targetOf("p5", [same("e2")]));

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => false,
    });

    expect(
      read.kind === "ready" && read.targets.map((t) => t.proposalId),
    ).toEqual(["p5"]);
  });

  it("leaves out a proposal whose only 'same' event has no known title", async () => {
    list.mockResolvedValue(
      page([item({ proposalId: "p6", existingEvents: [same("e9")] })]),
    );
    reads.set("p6", targetOf("p6", [same("e9")]));

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => false,
    });

    expect(read.kind === "ready" && read.targets).toEqual([]);
  });
});

describe("readSceneSameTargets — 読みの途中と、読まない場合", () => {
  it("reads neither the titles nor any target when no proposal of the list may be a target", async () => {
    list.mockResolvedValue(
      page([
        item({
          proposalId: "p3",
          existingEvents: [hint("e1", ["same-title"])],
        }),
      ]),
    );

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => false,
    });

    expect(read).toEqual({ kind: "ready", targets: [] });
    expect(listEvents).not.toHaveBeenCalled();
    expect(readTarget).not.toHaveBeenCalled();
  });

  it("is unavailable when the read is stopped between two targets, never partial", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", existingEvents: [same("e1")] }),
        item({ proposalId: "p5", existingEvents: [same("e2")] }),
      ]),
    );
    let stopped = false;
    readTarget.mockImplementationOnce(async () => {
      stopped = true;
      return targetOf("p1", [same("e1")]);
    });
    reads.set("p5", targetOf("p5", [same("e2")]));

    const read = await readSceneSameTargets({
      projectId: "proj",
      sceneId: "s1",
      shouldStop: () => stopped,
    });

    expect(read).toEqual({ kind: "unavailable" });
  });
});

describe("openSameTargets", () => {
  it("leaves out a target whose card has a failed or stale result, or no row answer", () => {
    const targets = [
      sameTarget("p1", "e1"),
      sameTarget("p5", "e2"),
      {
        ...sameTarget("p7", "e1"),
        item: item({
          proposalId: "p7",
          existingEvents: [same("e1")],
          reapproval: { available: true, reason: "x" },
        }),
      },
      sameTarget("p8", "e1"),
      sameTarget("p9", "e1"),
    ];
    const results = new Map<string, SceneCardResult>([
      [
        // A failure of another kind: the card's own states do not leave it out, this does.
        "p9",
        {
          action: { kind: "reload" },
          result: {
            kind: "failed",
            ref: ref("p9"),
            stage: "apply",
            code: "X",
            applied: false,
            approvalRecorded: false,
            retry: "apply-only",
            evidenceChanged: false,
            changedSceneIds: [],
          },
        } as unknown as SceneCardResult,
      ],
      [
        "p1",
        {
          action: { kind: "reload" },
          result: {
            kind: "failed",
            ref: ref("p1"),
            stage: "target",
            code: "X",
            applied: false,
            approvalRecorded: false,
            retry: "reload",
            evidenceChanged: false,
            changedSceneIds: [],
          },
        } as unknown as SceneCardResult,
      ],
      [
        "p5",
        {
          action: { kind: "reload" },
          result: { kind: "stale", ref: ref("p5") },
        } as unknown as SceneCardResult,
      ],
    ]);

    expect(
      openSameTargets(targets, results).map((target) => target.proposalId),
    ).toEqual(["p8"]);
  });
});

describe("runSceneSameBatch", () => {
  it("writes each counted target with its rows and its same event, then reads the list once", async () => {
    reads.set("p1", targetOf("p1", [same("e1")]));
    reads.set("p5", targetOf("p5", [same("e2")]));
    const onResult = vi.fn();
    const reloadList = vi.fn(async () => true);

    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1"), sameTarget("p5", "e2")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult,
      reloadList,
    });

    expect(resolveCandidates).toHaveBeenNthCalledWith(
      1,
      ref("p1"),
      "skip-as-same",
      ["e1"],
      "e1",
    );
    expect(resolveCandidates).toHaveBeenNthCalledWith(
      2,
      ref("p5"),
      "skip-as-same",
      ["e2"],
      "e2",
    );
    expect(counts).toEqual({
      written: 2,
      stale: 0,
      failed: 0,
      refreshed: true,
    });
    expect(refreshScene).toHaveBeenCalledTimes(1);
    expect(refreshScene).toHaveBeenCalledWith("proj", ["run1"]);
    expect(reloadList).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenLastCalledWith("p5", expect.anything(), {
      kind: "resolve-candidates",
      choice: "skip-as-same",
      candidateEventIds: ["e2"],
      existingEventId: "e2",
    });
  });

  it("reports the list as not refreshed when it cannot be read again after the writes", async () => {
    reads.set("p1", targetOf("p1", [same("e1")]));
    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => false,
    });

    expect(counts).toEqual({
      written: 1,
      stale: 0,
      failed: 0,
      refreshed: false,
    });
  });

  it("writes nothing for a target whose candidates changed since the count", async () => {
    reads.set("p1", targetOf("p1", [same("e1"), same("e2")]));
    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(resolveCandidates).not.toHaveBeenCalled();
    expect(counts?.stale).toBe(1);
    expect(counts?.written).toBe(0);
  });

  it("writes nothing for a target answered since the count", async () => {
    reads.set(
      "p1",
      targetOf("p1", [same("e1")], {
        proposalId: "p1",
        revisionId: "r1",
        decisionJson: { probableDuplicateChoice: "create-as-new" },
      }),
    );
    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(resolveCandidates).not.toHaveBeenCalled();
    expect(counts?.stale).toBe(1);
  });

  it("counts a failed target read as failed and goes on", async () => {
    reads.set("p1", { kind: "failed", ref: ref("p1"), retry: "reload" });
    reads.set("p5", targetOf("p5", [same("e2")]));
    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1"), sameTarget("p5", "e2")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(counts).toMatchObject({ written: 1, failed: 1 });
    expect(resolveCandidates).toHaveBeenCalledTimes(1);
  });

  it("counts a rejected write as failed, goes on, and still refreshes the run", async () => {
    reads.set("p1", targetOf("p1", [same("e1")]));
    reads.set("p5", targetOf("p5", [same("e2")]));
    resolveCandidates.mockImplementation(async (r: { proposalId: string }) => {
      if (r.proposalId === "p1") throw new Error("ipc");
      return { kind: "decision-recorded", ref: r };
    });

    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1"), sameTarget("p5", "e2")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(counts).toMatchObject({ written: 1, failed: 1 });
    expect(refreshScene).toHaveBeenCalledWith("proj", ["run1"]);
  });

  it("stops writing when the panel is gone: it reports nothing and reads the list no more, but refreshes what it wrote", async () => {
    reads.set("p1", targetOf("p1", [same("e1")]));
    reads.set("p5", targetOf("p5", [same("e2")]));
    let panelCurrent = true;
    const reloadList = vi.fn(async () => true);

    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1"), sameTarget("p5", "e2")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: () => panelCurrent,
      onResult: () => {
        panelCurrent = false;
      },
      reloadList,
    });

    expect(resolveCandidates).toHaveBeenCalledTimes(1);
    expect(counts).toBeNull();
    expect(reloadList).not.toHaveBeenCalled();
    expect(refreshScene).toHaveBeenCalledWith("proj", ["run1"]);
  });

  it("returns null and writes nothing when the project has changed", async () => {
    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1")],
      isProjectCurrent: () => false,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(counts).toBeNull();
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  it("reports each counted target as failed and writes nothing when the titles cannot be read", async () => {
    listEvents.mockRejectedValue(new Error("offline"));
    const reloadList = vi.fn(async () => true);
    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList,
    });

    expect(counts).toEqual({
      written: 0,
      stale: 0,
      failed: 1,
      refreshed: true,
    });
    expect(readTarget).not.toHaveBeenCalled();
    expect(resolveCandidates).not.toHaveBeenCalled();
    expect(reloadList).not.toHaveBeenCalled();
  });
});

describe("runSceneSameBatch — 数えた後に変わった時", () => {
  it("writes nothing for a target whose rows on screen changed since the count", async () => {
    reads.set("p1", targetOf("p1", [same("e1"), hint("e2", ["same-title"])]));
    listEvents.mockResolvedValue([{ id: "e1", title: "転校の日" }]);

    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1", ["e1", "e2"], ["e1", "e2"])],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(resolveCandidates).not.toHaveBeenCalled();
    expect(counts?.stale).toBe(1);
  });

  it("writes nothing for a target whose candidates changed, though its rows did not", async () => {
    reads.set("p1", targetOf("p1", [same("e1"), hint("e3", ["same-title"])]));

    const counts = await runSceneSameBatch({
      projectId: "proj",
      targets: [sameTarget("p1", "e1")],
      isProjectCurrent: alwaysCurrent,
      isCurrent: alwaysCurrent,
      onResult: vi.fn(),
      reloadList: async () => true,
    });

    expect(resolveCandidates).not.toHaveBeenCalled();
    expect(counts?.stale).toBe(1);
  });
});
