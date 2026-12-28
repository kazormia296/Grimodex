import { expect, expectTypeOf, it, vi } from "vitest";
import type { AgentApprovalGetResult } from "../shared/agentApprovalWire.js";
import {
  createAgentApprovalExchange,
  type AgentApprovalReopenRequest,
} from "./agentApprovalExchange.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import { prepareAgentAuthorityCapability } from "./ipc.js";

vi.mock("./agentApprovalExchange.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agentApprovalExchange.js")>()),
  createAgentApprovalExchange: vi.fn(),
}));

vi.mock("./ipc.js", () => ({
  isAgentToolPolicyAllowed: vi.fn(),
  prepareAgentAuthorityCapability: vi.fn(),
}));

it("承認待ちの枠の取得を省略できない", () => {
  type Options = Parameters<typeof createMainAgentApprovalExchange>[1];
  expectTypeOf<Options["acquireWait"]>().toBeFunction();
});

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
    reopen: vi.fn(),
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
      acquireWait: () => vi.fn(),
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

it("承認の印がある時だけ許可の準備に渡す", () => {
  const senderId = 42;
  const projectId = "project";
  const toolCallId = "call";
  const eventId = "event";
  vi.mocked(createAgentApprovalExchange).mockReturnValueOnce({
    request: vi.fn(),
    reopen: vi.fn(),
    resolve: vi.fn(),
    recordExecution: vi.fn(),
    getAwaiting: vi.fn(),
  });
  createMainAgentApprovalExchange(
    {
      sender: { id: senderId, isDestroyed: () => false },
      projectId,
      profile: {
        restricted: false,
        activating: false,
        unavailable: false,
        isIssuedCallerIdentity: () => true,
      },
      identity: {
        senderId,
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
      acquireWait: () => vi.fn(),
      onPending: vi.fn(),
      newId: vi.fn(),
      setTimer: vi.fn(),
    },
  );
  const { prepareCapability } = vi
    .mocked(createAgentApprovalExchange)
    .mock.calls.at(-1)![0];
  const request = {
    senderId,
    projectId,
    toolCallId,
    toolName: "update_event",
    model: null,
    executionId: "execution",
    chatMessageId: "message",
    modelInput: { eventId, title: "edit" },
    observed: null,
    run: { runId: "run", transact: vi.fn() },
    signal: new AbortController().signal,
  };
  const target = {
    summary: "event",
    basis: null,
    expected: null,
    baseVersions: [{ id: eventId, version: 7 }],
  };
  const approval = {
    approvalId: "approval",
    operation: "event.update" as const,
    projectId,
    eventId,
    approvedPaths: [{ eventId, path: "/title" }],
    eventVersion: 7,
    eventFingerprint: "fingerprint",
    toolCallId,
    approvedAt: 1234,
  };
  prepareCapability(request, target, approval);
  prepareCapability(request, target, null);
  const calls = vi.mocked(prepareAgentAuthorityCapability).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0][0].humanApproval).toStrictEqual(approval);
  expect(calls[1][0]).not.toHaveProperty("humanApproval");
});

it("窓が有効な間だけ許可の残り時間を渡す", () => {
  const sender = { id: 42, isDestroyed: vi.fn(() => false) };
  const projectId = "project";
  vi.mocked(createAgentApprovalExchange).mockReturnValueOnce({
    request: vi.fn(),
    reopen: vi.fn(),
    resolve: vi.fn(),
    recordExecution: vi.fn(),
    getAwaiting: vi.fn(),
  });
  createMainAgentApprovalExchange(
    {
      sender,
      projectId,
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
      acquireWait: () => vi.fn(),
      onPending: vi.fn(),
      newId: vi.fn(),
      setTimer: vi.fn(),
    },
  );
  const { prepareCapability } = vi
    .mocked(createAgentApprovalExchange)
    .mock.calls.at(-1)![0];
  const activate = vi.fn();
  const grant = {
    capability: "cap",
    executionId: "execution",
    chatMessageId: "message",
    mainOwnedProvenanceId: "provenance",
  };
  vi.mocked(prepareAgentAuthorityCapability).mockReturnValueOnce({
    grant,
    activate,
    revoke: vi.fn(),
  });
  const prepared = prepareCapability(
    {
      senderId: sender.id,
      projectId,
      toolCallId: "call",
      toolName: "create_foreshadow",
      model: null,
      executionId: grant.executionId,
      chatMessageId: grant.chatMessageId,
      modelInput: { title: "Clue" },
      observed: null,
      run: { runId: "run", transact: vi.fn() },
      signal: new AbortController().signal,
    },
    { summary: "Clue", basis: null, expected: null, baseVersions: null },
    null,
  );
  if (!prepared) throw new Error("Expected a prepared capability");
  prepared.activate(1234);
  expect(activate).toHaveBeenCalledExactlyOnceWith(undefined, 1234);
  sender.isDestroyed.mockReturnValue(true);
  expect(() => prepared.activate(1234)).toThrow(
    "AGENT_APPROVAL_OWNER_UNAVAILABLE",
  );
  expect(activate).toHaveBeenCalledOnce();
});

