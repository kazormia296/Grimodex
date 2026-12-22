import { describe, expect, it, vi } from "vitest";
import { buildAgentEventUpdateHumanApproval } from "../main/agentEventUpdateHumanApproval.js";
import {
  assertNoHumanApprovalInRequest,
  attachMainEventUpdateApproval,
  MAIN_EVENT_UPDATE_APPROVAL_SIDECAR,
  readMainEventUpdateApproval,
  type AgentEventUpdateApproval,
} from "./humanApprovalGuard.js";
import {
  dispatchInvoke,
  NAPI_COMMANDS,
  SHELL_COMMAND_NAMES,
  type DispatchDeps,
  type NapiBackendLike,
} from "./ipcContract.js";

const invalidRequest = "IPC_INVALID_REQUEST: Unsupported request fields";
const payload = {
  projectId: "project",
  eventId: "event",
  baseVersion: 7,
  sessionId: "session",
  requestId: "request",
  title: "Arrival",
};
const approval: AgentEventUpdateApproval = {
  approvalId: "approval",
  operation: "event.update",
  projectId: payload.projectId,
  eventId: payload.eventId,
  approvedPaths: [{ eventId: payload.eventId, path: "/title" }],
  eventVersion: payload.baseVersion,
  eventFingerprint: "fingerprint",
  toolCallId: "tool",
  approvedAt: 42,
};

function unexpectedDeps() {
  const access = vi.fn(() => {
    throw new Error("Unexpected dependency access");
  });
  const trap = { get: access, getOwnPropertyDescriptor: access, has: access };
  const deps: DispatchDeps = {
    backend: new Proxy({} as NapiBackendLike, trap),
    shell: new Proxy({}, trap),
  };
  return { deps, access };
}

