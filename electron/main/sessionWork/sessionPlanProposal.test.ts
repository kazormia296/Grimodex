import { describe, expect, it, vi } from "vitest";
import {
  linkSessionPlanProposal,
  resolveStaleApprovalLinks,
  SESSION_PLAN_LINK_UNSETTLED_MESSAGE,
  SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
  SESSION_PLAN_PROPOSAL_LINK_REFUSAL,
  SessionPlanProposalRefused,
  settleSessionPlanProposal,
} from "./sessionPlanProposal.js";

const candidate = JSON.stringify({ taskId: "task-1" });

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

describe("main の計画操作", () => {
  it.each([null, 1, "", "a\0b", "a".repeat(257)])(
    "不正な会話・作品 ID は Native に渡さない: %s",
    async (id) => {
      const backend = backendWith();
      for (const key of ["projectId", "chatSessionId"]) {
        const input = { ...linkInput(backend), [key]: id };
        await expect(linkSessionPlanProposal(input)).rejects.toThrow();
        await expect(resolveStaleApprovalLinks(input)).rejects.toThrow();
      }
      expect(backend.sessionWorkMain).not.toHaveBeenCalled();
    },
  );

  it.each(["-1", "1.5", "null", "false", "bad reply", new Error("raw detail")])(
    "片付けの不正な結果や失敗を固定の例外にする: %s",
    async (reply) => {
      const backend = backendWith(reply);
      await expect(
        resolveStaleApprovalLinks(linkInput(backend)),
      ).rejects.toThrow("MASTRA_AGENT_TURN_FAILED");
    },
  );
});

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
      op: "proposal_candidate",
    });
  });

  it("links only the non-waiting candidate selected by Native", async () => {
    const backend = backendWith(candidate, '"recorded"');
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

  it("refuses without writing when there is no unique candidate (U1)", async () => {
    const backend = backendWith('{"taskId":null}');
    const error = await linkSessionPlanProposal(linkInput(backend)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SessionPlanProposalRefused);
    expect((error as Error).message).toBe(
      SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
    );
    expect(backend.sessionWorkMain).toHaveBeenCalledTimes(1);
  });

  it("refuses when the link is not recorded", async () => {
    const backend = backendWith(candidate, '"skipped"');
    await expect(linkSessionPlanProposal(linkInput(backend))).rejects.toThrow(
      SESSION_PLAN_PROPOSAL_LINK_REFUSAL,
    );
  });

  it("maps a native error to the fixed text and never passes its message on", async () => {
    const backend = backendWith(
      candidate,
      new Error("database: raw row detail"),
    );
    const error = await linkSessionPlanProposal(linkInput(backend)).catch(
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toBe(SESSION_PLAN_PROPOSAL_LINK_REFUSAL);
    expect((error as Error).message).not.toContain("raw row");
  });

  it.each(["{}", "[]", "bad reply", '{"taskId":1}', '{"taskId":""}'])(
    "refuses malformed candidates: %s",
    async (reply) => {
      const backend = backendWith(reply);
      await expect(linkSessionPlanProposal(linkInput(backend))).rejects.toThrow(
        SESSION_PLAN_PROPOSAL_LINK_REFUSAL,
      );
    },
  );

  it("lets a stop from the liveness check through unchanged", async () => {
    const stopped = new Error("MASTRA_TURN_STOPPED");
    const backend = backendWith(candidate);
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
