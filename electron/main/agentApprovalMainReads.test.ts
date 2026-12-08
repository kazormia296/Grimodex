import { expect, it, vi } from "vitest";
import type { AgentApprovalGetResult } from "../shared/agentApprovalWire.js";
import { createAgentApprovalExchange } from "./agentApprovalExchange.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";

vi.mock("./agentApprovalExchange.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentApprovalExchange.js")>()),
  createAgentApprovalExchange: vi.fn(),
}));

vi.mock("./ipc.js", () => ({
  isAgentToolPolicyAllowed: vi.fn(),
  prepareAgentAuthorityCapability: vi.fn(),
}));

it("reads awaiting cards from the exchange only while the owner is live", () => {
  const query = {
    senderId: 42,
    projectId: "project",
    interactionId: "approval",
  };
  const awaiting = {
    kind: "awaiting",
    interactionId: query.interactionId,
    executionId: "execution",
    chatMessageId: "message",
    toolCallId: "call",
    expiresAt: "2026-12-07T00:00:00.000Z",
    card: {
      layout: "fields",
      toolName: "create_event",
      target: null,
      fields: [],
    },
  } satisfies AgentApprovalGetResult;
  const getAwaiting = vi.fn(() => awaiting);
  vi.mocked(createAgentApprovalExchange).mockReturnValue({
    request: vi.fn(),
    resolve: vi.fn(),
    recordExecution: vi.fn(),
    getAwaiting,
  });
  const sender = { id: query.senderId, isDestroyed: vi.fn(() => false) };
  const buildCard = vi.fn();
  const now = () => 0;
  const exchange = createMainAgentApprovalExchange(
    {
      sender,
      projectId: query.projectId,
      profile: {
        restricted: false,
        activating: false,
        unavailable: false,
        isIssuedCallerIdentity: () => true,
      },
      identity: {
        senderId: sender.id,
        workspaceId: "workspace",
        profileId: "profile",
        callerId: "caller",
        callerEpoch: 1,
        sessionId: "session",
      },
      backend: { dbExecute: vi.fn() },
    },
    {
      port: new FakeAgentRunApprovalPort(),
      buildCard,
      now,
      newId: () => query.interactionId,
      onPending: vi.fn(),
      setTimer: () => vi.fn(),
    },
  );

  expect(createAgentApprovalExchange).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ buildCard, now }),
  );
  expect(exchange.getAwaiting(query)).toBe(awaiting);
  sender.isDestroyed.mockReturnValue(true);
  expect(exchange.getAwaiting(query)).toBeNull();
  expect(getAwaiting).toHaveBeenCalledExactlyOnceWith(query);
});