// Covers every command `dispatchInvoke` serves. The profile status and
// activation commands, which `ipc.ts` answers before dispatching, never hand
// their payload to a Native writer (DR-AWA-11-2).
describe("dispatchInvoke approval boundary", () => {
  const commands = [
    ...new Set([...Object.keys(NAPI_COMMANDS), ...SHELL_COMMAND_NAMES]),
  ];
  it.each([...commands, "unregistered_for_approval_test"])(
    "rejects an own top-level or payload approval key before dispatching %s",
    async (command) => {
      const { deps, access } = unexpectedDeps();
      for (const humanApproval of [approval, null, "untrusted"]) {
        for (const args of [
          { humanApproval, payload },
          { payload: { ...payload, humanApproval } },
        ]) {
          await expect(dispatchInvoke(command, args, deps)).resolves.toEqual({
            ok: false,
            error: invalidRequest,
          });
        }
      }
      expect(access).not.toHaveBeenCalled();
    },
  );

  it("does not invoke getters on payload or either approval key", () => {
    const get = vi.fn(() => approval);
    const key = Object.defineProperty({}, "humanApproval", { get });
    for (const args of [
      key,
      { payload: key },
      Object.defineProperty({}, "payload", { get }),
      {
        payload: Object.defineProperty({}, "humanApproval", {
          value: undefined,
        }),
      },
    ]) {
      expect(() => assertNoHumanApprovalInRequest(args)).toThrow(
        invalidRequest,
      );
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("leaves nested and inherited keys and non-record payloads to their validators", () => {
    for (const input of [
      {
        patch: { humanApproval: null },
        authorityEvidence: { humanApproval: approval },
      },
      Object.create({ humanApproval: approval }),
      null,
      [],
      "payload",
    ]) {
      expect(() =>
        assertNoHumanApprovalInRequest({ payload: input }),
      ).not.toThrow();
    }
  });

  it("rejects an array payload that carries the approval key as an own property", () => {
    const array = Object.assign([], { humanApproval: approval });
    expect(() => assertNoHumanApprovalInRequest({ payload: array })).toThrow(
      invalidRequest,
    );
  });
});

describe("event update adapters", () => {
  it.each(["agent_event_update", "event_update"] as const)(
    "rejects untrusted string keys when calling %s directly",
    async (command) => {
      const { deps, access } = unexpectedDeps();
      for (const args of [
        { humanApproval: approval, payload },
        { payload: { ...payload, humanApproval: undefined } },
        {
          payload: {
            ...payload,
            authorityRoute: "interactive-agent-command",
            humanApproval: null,
          },
        },
      ]) {
        attachMainEventUpdateApproval(args, approval);
        await expect(
          NAPI_COMMANDS[command].run(deps.backend!, args, deps),
        ).rejects.toThrow(invalidRequest);
      }
      expect(access).not.toHaveBeenCalled();
    },
  );

  it("passes a built approval only with the main sidecar on agent_event_update", async () => {
    const agentEventUpdate = vi.fn(
      async (_payload: unknown) => '{"version":8}',
    );
    const backend = { agentEventUpdate } as unknown as NapiBackendLike;
    const deps = { backend, shell: {} };
    const args = { payload };
    await NAPI_COMMANDS.agent_event_update.run(backend, args, deps);
    expect(agentEventUpdate).toHaveBeenNthCalledWith(1, payload);
    expect(agentEventUpdate.mock.calls[0]?.[0]).not.toHaveProperty(
      "humanApproval",
    );

    const built = buildAgentEventUpdateHumanApproval({
      projectId: approval.projectId,
      eventId: approval.eventId,
      approvalId: approval.approvalId,
      toolCallId: approval.toolCallId,
      approvedAt: approval.approvedAt,
      shownFields: ["title"],
      preview: {
        status: "preview",
        classification: "needs-approval",
        approvalFields: approval.approvedPaths,
        touchedFields: approval.approvedPaths,
        eventVersion: approval.eventVersion,
        eventFingerprint: approval.eventFingerprint,
      },
    });
    if (built.kind !== "approval") throw new Error("Expected main approval");
    expect(built.approval).toEqual(approval);
    expect(attachMainEventUpdateApproval(args, built.approval)).toBe(args);
    expect(
      Object.getOwnPropertyDescriptor(args, MAIN_EVENT_UPDATE_APPROVAL_SIDECAR)
        ?.enumerable,
    ).toBe(false);
    expect(structuredClone(args)).toEqual({ payload });
    expect(
      readMainEventUpdateApproval(structuredClone(args), payload.projectId),
    ).toBeUndefined();
    await NAPI_COMMANDS.agent_event_update.run(backend, args, deps);
    expect(agentEventUpdate).toHaveBeenNthCalledWith(2, {
      ...payload,
      humanApproval: approval,
    });
    expect(agentEventUpdate.mock.calls[1]?.[0]).toHaveProperty(
      "humanApproval",
      built.approval,
    );
    expect(payload).not.toHaveProperty("humanApproval");
  });

  it.each([
    undefined,
    null,
    {},
    { ...approval, extra: true },
    { ...approval, operation: "event.delete" },
    { ...approval, projectId: "other" },
    { ...approval, approvalId: "" },
    { ...approval, eventVersion: -1 },
    { ...approval, approvedAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...approval, approvedPaths: [] },
    { ...approval, approvedPaths: new Array(1) },
    { ...approval, approvedPaths: [{ eventId: "event", path: "" }] },
    {
      ...approval,
      approvedPaths: [{ eventId: "event", path: "/title", extra: true }],
    },
  ])("rejects a malformed sidecar (%j)", async (value) => {
    const { deps, access } = unexpectedDeps();
    const args = Object.defineProperty(
      { payload },
      MAIN_EVENT_UPDATE_APPROVAL_SIDECAR,
      {
        value,
      },
    );
    await expect(
      NAPI_COMMANDS.agent_event_update.run(deps.backend!, args, deps),
    ).rejects.toThrow(invalidRequest);
    expect(access).not.toHaveBeenCalled();
  });

  it("does not evaluate a sidecar getter or a getter on its fields", () => {
    const get = vi.fn(() => approval);
    const fieldGetter = Object.defineProperty(
      { ...approval },
      "approvedPaths",
      { get },
    );
    for (const args of [
      Object.defineProperty({}, MAIN_EVENT_UPDATE_APPROVAL_SIDECAR, { get }),
      Object.defineProperty({}, MAIN_EVENT_UPDATE_APPROVAL_SIDECAR, {
        value: fieldGetter,
      }),
    ]) {
      expect(() =>
        readMainEventUpdateApproval(args, payload.projectId),
      ).toThrow(invalidRequest);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects a valid sidecar on the renderer event_update adapter", async () => {
    const { deps, access } = unexpectedDeps();
    const args = attachMainEventUpdateApproval({ payload }, approval);
    await expect(
      NAPI_COMMANDS.event_update.run(deps.backend!, args, deps),
    ).rejects.toThrow(invalidRequest);
    expect(access).not.toHaveBeenCalled();
  });
});
