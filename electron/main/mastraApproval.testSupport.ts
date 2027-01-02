import { vi } from "vitest";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import type {
  AgentRunApprovalPort,
  AgentRunResolver,
} from "./agentRunRecorderPort.js";

export function approvalFixture(autoAnswer = true) {
  const waits = createAgentApprovalWaits();
  const send = vi.fn(() => true);
  const runs = createAgentApprovalRuns({
    onChanged(change) {
      changed(change);
      if (autoAnswer && !runs.closedState(change)) {
        wiring.answer({ ...change, decision: "approved" });
      }
    },
  });
  const changed = createAgentApprovalChangedHandler({ waits, runs, send });
  const wiring = createAgentApprovalIpcWiring({ waits, runs });
  const state = { runId: "run", version: 1, status: "running" } as const;
  const recorder: AgentRunApprovalPort & AgentRunResolver = {
    resolveRun: () => ({
      kind: "recorded",
      runId: state.runId,
      isCurrent: () => true,
      transact: (op) => op(1),
    }),
    openApproval: vi.fn(async (input) => ({
      ...state,
      version: input.expectedVersion + 1,
      status: "waiting_approval" as const,
      interactionVersion: 0,
    })),
    decideApproval: vi.fn(async (input) => ({
      ...state,
      version: input.expectedVersion + 1,
    })),
    invalidateApproval: vi.fn(async (input) => ({
      ...state,
      version: input.expectedVersion + 1,
    })),
    interruptForApprovalTimeout: vi.fn(async () => ({
      ...state,
      status: "interrupted" as const,
    })),
    updateToolCall: vi.fn(),
    appendToolCalls: vi.fn(),
    getPendingApproval: vi.fn(),
  };
  const begin = vi.spyOn(runs, "beginFromMain");
  const close = vi.spyOn(runs, "close");
  return { approval: { runs, waits, recorder }, send, wiring, begin, close };
}

export const scaffold = {
  kind: "scaffold",
  ops: [
    {
      op: "create",
      tempId: "tmp:s",
      nodeType: "scene",
      title: "test",
      parentRef: null,
    },
  ],
};
