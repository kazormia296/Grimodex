import { describe, expect, it, vi } from "vitest";
import {
  linkSessionPlanProposal,
  SESSION_PLAN_LINK_UNSETTLED_MESSAGE,
  SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
  SESSION_PLAN_PROPOSAL_LINK_REFUSAL,
  SessionPlanProposalRefused,
  settleSessionPlanProposal,
} from "./sessionPlanProposal.js";

function planJson(statuses: readonly string[]): string {
  return JSON.stringify({
    planId: "plan",
    version: 1,
    tasks: statuses.map((status, index) => ({
      taskId: `task-${index}`,
      version: 1,
      title: `T${index}`,
      criterion: null,
      expectsWrite: false,
      status,
      statusReason: null,
      doneBy: null,
    })),
  });
}

/** 応答を順に返す。値が Error なら、その例外を投げる。 */
function backendWith(...responses: readonly (string | Error)[]) {
  const queue = [...responses];
  const sessionWorkMain = vi.fn(async (_payload: unknown) => {
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    return next;
  });
  return { sessionWorkMain };
}

const SCOPE = {
  projectId: "p1",
  chatSessionId: "chat-1",
  stagingId: "stage-1",
};

function linkInput(
  backend: ReturnType<typeof backendWith>,
  assertLive: () => void = () => undefined,
) {
  return {
    ...SCOPE,
    backend: backend as never,
    assertLive,
  };
}

describe("linkSessionPlanProposal (D9a, D10, D50)", () => {
  it("returns null and writes nothing when the chat has no active plan", async () => {
    const backend = backendWith("null");
    await expect(
      linkSessionPlanProposal(linkInput(backend)),
    ).resolves.toBeNull();
    expect(backend.sessionWorkMain).toHaveBeenCalledTimes(1);
    expect(backend.sessionWorkMain).toHaveBeenCalledWith({
      projectId: "p1",
      chatSessionId: "chat-1",
      op: "read_plan",
    });
  });

  it("links the one in-progress task as a pending tool-call stage link", async () => {
    const backend = backendWith(
      planJson(["done", "in_progress", "ready"]),
      '"recorded"',
    );
    await expect(linkSessionPlanProposal(linkInput(backend))).resolves.toEqual({
      taskId: "task-1",
    });
    expect(backend.sessionWorkMain).toHaveBeenLastCalledWith({
      projectId: "p1",
      chatSessionId: "chat-1",
      op: "record_task_link",
      taskId: "task-1",
      kind: "tool_call",
      refId: "stage-1",
      effect: "stage",
      outcome: "pending",
    });
  });

  it.each([
    ["no task is in progress", ["ready", "done"]],
    ["two tasks are in progress", ["in_progress", "in_progress"]],
  ])(
    "refuses with the fixed text and writes nothing when %s (U1)",
    async (_label, statuses) => {
      const backend = backendWith(planJson(statuses));
      const error = await linkSessionPlanProposal(linkInput(backend)).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(SessionPlanProposalRefused);
      expect((error as Error).message).toBe(
        SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
      );
      expect(backend.sessionWorkMain).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses when the link is not recorded", async () => {
    const backend = backendWith(planJson(["in_progress"]), '"skipped"');
    await expect(linkSessionPlanProposal(linkInput(backend))).rejects.toThrow(
      SESSION_PLAN_PROPOSAL_LINK_REFUSAL,
    );
  });

  it("maps a native error to the fixed text and never passes its message on", async () => {
    const backend = backendWith(
      planJson(["in_progress"]),
      new Error("database: raw row detail"),
    );
    const error = await linkSessionPlanProposal(linkInput(backend)).catch(
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toBe(SESSION_PLAN_PROPOSAL_LINK_REFUSAL);
    expect((error as Error).message).not.toContain("raw row");
  });

  it("refuses when the read result is not a valid plan", async () => {
    const backend = backendWith('{"planId": 1}');
    await expect(linkSessionPlanProposal(linkInput(backend))).rejects.toThrow(
      SESSION_PLAN_PROPOSAL_LINK_REFUSAL,
    );
  });

  it("lets a stop from the liveness check through unchanged", async () => {
    const stopped = new Error("MASTRA_TURN_STOPPED");
    const backend = backendWith(planJson(["in_progress"]));
    await expect(
      linkSessionPlanProposal(
        linkInput(backend, () => {
          throw stopped;
        }),
      ),
    ).rejects.toBe(stopped);
    expect(backend.sessionWorkMain).toHaveBeenCalledTimes(1);
  });
});

describe("settleSessionPlanProposal (D51)", () => {
  it.each([
    ["proposed", '"recorded"'],
    ["failed", '"unchanged"'],
  ] as const)("settles the same ref to %s", async (outcome, response) => {
    const backend = backendWith(response);
    await settleSessionPlanProposal({
      ...SCOPE,
      taskId: "task-1",
      outcome,
      backend: backend as never,
    });
    expect(backend.sessionWorkMain).toHaveBeenCalledWith({
      projectId: "p1",
      chatSessionId: "chat-1",
      op: "record_task_link",
      taskId: "task-1",
      kind: "tool_call",
      refId: "stage-1",
      effect: "stage",
      outcome,
    });
  });

  it("reports only the fixed unsettled text when the update fails", async () => {
    const backend = backendWith(new Error("version conflict: raw detail"));
    const error = await settleSessionPlanProposal({
      ...SCOPE,
      taskId: "task-1",
      outcome: "proposed",
      backend: backend as never,
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(SESSION_PLAN_LINK_UNSETTLED_MESSAGE);
    expect((error as Error).message).not.toContain("raw detail");
  });
});