it.each([
  "window destroyed",
  "window reloaded",
  "profile restricted",
  "identity revoked",
])(
  "blocks a reopen when the %s and aborts the earlier wait signal",
  async (reason) => {
    const signal = new AbortController();
    const input: AgentApprovalReopenRequest = {
      senderId: 42,
      projectId: "project",
      run: { runId: "run", transact: vi.fn() },
      signal: signal.signal,
      ledgerEntry: {
        name: "create_event",
        executionId: "execution",
        toolCallId: "call",
        chatMessageId: "message",
        canonicalArgs: {},
        argsDigest: "digest",
        model: "model",
        mainOwnedProvenanceId: "",
        capabilityState: "not_issued",
        executionState: "pending",
      },
      interaction: {
        interactionId: "approval",
        version: 0,
        executionId: "execution",
        toolCallId: "call",
        toolName: "create_event",
        argsDigest: "digest",
        targetBasis: null,
      },
    };
    const opened = {
      kind: "opened",
      expiresAt: "2026-12-08T00:30:00.000Z",
      completion: Promise.resolve({ kind: "aborted" } as const),
    } as const;
    const reopen = vi.fn<
      ReturnType<typeof createAgentApprovalExchange>["reopen"]
    >(async () => opened);
    vi.mocked(createAgentApprovalExchange).mockReturnValue({
      request: vi.fn(),
      reopen,
      resolve: vi.fn(),
      recordExecution: vi.fn(),
      getAwaiting: vi.fn(),
    });
    const sender = { id: input.senderId, isDestroyed: vi.fn(() => false) };
    const senderIsCurrent = vi.fn(() => true);
    const profile = {
      restricted: false,
      activating: false,
      unavailable: false,
      isIssuedCallerIdentity: vi.fn(() => true),
    };
    const exchange = createMainAgentApprovalExchange(
      {
        sender,
        senderIsCurrent,
        profile,
        projectId: input.projectId,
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
        acquireWait: () => vi.fn(),
        newId: vi.fn(),
        onPending: vi.fn(),
        setTimer: vi.fn(),
      },
    );

    const reopenForOwner = exchange.reopen;
    if (!reopenForOwner) throw new Error("reopen is missing");
    await expect(
      reopenForOwner({ ...input, projectId: "other" }),
    ).resolves.toEqual({ kind: "unavailable" });
    await expect(reopenForOwner({ ...input, senderId: 43 })).resolves.toEqual({
      kind: "unavailable",
    });
    await expect(
      reopenForOwner({ ...input, signal: AbortSignal.abort() }),
    ).resolves.toEqual({ kind: "unavailable" });
    expect(reopen).not.toHaveBeenCalled();

    await expect(reopenForOwner(input)).resolves.toBe(opened);
    const passed = reopen.mock.calls[0]?.[0];
    expect(passed).toEqual({ ...input, signal: expect.any(AbortSignal) });
    expect(passed?.run).toBe(input.run);
    expect(passed?.signal.aborted).toBe(false);
    if (reason === "window destroyed") sender.isDestroyed.mockReturnValue(true);
    if (reason === "window reloaded") senderIsCurrent.mockReturnValue(false);
    if (reason === "profile restricted") profile.restricted = true;
    if (reason === "identity revoked")
      profile.isIssuedCallerIdentity.mockReturnValue(false);

    await expect(reopenForOwner(input)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(passed?.signal.aborted).toBe(true);
  },
);
