import type {
  AgentAuthorityCapabilityGrant,
  LegacyRunRecording,
} from "./ipc.js";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { approvalFixture } from "./mastraApproval.testSupport.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  generateConnectionTest,
  MASTRA_AGENT_TOOL_ALLOWLIST,
  runRoundTrip,
} from "./mastra/agentRuntime.js";
import * as mastraLoader from "./mastraAgentLoader.js";
import * as mastraGate from "./mastraAgentTurnGate.js";
import * as mastraEnv from "./mastraEnv.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExternalMountManager } from "./externalMount.js";
import { createProfileDataGuard } from "./profileDataGuard.js";
import { getSchema } from "@tiptap/core";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import { IPC, NAPI_COMMANDS, WireErrorValue } from "../shared/ipcContract.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../shared/aiRequestStop.js";
import { defaultEventCreatePrecision } from "../shared/chronicleEventDate.js";
import { wrapBackendForProductJourneyAi } from "./productJourneyAi.js";
import {
  MAIN_EVENT_UPDATE_APPROVAL_SIDECAR,
  type AgentEventUpdateApproval,
} from "../shared/humanApprovalGuard.js";
import { readSceneEditWrites } from "./sceneEditWrites.js";
import { deferred } from "../test-fixtures/deferred.js";
import { AGENT_APPROVAL_GET_COMMAND } from "../shared/agentApprovalChannel.js";
import type { AgentApprovalIpcWiring } from "./agentApprovalIpc.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  createNarrativeMaintenanceScheduler,
  NARRATIVE_MAINTENANCE_BACKLOG_DELAY_MS,
  NARRATIVE_MAINTENANCE_FOREGROUND_RELEASE_DELAY_MS,
} from "./narrativeMaintenance.js";
import type { NarrativeMaintenanceCiSeam } from "./narrativeMaintenanceCiSeam.js";
import { createCliAiManager } from "./cliAi.js";
import {
  createProfileEgressGate,
  D2A_EGRESS_DENIED_MARKER,
} from "./profileEgress.js";
import { activateGateForTest } from "./profileActivation.test.support.js";
import { nativeSqlPolicyV3 } from "./d2aSqlPolicyFixture.js";
import {
  AGENT_APPROVAL_PROTECTED_TOOLS,
  AGENT_APPROVAL_VERSIONED_TOOLS,
} from "./agentApprovalProtectedTools.js";
import type { AgentApprovalExpected } from "./agentApprovalProtectedTools.js";
import {
  AGENT_APPROVAL_CAPABILITY_TTL_MS,
  createAgentApprovalExchange,
} from "./agentApprovalExchange.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import * as agentLedgerSettle from "./agentLedgerSettle.js";
import { AGENT_RUN_CHECKPOINT_COMMAND } from "../shared/agentRunCheckpointWire.js";
import { dispatchAgentRunInvoke } from "./agentRunLifecycleIpc.js";
import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { AgentRunResolver } from "./agentRunRecorderPort.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import type { AgentWireResponse } from "./mastra/agentWire.js";
import {
  createPanelWorkspaceFollow,
  type PanelWorkspaceFollow,
} from "./panelWorkspaceFollow.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<
    string,
    (
      event: { sender: unknown },
      cmd: unknown,
      args: unknown,
    ) => Promise<Envelope>
  >(),
  buildShellCommandHandlers: vi.fn(() => ({})),
  registerShellBridgeHandlers: vi.fn(),
  focusPanelWindow: vi.fn(),
  getWindow: vi.fn(),
  senderDocument: vi.fn<() => symbol | undefined>(),
  hasPanelWindow: vi.fn(),
  openPanelWindow: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (
        event: { sender: unknown },
        cmd: unknown,
        args: unknown,
      ) => Promise<Envelope>,
    ) => {
      mocks.handlers.set(channel, handler);
    },
  },
}));

vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: mocks.buildShellCommandHandlers,
  registerShellBridgeHandlers: mocks.registerShellBridgeHandlers,
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: mocks.focusPanelWindow,
  getWindow: mocks.getWindow,
  senderDocument: mocks.senderDocument,
  hasPanelWindow: mocks.hasPanelWindow,
  openPanelWindow: mocks.openPanelWindow,
}));

const {
  applyMainOwnedAuthorshipMarks,
  AGENT_TOOL_COMMANDS,
  agentAuthorityRequestId,
  agentAuthorityStagingIdFor,
  agentToolInputDigest,
  bindRendererAuthorityForIpc,
  consumeAgentAuthorityCapability,
  consumeAndBindAgentAuthorityCapability,
  isAgentToolPolicyAllowed,
  issueAgentAuthorityCapabilitiesForSender,
  prepareAgentAuthorityCapability,
  recordLegacyAgentResponse,
  recordRendererHistoryJournalForIpc,
  registerIpcRouter,
} = await import("./ipc.js");

const AGENT_TOOL_MANIFEST = (
  JSON.parse(
    readFileSync(
      new URL("../../agent-tool-manifest.json", import.meta.url),
      "utf8",
    ),
  ) as { tools: Array<{ name: string; effect: string }> }
).tools;

function invokeHandler(): (
  event: { sender: unknown },
  cmd: unknown,
  args: unknown,
) => Promise<Envelope> {
  const handler = mocks.handlers.get(IPC.invoke);
  if (!handler) throw new Error("grim:invoke handler was not registered");
  return handler;
}

/**
 * The raw `db_execute` result of Native (`serialize_profile_egress_db_result`
 * in grimodex-node): every row is an object keyed by column name, with the
 * internal result-kind marker still attached (Main strips it later, for the
 * renderer only).
 */
function nativeDbReadResult(rows: Array<Record<string, unknown>>): string {
  return JSON.stringify({ rows, __grimodexDbResultKind: "read" });
}

const activeNarrativeMaintenanceCiSeam: Extract<
  NarrativeMaintenanceCiSeam,
  { active: true }
> = {
  active: true,
  ownerToken: "c2-5b-product-journey-owner-v1",
  nonce: "test-nonce",
  fault: null,
  trigger: "foreground-workspace-wake",
  setup: null,
  freshness: null,
  freshnessHoldProjectId: null,
  productJourneyBarrierId: "barrier-test",
  correlation: "correlation-test",
};

async function issueAgentCapability(
  toolName: string,
  input: Record<string, unknown>,
  senderId: number,
  model = "gpt-test",
): Promise<{
  capability?: string;
  requestId: string;
  chatMessageId?: string;
  executionId?: string;
  mainOwnedProvenanceId?: string;
  expectedEntityId?: string;
}> {
  const sendAgentMessage = vi.fn(async () =>
    JSON.stringify({
      blocks: [{ type: "tool_use", id: "call-1", name: toolName, input }],
      stopReason: "tool_use",
    }),
  );
  const dbExecute = vi.fn(async () =>
    nativeDbReadResult([
      {
        ai_policy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      },
    ]),
  );
  registerIpcRouter(
    {
      dbExecute,
      getAiSettings: vi.fn(async () =>
        JSON.stringify({ provider: "openai", model }),
      ),
      sendAgentMessage,
    } as unknown as NapiBackendLike,
    {},
    {
      resolveApiKeyForRequest: vi.fn(() => "test-key"),
      getApiKeyForRequest: vi.fn(() => null),
    },
  );
  const chatMessageId = `assistant-${toolName}`;
  const executionId = `execution-${toolName}`;
  const envelope = await invokeHandler()(
    { sender: { id: senderId } },
    "send_agent_message",
    {
      messages: [{ role: "user", content: "write" }],
      tools: [{ name: toolName }],
      provider: "openai",
      model,
      chatMessageId,
      auditContext: {
        expectedWorkspacePath: "/tmp/workspace",
        projectId: "p1",
        operationId: `turn-${toolName}`,
        executionId,
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    },
  );
  if (!envelope.ok) throw new Error(envelope.error);
  const grant = (
    envelope.value as {
      agentAuthorityCapabilities?: Record<
        string,
        {
          capability: string;
          executionId: string;
          chatMessageId: string;
          mainOwnedProvenanceId: string;
          expectedEntityId?: string;
        }
      >;
    }
  ).agentAuthorityCapabilities?.["call-1"];
  const requestId = agentAuthorityRequestId({
    toolName,
    projectId: "p1",
    executionId,
    toolCallId: "call-1",
  });
  return { ...grant, requestId };
}

function agentCapabilityPayload(
  grant: Awaited<ReturnType<typeof issueAgentCapability>>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    projectId: "p1",
    requestId: grant.requestId,
    eventUid: `${grant.requestId}:event`,
    origin: "ai-apply",
    chatMessageId: grant.chatMessageId,
    toolCallId: "call-1",
    executionId: grant.executionId,
    mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
    agentAuthorityCapability: grant.capability,
    ...extra,
  };
}

function prepareApprovalCapability(
  toolName: string,
  input: Record<string, unknown>,
  approvedBaseVersions:
    | readonly {
        readonly id: string;
        readonly version: number;
      }[]
    | null,
  senderId = 719,
  expected: AgentApprovalExpected | null = null,
  includeApprovedTarget = true,
) {
  const canonicalInputDigest = agentToolInputDigest(toolName, input);
  if (!canonicalInputDigest) throw new Error("unsupported test input");
  const prepared = prepareAgentAuthorityCapability({
    senderId,
    projectId: "p1",
    toolName,
    toolCallId: "call-1",
    executionId: `execution-${toolName}`,
    chatMessageId: `assistant-${toolName}`,
    model: "gpt-test",
    modelInput: input,
    canonicalInputDigest,
    ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
    origin: "approval-exchange",
    ...(includeApprovedTarget
      ? { approvedTarget: { baseVersions: approvedBaseVersions, expected } }
      : {}),
  });
  if (!prepared) throw new Error("could not prepare test capability");
  prepared.activate();
  return {
    ...prepared.grant,
    requestId: agentAuthorityRequestId({
      toolName,
      projectId: "p1",
      executionId: prepared.grant.executionId,
      toolCallId: "call-1",
    }),
  };
}

function policyRow(
  structureWrite: boolean,
  bodyWrite: boolean,
  knowledgeWrite = true,
) {
  return nativeDbReadResult([
    {
      ai_policy: JSON.stringify({
        preset: "custom",
        toggles: {
          chat: true,
          analysis: true,
          knowledgeWrite,
          structureWrite,
          bodyWrite,
        },
      }),
    },
  ]);
}

beforeEach(() => {
  mocks.handlers.clear();
  vi.clearAllMocks();
  delete process.env.GRIMODEX_WORKSPACE_OPEN_TRACE;
});

afterEach(() => {
  delete process.env.GRIMODEX_WORKSPACE_OPEN_TRACE;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("legacy の台帳更新", () => {
  const key = { executionId: "台帳の応答", toolCallId: "call-1" };
  const defaultTool = "create_foreshadow";
  const defaultInput = { title: "伏線" };
  const treeInput = {
    kind: "scaffold",
    ops: [
      {
        op: "create",
        tempId: "tmp:s",
        parentRef: null,
        nodeType: "scene",
        title: "場面",
      },
    ],
  };

  function fixture(
    toolName = defaultTool,
    input: Record<string, unknown> = defaultInput,
    nativeMethod = "agentForeshadowCreate",
    enabled = true,
  ) {
    const calls: string[] = [];
    const isCurrent = vi.fn(() => true);
    const resolveRun = vi.fn<AgentRunResolver["resolveRun"]>(() => ({
      kind: "recorded" as const,
      runId: "run-ledger",
      isCurrent,
      transact: vi.fn(),
    }));
    const recorder = {
      resolveRun,
      recordResponse: vi.fn(async () => {
        calls.push("recordResponse");
        return "recorded" as const;
      }),
      recordSubagentExecution: vi.fn(async () => {}),
      updateToolCall: vi.fn(
        async (
          _run: string,
          _key: typeof key,
          update: {
            capabilityState?: string;
            executionState?: string;
            expectedProvenanceId?: string;
          },
        ) => {
          calls.push(update.capabilityState ?? update.executionState!);
        },
      ),
    };
    const native = vi.fn(async (payload: Record<string, unknown>) => {
      calls.push("dispatch");
      if (toolName === "propose_scene_body") {
        return JSON.stringify({
          stagingId: "stage",
          sceneId: payload.sceneId,
          status: "proposed",
        });
      }
      if (toolName === "apply_ai_tree_plan") {
        return JSON.stringify({
          versions: [],
          changeEventUid: payload.requestId,
          undoJournalId: payload.requestId,
        });
      }
      return JSON.stringify({
        entityId: "entity",
        version: 1,
        changeEventUid: payload.eventUid,
        undoJournalId: "journal",
      });
    });
    const evidence = vi.fn();
    const dbExecute = vi.fn(async () => policyRow(true, true));
    const workspaceBinding = vi.fn(() =>
      JSON.stringify({ authorityId: "workspace", generation: 1 }),
    );
    const assertInvoke = vi.fn();
    const assertPlaintextPublication = vi.fn();
    const sender = { id: 715, isDestroyed: vi.fn(() => false) };
    const backend = {
      getAiSettings: async () =>
        JSON.stringify({ provider: "openai", model: "gpt-test" }),
      dbExecute,
      getNarrativeMaintenanceWorkspaceBinding: workspaceBinding,
      sendAgentMessage: async () =>
        JSON.stringify({
          blocks: [
            { type: "tool_use", id: key.toolCallId, name: toolName, input },
          ],
        }),
      [nativeMethod]: native,
      agentRunReadToolCommitEvidence: evidence,
    } as unknown as NapiBackendLike;
    const register = (legacyApprovalEnabled = false, identity?: object) =>
      registerIpcRouter(
        backend,
        {},
        {
          resolveApiKeyForRequest: () => "test-key",
          getApiKeyForRequest: () => null,
        },
        undefined,
        undefined,
        {
          issueCallerIdentity: () => identity,
          isIssuedCallerIdentity: () => true,
          assertInvoke,
          assertPlaintextPublication,
        } as unknown as Parameters<typeof registerIpcRouter>[5],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        enabled ? { enabled: true, recorder } : { enabled: false },
        undefined,
        undefined,
        {
          legacyApprovalEnabled,
          begin: vi.fn(),
          answer: vi.fn(),
          get: vi.fn(),
        },
      );
    register();

    const sendArgs = {
      messages: [],
      tools: [],
      chatMessageId: "assistant-ledger",
      auditContext: {
        expectedWorkspacePath: "/tmp/workspace",
        projectId: "p1",
        operationId: "turn-ledger",
        executionId: key.executionId,
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    };
    const send = async () => {
      const envelope = await invokeHandler()(
        { sender },
        "send_agent_message",
        sendArgs,
      );
      if (!envelope.ok) throw new Error(envelope.error);
      const value = envelope.value as {
        agentAuthorityCapabilities?: Record<
          string,
          Awaited<ReturnType<typeof issueAgentCapability>>
        >;
      };
      const grant = value.agentAuthorityCapabilities?.[key.toolCallId];
      return (
        grant && {
          ...grant,
          requestId: agentAuthorityRequestId({
            toolName,
            projectId: "p1",
            ...key,
          }),
        }
      );
    };
    const issueWithoutLedger = async (options?: { issuer: "mastra" }) => {
      const reply = {
        blocks: [
          { type: "tool_use", id: key.toolCallId, name: toolName, input },
        ],
      };
      const issued = (await issueAgentAuthorityCapabilitiesForSender(
        sender.id,
        sendArgs,
        reply,
        backend,
        undefined,
        undefined,
        options,
      )) as {
        agentAuthorityCapabilities: Record<
          string,
          AgentAuthorityCapabilityGrant
        >;
      };
      return {
        ...issued.agentAuthorityCapabilities?.[key.toolCallId],
        requestId: agentAuthorityRequestId({
          toolName,
          projectId: "p1",
          ...key,
        }),
      };
    };
    const command = AGENT_TOOL_COMMANDS[toolName]?.command ?? "db_execute";
    const run = (
      grant: Awaited<ReturnType<typeof send>>,
      wire: Record<string, unknown> = input,
      caller = sender,
    ) =>
      invokeHandler()({ sender: caller }, command, {
        payload: {
          ...agentCapabilityPayload(grant ?? { requestId: "missing" }, wire),
          sessionId: "session-ledger",
          ...(grant?.expectedEntityId && toolName === "create_foreshadow"
            ? { foreshadowId: grant.expectedEntityId }
            : {}),
        },
      });
    return {
      calls,
      recorder,
      native,
      evidence,
      backend,
      dbExecute,
      workspaceBinding,
      assertInvoke,
      assertPlaintextPublication,
      sender,
      isCurrent,
      register,
      send,
      issueWithoutLedger,
      // 発行の可否とは別に、消費側が既発行の record をどう扱うかも固定する。
      async mastraConsumerGrant() {
        if (!approvalOnly.has(toolName)) {
          const before = dbExecute.mock.calls.length;
          const grant = await issueWithoutLedger({ issuer: "mastra" });
          expect(dbExecute).toHaveBeenCalledTimes(before + 1);
          return grant;
        }
        const call = { ...key, projectId: "p1", toolName };
        const prepared = prepareAgentAuthorityCapability({
          ...call,
          issuer: "mastra",
          senderId: sender.id,
          chatMessageId: sendArgs.chatMessageId,
          model: null,
          modelInput: input,
          canonicalInputDigest: agentToolInputDigest(toolName, input)!,
          ttlMs: 60_000,
        })!;
        prepared.activate();
        return { ...prepared.grant, requestId: agentAuthorityRequestId(call) };
      },
      run,
    };
  }

  describe("出来事の更新の承認の印", () => {
    const modelInput = { eventId: "event-1", title: "edit" };
    const wire = { ...modelInput, baseVersion: 7 };
    const stamp: AgentEventUpdateApproval = {
      approvalId: "approval",
      operation: "event.update",
      projectId: "p1",
      eventId: "event-1",
      approvedPaths: [{ eventId: "event-1", path: "/title" }],
      eventVersion: 7,
      eventFingerprint: "private-fingerprint",
      toolCallId: "call-1",
      approvedAt: 1234,
    };
    const input = {
      senderId: 715,
      projectId: "p1",
      toolName: "update_event",
      ...key,
      chatMessageId: "assistant-ledger",
      model: "gpt-test",
      modelInput,
      canonicalInputDigest: agentToolInputDigest("update_event", modelInput)!,
      origin: "approval-exchange" as const,
      ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
      stillApproved: () => true,
      approvedTarget: {
        baseVersions: [{ id: "event-1", version: 7 }],
        expected: null,
      },
      humanApproval: stamp,
    };
    function setup({ withIdentity = false, recording = false } = {}) {
      const f = fixture(
        "update_event",
        modelInput,
        "agentEventUpdate",
        recording,
      );
      const identity = withIdentity
        ? {
            senderId: f.sender.id,
            workspaceId: "workspace",
            profileId: "profile",
            callerId: "caller",
            callerEpoch: 1,
            sessionId: "session",
          }
        : undefined;
      f.register(true, identity);
      const humanApproval = structuredClone(stamp);
      const stillApproved = vi.fn(input.stillApproved);
      const prepared = prepareAgentAuthorityCapability({
        ...input,
        stillApproved,
        humanApproval,
      })!;
      const grant = {
        ...prepared.grant,
        requestId: agentAuthorityRequestId(input),
      };
      prepared.activate();
      return { ...f, prepared, humanApproval, identity, grant, stillApproved };
    }

    it.each([false, true])(
      "一度だけ固定した印を渡す（呼び手の識別情報：%s）",
      async (withIdentity) => {
        const f = setup({ withIdentity });
        expect(JSON.stringify(f.prepared.grant)).not.toMatch(
          /humanApproval|approvedPaths|private-fingerprint/,
        );
        f.humanApproval.eventFingerprint = "changed";
        f.humanApproval.approvedPaths[0].path = "/note";
        f.humanApproval.approvedPaths.push({
          eventId: "event-1",
          path: "/kind",
        });
        expect((await f.run(f.grant, wire)).ok).toBe(true);
        expect(f.native).toHaveBeenCalledOnce();
        const approval = f.native.mock.calls[0][0]
          .humanApproval as AgentEventUpdateApproval;
        expect(approval).toStrictEqual(stamp);
        expect(Object.isFrozen(approval)).toBe(true);
        expect(Object.isFrozen(approval.approvedPaths)).toBe(true);
        expect(Object.isFrozen(approval.approvedPaths[0])).toBe(true);
        const calls = f.assertInvoke.mock.calls.filter(([, args]) =>
          Object.hasOwn(args, "payload"),
        );
        expect(calls.length).toBeGreaterThan(0);
        for (const [, args] of calls) {
          if (withIdentity) {
            expect(Object.hasOwn(args, "callerIdentity")).toBe(true);
            expect(args.callerIdentity).toBe(f.identity);
          }
          expect(args[MAIN_EVENT_UPDATE_APPROVAL_SIDECAR]).toBe(approval);
          expect(JSON.stringify(args)).not.toMatch(
            /approvedPaths|private-fingerprint/,
          );
        }
        expect((await f.run(f.grant, wire)).ok).toBe(false);
        expect(f.native).toHaveBeenCalledOnce();
      },
    );

    it("題にメモを足した書込みを拒み、許可を使い切る", async () => {
      const f = setup();
      expect((await f.run(f.grant, { ...wire, note: "extra" })).ok).toBe(false);
      expect((await f.run(f.grant, wire)).ok).toBe(false);
      expect(f.native).not.toHaveBeenCalled();
    });

    it.each(["取り消し", "期限切れ", "方針の変更", "窓の終了"])(
      "印があっても書き込まない：%s",
      async (reason) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const f = setup();
        if (reason === "取り消し") f.prepared.revoke();
        if (reason === "期限切れ") vi.setSystemTime(Date.now() + 60_000);
        if (reason === "方針の変更")
          f.dbExecute.mockResolvedValueOnce(
            nativeDbReadResult([
              {
                ai_policy:
                  '{"preset":"custom","toggles":{"knowledgeWrite":false}}',
              },
            ]),
          );
        if (reason === "窓の終了") {
          const { BrowserWindow } = await import("electron");
          let closed = false;
          vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce({
            isDestroyed: () => closed,
          } as InstanceType<typeof BrowserWindow>);
          f.dbExecute.mockImplementationOnce(async () => {
            closed = true;
            return policyRow(true, true);
          });
        }
        expect((await f.run(f.grant, wire)).ok).toBe(false);
        expect((await f.run(f.grant, wire)).ok).toBe(false);
        expect(f.native).not.toHaveBeenCalled();
      },
    );

    it.each(["停止", "期限切れ"])(
      "印のある許可の消費を記録中に%sなら Native を呼ばない",
      async (reason) => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const f = setup({ recording: true });
        const consumed = deferred<void>();
        const resume = deferred<void>();
        const update = f.recorder.updateToolCall.getMockImplementation()!;
        f.recorder.updateToolCall.mockImplementationOnce(async (...args) => {
          await update(...args);
          if (args[2].capabilityState === "consumed") {
            consumed.resolve();
            await resume.promise;
          }
        });
        const writing = f.run(f.grant, wire);
        try {
          await Promise.race([consumed.promise, writing]);
          expect(f.calls).toEqual(["consumed"]);
          expect(f.assertInvoke).toHaveBeenCalledWith(
            "agent_event_update",
            expect.objectContaining({
              [MAIN_EVENT_UPDATE_APPROVAL_SIDECAR]: stamp,
            }),
          );
          expect(f.native).not.toHaveBeenCalled();
          if (reason === "停止") f.stillApproved.mockReturnValue(false);
          else vi.setSystemTime(Date.now() + AGENT_APPROVAL_CAPABILITY_TTL_MS);
        } finally {
          resume.resolve();
        }
        await expect(writing).resolves.toEqual({
          ok: false,
          error: "AGENT_APPROVAL_OWNER_UNAVAILABLE",
        });
        expect(f.native).not.toHaveBeenCalled();
        expect(f.calls).toEqual(["consumed", "failed"]);
      },
    );

    it("更新の許可で削除を呼べない", async () => {
      const f = setup();
      const agentEventDelete = vi.fn();
      registerIpcRouter({
        agentEventDelete,
        dbExecute: f.dbExecute,
      } as unknown as NapiBackendLike);
      const result = await invokeHandler()(
        { sender: f.sender },
        "agent_event_delete",
        {
          payload: agentCapabilityPayload(f.grant, {
            ...wire,
            sessionId: "session",
          }),
        },
      );
      expect(result.ok).toBe(false);
      expect(agentEventDelete).not.toHaveBeenCalled();
    });

    it("別の道具の印と発行元のない印を拒む", () => {
      expect(
        prepareAgentAuthorityCapability({ ...input, toolName: "delete_event" }),
      ).toBeNull();
      expect(
        prepareAgentAuthorityCapability({ ...input, origin: undefined }),
      ).toBeNull();
    });

    it("旗が閉じている時は応答の許可に印がなく、画面からの印を拒む", async () => {
      const f = fixture("update_event", modelInput, "agentEventUpdate", false);
      f.register(false);
      expect((await f.run(await f.send(), wire)).ok).toBe(true);
      expect(f.native.mock.calls[0][0]).not.toHaveProperty("humanApproval");
      const calls = f.assertInvoke.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "agent_event_update" && Object.hasOwn(args, "payload"),
      );
      expect(calls.length).toBeGreaterThan(0);
      for (const [, args] of calls)
        expect(Object.getOwnPropertySymbols(args)).toEqual([]);
      expect(
        (await f.run(await f.send(), { ...wire, humanApproval: stamp })).ok,
      ).toBe(false);
      expect(f.native).toHaveBeenCalledOnce();
    });
  });

  const toolCases: ReadonlyArray<
    [string, string, Record<string, unknown>, Record<string, unknown>?]
  > = [
    [
      "create_codex_entry",
      "agentCodexCreate",
      { type: "character", name: "名前" },
    ],
    [
      "update_codex_entry",
      "agentCodexUpdate",
      { id: "entry", name: "名前" },
      { entryId: "entry", name: "名前" },
    ],
    ["create_foreshadow", "agentForeshadowCreate", defaultInput],
    [
      "update_foreshadow",
      "agentForeshadowUpdate",
      { id: "f", baseVersion: 1, title: "伏線" },
      { foreshadowId: "f", baseVersion: 1, title: "伏線" },
    ],
    ["create_snippet", "agentSnippetCreate", { title: "断片" }],
    ["create_event", "agentEventCreate", { title: "出来事" }],
    [
      "update_event",
      "agentEventUpdate",
      { eventId: "e", title: "出来事" },
      { eventId: "e", title: "出来事", baseVersion: 1 },
    ],
    [
      "update_event",
      "agentEventUpdate",
      { eventId: "e", precision: "approx" },
      { eventId: "e", precision: "approx", baseVersion: 1 },
    ],
    [
      "delete_event",
      "agentEventDelete",
      { eventId: "e" },
      { eventId: "e", baseVersion: 1 },
    ],
    [
      "stamp_scene_event",
      "agentSceneEventLink",
      { sceneId: "s", eventId: "e" },
    ],
    [
      "unstamp_scene_event",
      "agentSceneEventUnlink",
      { sceneId: "s", eventId: "e" },
    ],
    [
      "set_event_participants",
      "agentEventSetParticipants",
      { eventId: "e", codexEntryIds: ["entry"] },
      { eventId: "e", codexEntryIds: ["entry"], baseVersion: 1 },
    ],
    [
      "add_event_relation",
      "agentEventRelationAdd",
      { causeEventId: "e", effectEventId: "f" },
    ],
    [
      "remove_event_relation",
      "agentEventRelationRemove",
      { causeEventId: "e", effectEventId: "f" },
    ],
    [
      "apply_ai_tree_plan",
      "aiTreePlanApply",
      treeInput,
      {
        ...treeInput,
        redo: false,
        updatedAt: "2026-12-04T00:00:00.000Z",
        creates: [
          {
            id: "s",
            tempId: "tmp:s",
            parentId: null,
            synopsis: null,
            nodeType: "scene",
            title: "場面",
            sortOrder: "a0",
          },
        ],
        updates: [],
      },
    ],
    [
      "propose_scene_body",
      "agentProposeSceneBody",
      { sceneId: "s", text: "本文", mode: "append" },
      { sceneId: "s", proposedContent: "本文", mode: "append" },
    ],
  ];

  function dialogPayload(synopsis: string | null = null) {
    const [op] = treeInput.ops;
    return {
      projectId: "p1",
      sessionId: "session",
      requestId: "dialog-forward",
      updatedAt: "2026-12-04T00:00:00.000Z",
      model: null,
      traceId: "dialog-trace",
      kind: treeInput.kind,
      ops: [{ ...op, synopsis }],
      creates: [
        {
          id: "s",
          tempId: op.tempId,
          parentId: null,
          synopsis,
          nodeType: op.nodeType,
          title: op.title,
          sortOrder: "a0",
        },
      ],
      updates: [],
      redo: false,
    };
  }

  it.each([
    [false, true, null, false],
    [true, false, "概要", false],
    [true, false, null, true],
    [true, true, "概要", true],
  ] as const)(
    "ダイアログの Main policy: structure=%s body=%s synopsis=%j",
    async (structure, body, synopsis, allowed) => {
      const f = fixture("apply_ai_tree_plan", treeInput, "aiTreePlanApply");
      f.dbExecute.mockResolvedValue(policyRow(structure, body));
      const result = await invokeHandler()(
        { sender: f.sender },
        "ai_tree_dialog_apply",
        {
          payload: dialogPayload(synopsis),
        },
      );
      expect(result).toMatchObject(
        allowed
          ? { ok: true }
          : { ok: false, error: "AGENT_TOOL_POLICY_DENIED" },
      );
      expect(f.calls).toEqual(allowed ? ["dispatch"] : []);
      expect(f.recorder.resolveRun).not.toHaveBeenCalled();
    },
  );

  it.each(["unreadable", "closed"])(
    "ダイアログの policy 読み取り中の失敗を拒む: %s",
    async (failure) => {
      const f = fixture("apply_ai_tree_plan", treeInput, "aiTreePlanApply");
      f.dbExecute.mockImplementationOnce(async () => {
        if (failure === "unreadable") throw new Error("unavailable");
        f.sender.isDestroyed.mockReturnValue(true);
        return policyRow(true, true);
      });
      expect(
        await invokeHandler()({ sender: f.sender }, "ai_tree_dialog_apply", {
          payload: dialogPayload(),
        }),
      ).toEqual({ ok: false, error: "AGENT_TOOL_POLICY_DENIED" });
      expect(f.native).not.toHaveBeenCalled();
    },
  );

  it("記録中もダイアログは許可を消費せず、agent の自称は拒む", async () => {
    const f = fixture("apply_ai_tree_plan", treeInput, "aiTreePlanApply");
    const grant = await f.send();
    expect(grant?.capability).toBeTruthy();
    const route = (cmd: string, payload: Record<string, unknown>) =>
      invokeHandler()({ sender: f.sender }, cmd, { payload });
    const payload = {
      ...dialogPayload(),
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      surface: "in-app-agent",
    };
    expect((await route("ai_tree_plan_apply", payload)).ok).toBe(false);
    expect(
      (
        await route("ai_tree_dialog_apply", {
          ...payload,
          agentAuthorityCapability: grant!.capability,
        })
      ).ok,
    ).toBe(true);
    expect(f.calls).toEqual(["recordResponse", "issued", "dispatch"]);
    const wire = toolCases.find(([name]) => name === "apply_ai_tree_plan")![3];
    expect((await f.run(grant, wire)).ok).toBe(true);
  });

  it.each(toolCases)("%s の台帳遷移", async (tool, method, input, wire) => {
    const f = fixture(tool, input, method);
    const grant = await f.send();
    expect(grant?.capability).toEqual(expect.any(String));
    expect(f.recorder.resolveRun).toHaveBeenCalledWith({
      senderId: f.sender.id,
      projectId: "p1",
      executionId: key.executionId,
    });
    expect(f.recorder.updateToolCall.mock.calls).toEqual([
      [
        "run-ledger",
        key,
        {
          capabilityState: "issued",
          mainOwnedProvenanceId: grant?.mainOwnedProvenanceId,
        },
      ],
    ]);
    const result = await f.run(grant, wire);
    if (!result.ok) throw new Error(result.error);
    expect(f.recorder.updateToolCall.mock.calls.slice(1)).toEqual([
      [
        "run-ledger",
        key,
        {
          capabilityState: "consumed",
          expectedProvenanceId: grant?.mainOwnedProvenanceId,
        },
      ],
      [
        "run-ledger",
        key,
        {
          executionState: "committed",
          expectedProvenanceId: grant?.mainOwnedProvenanceId,
        },
      ],
    ]);
    expect(f.calls).toEqual([
      "recordResponse",
      "issued",
      "consumed",
      "dispatch",
      "committed",
    ]);
    expect(f.evidence).not.toHaveBeenCalled();
  });

  it.each(
    [...AGENT_APPROVAL_PROTECTED_TOOLS, "propose_scene_body"].flatMap((tool) =>
      [true, false].map((recording) => ({ tool, recording })),
    ),
  )(
    "承認の旗が開くと $tool の旧 grant の扱いは記録の旗 ($recording) に依存しない",
    async ({ tool, recording }) => {
      const toolCase = toolCases.find(([name]) => name === tool);
      if (!toolCase) throw new Error(`Missing tool fixture: ${tool}`);
      const [, method, input] = toolCase;
      const f = fixture(tool, input, method, recording);
      f.register(true);
      const grant = await f.send();
      if (AGENT_APPROVAL_PROTECTED_TOOLS.has(tool)) {
        expect(grant).toBeUndefined();
        expect(f.recorder.updateToolCall).not.toHaveBeenCalled();
      } else {
        expect(grant?.capability).toEqual(expect.any(String));
      }
    },
  );

  it("保護対象の旧 grant は台帳の前で拒まれ、一度きりで消える", async () => {
    const f = fixture();
    const grant = await f.send();
    expect(grant?.capability).toEqual(expect.any(String));
    const invalid = await f.run(undefined);
    expect(invalid).toMatchObject({ ok: false });
    f.register(true);
    expect(await f.run(grant)).toEqual(invalid);
    f.register(false);
    expect(await f.run(grant)).toEqual(invalid);
    expect(f.calls).toEqual(["recordResponse", "issued"]);
    expect(f.native).not.toHaveBeenCalled();
    expect(await f.run(await f.send())).toMatchObject({ ok: true });
  });

  it("台帳がない場合も保護対象の旧 grant は Native の前で拒む", async () => {
    const f = fixture(
      defaultTool,
      defaultInput,
      "agentForeshadowCreate",
      false,
    );
    const grant = await f.send();
    expect(grant?.capability).toEqual(expect.any(String));
    f.register(true);
    await expect(f.run(grant)).resolves.toMatchObject({ ok: false });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("直前の検査を持たない交換の grant は、承認の旗が開いていれば拒む", async () => {
    const f = fixture(
      defaultTool,
      defaultInput,
      "agentForeshadowCreate",
      false,
    );
    const issue = () =>
      prepareApprovalCapability(defaultTool, defaultInput, null, f.sender.id);
    f.register(true);
    await expect(f.run(issue())).resolves.toMatchObject({ ok: false });
    expect(f.native).not.toHaveBeenCalled();
    // 同じ形の grant は、旗が閉じていれば通る（拒む理由が旗の判定だけであることの対照）。
    f.register(false);
    expect(await f.run(issue())).toMatchObject({ ok: true });
    expect(f.native).toHaveBeenCalledOnce();
  });

  const approvalOnly = new Set([
    "delete_event",
    "remove_event_relation",
    "apply_ai_tree_plan",
  ]);
  it.each(toolCases.filter(([name]) => approvalOnly.has(name)))(
    "%s の応答時の許可は Mastra だけ発行しない",
    async (name, method, input) => {
      const f = fixture(name, input, method);
      expect(
        (await f.issueWithoutLedger({ issuer: "mastra" })).capability,
      ).toBeUndefined();
      expect(f.dbExecute).not.toHaveBeenCalled();
      expect((await f.issueWithoutLedger()).capability).toBeTruthy();
    },
  );

  const delegatedTools = new Set(["apply_ai_tree_plan", "propose_scene_body"]);
  const delegatedCases = toolCases.filter(([tool]) => delegatedTools.has(tool));
  const unavailable = { ok: false, error: "AGENT_LEDGER_RUN_UNAVAILABLE" };

  it.each(delegatedCases)(
    "Mastra が画面に委譲した %s は承認・記録が有効でも台帳を更新せず一度だけ通る",
    async (tool, method, input, wire) => {
      const f = fixture(tool, input, method);
      f.register(true);
      const grant = await f.mastraConsumerGrant();
      expect(await f.run(grant, wire)).toMatchObject({ ok: true });
      expect(await f.run(grant, wire)).toMatchObject(unavailable);
      expect(f.native).toHaveBeenCalledOnce();
      expect(f.recorder.updateToolCall).not.toHaveBeenCalled();
    },
  );

  it.each(delegatedCases)(
    "Mastra が画面に委譲した %s は記録の有無によらず Native の前に受付を検査する",
    async (tool, method, input, wire) => {
      for (const enabled of [false, true]) {
        const f = fixture(tool, input, method, enabled);
        f.register(true);
        const issue = () => f.mastraConsumerGrant();
        expect(await f.run(await issue(), wire)).toMatchObject({ ok: true });
        const recheck = tool === "apply_ai_tree_plan";
        expect(f.assertInvoke).toHaveBeenCalledTimes(recheck ? 2 : 1);
        expect(f.assertInvoke).toHaveBeenCalledBefore(f.native);
        f.assertInvoke.mockImplementationOnce(() => {
          throw new Error("受付を拒否");
        });
        expect(await f.run(await issue(), wire)).toMatchObject({
          ok: false,
          error: recheck ? "AGENT_TOOL_POLICY_DENIED" : "受付を拒否",
        });
        expect(f.native).toHaveBeenCalledOnce();
        expect(f.recorder.updateToolCall).not.toHaveBeenCalled();
      }
    },
  );

  describe("Mastra が発行した許可の消費", () => {
    const denied = { ok: false, error: "AGENT_TOOL_POLICY_DENIED" };
    const protectedCases = toolCases.filter(([tool]) =>
      AGENT_APPROVAL_PROTECTED_TOOLS.has(tool),
    );

    async function issue(f: ReturnType<typeof fixture>) {
      const grant = await f.mastraConsumerGrant();
      expect(grant.capability).toBeTruthy();
      f.dbExecute.mockClear();
      return grant;
    }

    async function direct(
      [tool, method, input, wire] = protectedCases.find(
        ([name]) => name === "create_codex_entry",
      )!,
    ) {
      const f = fixture(tool, input, method);
      const grant = await issue(f);
      const bind = () =>
        consumeAndBindAgentAuthorityCapability(
          AGENT_TOOL_COMMANDS[tool].command,
          agentCapabilityPayload(grant, wire ?? input),
          f.sender.id,
          f.backend,
        );
      return { ...f, bind };
    }

    it.each(protectedCases)(
      "%s は必要な軸の許可だけで一度束縛でき、その軸の拒否と SQL NULL では束縛できない（%s、%j）",
      async (tool, method, input, wire) => {
        const structure = tool === "apply_ai_tree_plan";
        for (const [row, allowed] of [
          [policyRow(structure, false, !structure), true],
          [policyRow(!structure, true, structure), false],
          [nativeDbReadResult([{ ai_policy: null }]), false],
        ] as const) {
          const f = await direct([tool, method, input, wire]);
          f.dbExecute.mockResolvedValueOnce(row);
          const bound = await f.bind();
          if (allowed) expect(bound).not.toBeNull();
          else expect(bound).toBeNull();
          expect(await f.bind()).toBeNull();
          expect(f.dbExecute).toHaveBeenCalledOnce();
        }
      },
    );

    it.each([
      ["knowledgeWrite off", policyRow(true, true, false)],
      ["0 行", nativeDbReadResult([])],
      [
        "複数行",
        nativeDbReadResult(
          Array(2).fill(JSON.parse(policyRow(true, true)).rows[0]),
        ),
      ],
      ["列なし", nativeDbReadResult([{}])],
      ["不正な JSON", "{"],
      ["読取り失敗", null],
    ] as const)(
      "create_codex_entry は方針が %s なら束縛できず再利用できない",
      async (_, row) => {
        const f = await direct();
        if (row === null)
          f.dbExecute.mockRejectedValueOnce(new Error("read failed"));
        else f.dbExecute.mockResolvedValueOnce(row);
        expect(await f.bind()).toBeNull();
        expect(await f.bind()).toBeNull();
        expect(f.dbExecute).toHaveBeenCalledOnce();
      },
    );

    it.each([
      [true, true],
      [false, false],
      [false, true],
    ])(
      "並行する読みの結果が %s、%s でも消費は一度まで",
      async (first, second) => {
        const f = await direct();
        const pending = deferred<string>();
        f.dbExecute
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValueOnce(policyRow(true, true, first));
        const later = f.bind();
        const earlier = await f.bind();
        expect(f.dbExecute).toHaveBeenCalledTimes(2);
        pending.resolve(policyRow(true, true, second));
        expect(earlier !== null).toBe(first);
        expect(await later).toBeNull();
      },
    );

    it.each([
      [true, true, "概要", true],
      [true, false, "概要", false],
      [false, true, null, false],
    ] as const)(
      "作成だけの構成案の方針の再確認（structureWrite=%s、bodyWrite=%s、synopsis=%j）",
      async (structure, body, synopsis, allowed) => {
        const { kind, ops, creates, updates, updatedAt, redo } =
          dialogPayload(synopsis);
        const input = { kind, ops };
        const wire = { ...input, creates, updates, updatedAt, redo };
        const f = fixture("apply_ai_tree_plan", input, "aiTreePlanApply");
        const grant = await issue(f);
        f.dbExecute.mockResolvedValueOnce(policyRow(structure, body));
        expect(await f.run(grant, wire)).toMatchObject(
          allowed ? { ok: true } : denied,
        );
        expect((await f.run(grant, wire)).ok).toBe(false);
        expect(f.dbExecute).toHaveBeenCalledOnce();
        expect(f.native).toHaveBeenCalledTimes(allowed ? 1 : 0);
      },
    );

    it("propose_scene_body は消費時に方針を読み直さない", async () => {
      const [tool, method, input, wire] = delegatedCases.find(
        ([name]) => name === "propose_scene_body",
      )!;
      const f = fixture(tool, input, method);
      const grant = await issue(f);
      f.dbExecute.mockResolvedValue(policyRow(true, false));
      expect(await f.run(grant, wire)).toMatchObject({ ok: true });
      expect(f.dbExecute).not.toHaveBeenCalled();
      expect(f.native).toHaveBeenCalledOnce();
    });

    it.each(["送信元", "窓", "workspace", "profile", "caller identity"])(
      "構成案の方針を待つ間に %s が変わると書き込まず、許可は再利用できない",
      async (changed) => {
        const { BrowserWindow } = await import("electron");
        const [tool, method, input, wire] = delegatedCases.find(
          ([name]) => name === "apply_ai_tree_plan",
        )!;
        const f = fixture(tool, input, method);
        const gate = await createProfileEgressGate({
          ...f.backend,
          initializeProfileEgress: async () =>
            JSON.stringify({
              profileId: "profile",
              callerEpoch: 1,
              restricted: false,
              handlesInvalidated: false,
              inFlightStopped: true,
              sqlPolicy: nativeSqlPolicyV3(),
            }),
          registerProfileEgressCaller: vi.fn(),
          invalidateProfileEgressCallers: vi.fn(),
        });
        gate.observeBackendEvent?.("workspace:opened", { path: "/first" });
        const original = gate.issueCallerIdentity(f.sender.id);
        registerIpcRouter(f.backend, {}, undefined, undefined, undefined, gate);
        const grant = await issue(f);
        const pending = deferred<string>();
        f.dbExecute.mockReturnValueOnce(pending.promise);
        let destroyed = false;
        let activating = false;
        Object.defineProperty(gate, "activating", { get: () => activating });
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce({
          isDestroyed: () => destroyed,
        } as InstanceType<typeof BrowserWindow>);
        const result = f.run(grant, wire);
        await vi.waitFor(() => expect(f.dbExecute).toHaveBeenCalledOnce());
        if (changed === "送信元") f.sender.isDestroyed.mockReturnValue(true);
        if (changed === "窓") destroyed = true;
        if (changed === "profile") activating = true;
        if (changed === "caller identity")
          vi.spyOn(gate, "isIssuedCallerIdentity").mockReturnValueOnce(false);
        if (changed === "workspace") {
          gate.observeBackendEvent?.("workspace:opened", { path: "/second" });
          expect(gate.isIssuedCallerIdentity(original)).toBe(false);
        }
        pending.resolve(policyRow(true, true));
        expect(await result).toEqual(denied);
        f.sender.isDestroyed.mockReturnValue(false);
        destroyed = activating = false;
        expect((await f.run(grant, wire)).ok).toBe(false);
        expect(f.dbExecute).toHaveBeenCalledOnce();
        expect(f.native).not.toHaveBeenCalled();
      },
    );
  });

  it("交換由来の方針の読みが10秒を超えたら拒否し、遅れて許可されても再利用できない", async () => {
    const f = fixture(
      defaultTool,
      defaultInput,
      "agentForeshadowCreate",
      false,
    );
    const grant = prepareApprovalCapability(
      defaultTool,
      defaultInput,
      null,
      f.sender.id,
    );
    expect(grant.capability).toBeTruthy();
    const pending = deferred<string>();
    f.dbExecute.mockReturnValueOnce(pending.promise);
    vi.useFakeTimers();
    const result = f.run(grant);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await Promise.race([result, "pending"])).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.race([result, "pending"])).toEqual({
      ok: false,
      error: "AGENT_TOOL_POLICY_DENIED",
    });
    pending.resolve(policyRow(true, true));
    await vi.advanceTimersByTimeAsync(0);
    expect((await f.run(grant)).ok).toBe(false);
    expect(f.dbExecute).toHaveBeenCalledOnce();
    expect(f.native).not.toHaveBeenCalled();
  });

  it("画面が issuer を名乗っても台帳に束ねられていない木の適用は拒む", async () => {
    const treeCase = toolCases.find(([name]) => name === "apply_ai_tree_plan");
    if (!treeCase) throw new Error("Missing tree tool fixture");
    const [tool, method, input, wire] = treeCase;
    const f = fixture(tool, input, method);
    const grant = await f.issueWithoutLedger();
    expect(await f.run(grant, { ...wire, issuer: "mastra" })).toMatchObject(
      unavailable,
    );
    expect(f.native).not.toHaveBeenCalled();
  });

  it.each(toolCases.filter(([tool]) => !delegatedTools.has(tool)))(
    "Mastra 発行でも画面に委譲しない %s は台帳の入口で拒む",
    async (tool, method, input, wire) => {
      const f = fixture(tool, input, method);
      const grant = await f.mastraConsumerGrant();
      expect(await f.run(grant, wire)).toMatchObject(unavailable);
      expect(f.native).not.toHaveBeenCalled();
    },
  );

  it.each(delegatedCases)(
    "%s の command でも Mastra 発行の record が別の道具なら拒む",
    (tool) => {
      const f = fixture();
      const settle = agentLedgerSettle.createAgentLedgerSettle(
        f.recorder,
        AGENT_TOOL_COMMANDS,
        f.workspaceBinding,
      );
      const ledger = settle.beginInvoke(
        AGENT_TOOL_COMMANDS[tool].command,
        f.isCurrent,
      );
      if (!ledger) throw new Error(`Missing ledger: ${tool}`);
      ledger.bindCapability({
        ...key,
        senderId: f.sender.id,
        projectId: "p1",
        mainOwnedProvenanceId: "provenance",
        issuer: "mastra",
        toolName: defaultTool,
      });
      expect(() => ledger.assertAdmitted({})).toThrow(unavailable.error);
    },
  );

  it("旗が閉じていると発行・書換えを通しても台帳に触らない", async () => {
    const createSettle = vi.spyOn(agentLedgerSettle, "createAgentLedgerSettle");
    const f = fixture(
      defaultTool,
      defaultInput,
      "agentForeshadowCreate",
      false,
    );
    expect(await f.run(await f.send())).toMatchObject({ ok: true });
    expect(f.calls).toEqual(["dispatch"]);
    expect(f.recorder.resolveRun).not.toHaveBeenCalled();
    expect(f.evidence).not.toHaveBeenCalled();
    expect(createSettle).not.toHaveBeenCalled();
  });

  it("旗が閉じていると継承された名前でも方針照会の完了を待つ", async () => {
    const f = fixture("constructor", {}, "agentForeshadowCreate", false);
    let finishPolicy!: (row: string) => void;
    const pendingPolicy = new Promise<string>((resolve) => {
      finishPolicy = resolve;
    });
    f.dbExecute.mockReturnValueOnce(pendingPolicy);
    const completed = vi.fn();
    const sending = f.send().then(completed);
    try {
      await vi.waitFor(() =>
        expect(f.dbExecute).toHaveBeenCalledExactlyOnceWith(
          "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
          ["p1"],
          "get",
        ),
      );
      expect(completed).not.toHaveBeenCalled();
    } finally {
      finishPolicy(policyRow(true, true));
      await sending;
    }
    expect(completed).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it.each([
    "get_scene",
    "run_app_command",
    "apply_layout_preset",
    "propose_setting_change",
  ])("%s では settle のための解決・更新・照会をしない", async (tool) => {
    const f = fixture(tool, {});
    expect(await f.send()).toBeUndefined();
    expect(f.calls).toEqual(["recordResponse"]);
    expect(f.recorder.resolveRun).not.toHaveBeenCalled();
    expect(f.evidence).not.toHaveBeenCalled();
  });

  it("応答を記録した回が見つからなければ権限を発行しない", async () => {
    const f = fixture();
    f.recorder.resolveRun.mockReturnValueOnce({ kind: "unrecorded" });
    expect(await f.send()).toBeUndefined();
    expect(f.calls).toEqual(["recordResponse"]);
    expect(f.evidence).not.toHaveBeenCalled();
  });

  it("発行の永続化に失敗した権限は dispatch できない", async () => {
    const f = fixture();
    f.recorder.updateToolCall.mockRejectedValueOnce(
      new Error("発行の書込み失敗"),
    );
    const grant = await f.send();
    expect(grant).toBeUndefined();
    expect(await f.run(grant)).toMatchObject({ ok: false });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.recorder.updateToolCall).toHaveBeenCalledOnce();
  });

  it("消費の永続化に失敗した権限は再試行でも dispatch できない", async () => {
    const f = fixture();
    const grant = await f.send();
    f.recorder.updateToolCall.mockRejectedValueOnce(
      new Error("消費の書込み失敗"),
    );
    expect(await f.run(grant)).toMatchObject({ ok: false });
    expect(await f.run(grant)).toMatchObject({ ok: false });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.recorder.updateToolCall.mock.calls.slice(1)).toEqual([
      [
        "run-ledger",
        key,
        {
          capabilityState: "consumed",
          expectedProvenanceId: grant?.mainOwnedProvenanceId,
        },
      ],
    ]);
  });

  it.each(["消費の書込み中", "最後の受付検査中"])(
    "%sに Native の workspace が切り替わると同じ作品 ID でも dispatch しない",
    async (phase) => {
      const f = fixture();
      const grant = await f.send();
      const switchWorkspace = () => {
        f.workspaceBinding.mockReturnValue(
          JSON.stringify({ authorityId: "workspace", generation: 2 }),
        );
      };
      if (phase === "消費の書込み中") {
        f.recorder.updateToolCall.mockImplementationOnce(async () => {
          await Promise.resolve();
          switchWorkspace();
        });
      } else {
        f.assertInvoke.mockImplementationOnce(() => {});
        f.assertInvoke.mockImplementationOnce(switchWorkspace);
      }
      expect(await f.run(grant)).toMatchObject({
        ok: false,
        error: "AGENT_LEDGER_RUN_UNAVAILABLE",
      });
      expect(f.native).not.toHaveBeenCalled();
      expect(f.recorder.updateToolCall).toHaveBeenCalledTimes(2);
    },
  );

  it("最後の workspace 照合と Native 呼出しの間に制御を返さない", async () => {
    const f = fixture();
    const grant = await f.send();
    const oldBinding = f.workspaceBinding();
    const newBinding = JSON.stringify({
      authorityId: "workspace",
      generation: 2,
    });
    f.assertInvoke.mockImplementationOnce(() => {});
    f.assertInvoke.mockImplementationOnce(() => {
      f.workspaceBinding.mockImplementationOnce(() => {
        queueMicrotask(() => f.workspaceBinding.mockReturnValue(newBinding));
        return oldBinding;
      });
    });
    const atDispatch = vi.fn();
    f.native.mockImplementationOnce(async (payload) => {
      atDispatch(f.workspaceBinding());
      return JSON.stringify({ changeEventUid: payload.eventUid });
    });
    expect(await f.run(grant)).toMatchObject({ ok: true });
    expect(atDispatch).toHaveBeenCalledExactlyOnceWith(oldBinding);
    expect(f.calls).toEqual(["recordResponse", "issued", "consumed"]);
  });

  it("承認 grant の provenance を消費と結果の更新に渡す", async () => {
    const f = fixture();
    const grant = prepareApprovalCapability(
      defaultTool,
      defaultInput,
      null,
      f.sender.id,
    );
    expect(await f.run(grant)).toMatchObject({ ok: true });
    const approvedKey = { ...key, executionId: grant.executionId };
    expect(f.recorder.updateToolCall.mock.calls).toEqual([
      [
        "run-ledger",
        approvedKey,
        {
          capabilityState: "consumed",
          expectedProvenanceId: grant.mainOwnedProvenanceId,
        },
      ],
      [
        "run-ledger",
        approvedKey,
        {
          executionState: "committed",
          expectedProvenanceId: grant.mainOwnedProvenanceId,
        },
      ],
    ]);
  });

  it.each([
    { input: { title: "出来事" }, precision: "unknown" },
    { input: { title: "出来事", startTime: 4 }, precision: "exact" },
  ])(
    "create_event の確度省略時は既定の $precision で dispatch する",
    async ({ input, precision }) => {
      const f = fixture("create_event", input, "agentEventCreate");
      const wire = { ...input, precision };
      expect(await f.run(await f.send(), wire)).toMatchObject({ ok: true });
      expect(f.native.mock.calls[0][0]).toMatchObject(wire);
    },
  );

  it("日付も確度もない create_event に exact を足しても dispatch しない", async () => {
    const input = { title: "出来事" };
    const f = fixture("create_event", input, "agentEventCreate");
    const grant = await f.send();
    expect(grant?.capability).toEqual(expect.any(String));
    expect(await f.run(grant, { ...input, precision: "exact" })).toMatchObject({
      ok: false,
    });
    expect(f.native).not.toHaveBeenCalled();
  });

  it("update_event は視点人物と場所の空文字を Native に渡し、欠落は拒む", async () => {
    const refs = { primaryCodexId: "", locationCodexId: "" };
    const modelInput = { eventId: "e", ...refs };
    const f = fixture("update_event", modelInput, "agentEventUpdate");
    const wire = { eventId: "e", baseVersion: 1 };
    expect(await f.run(await f.send(), { ...wire, ...refs })).toMatchObject({
      ok: true,
    });
    expect(f.native.mock.calls[0][0]).toMatchObject(refs);

    const grant = await f.send();
    expect(grant?.capability).toEqual(expect.any(String));
    expect((await f.run(grant, wire)).ok).toBe(false);
    expect(f.native).toHaveBeenCalledOnce();
  });

  it.each([
    ["値を変えた", { precision: "approx" }, { precision: "exact" }],
    ["落とした", { precision: "approx" }, {}],
    ["足した", {}, { precision: "exact" }],
  ])(
    "update_event の precision を%s書込みは dispatch しない",
    async (_how, requested, sent) => {
      const f = fixture(
        "update_event",
        { eventId: "e", title: "出来事", ...requested },
        "agentEventUpdate",
      );
      const grant = await f.send();
      expect(grant?.capability).toEqual(expect.any(String));
      const wire = { eventId: "e", title: "出来事", baseVersion: 1, ...sent };
      expect(await f.run(grant, wire)).toMatchObject({ ok: false });
      expect(f.calls).toEqual(["recordResponse", "issued"]);
    },
  );

  it("同じ権限を同時に送っても消費と dispatch は一度だけ", async () => {
    const f = fixture();
    const grant = await f.send();
    const results = await Promise.all([f.run(grant), f.run(grant)]);
    expect(results.map(({ ok }) => ok)).toEqual([true, false]);
    expect(f.calls).toEqual([
      "recordResponse",
      "issued",
      "consumed",
      "dispatch",
      "committed",
    ]);
  });

  it("別の sender から届いた権限では台帳を更新しない", async () => {
    const f = fixture();
    expect(
      await f.run(await f.send(), defaultInput, { ...f.sender, id: 716 }),
    ).toMatchObject({ ok: false });
    expect(f.calls).toEqual(["recordResponse", "issued"]);
  });

  it("main が dispatch 前に拒否した場合だけ失敗を確定できる", async () => {
    const f = fixture();
    const grant = await f.send();
    f.assertInvoke.mockImplementationOnce(() => {
      throw new Error("受付を拒否");
    });
    expect(await f.run(grant)).toMatchObject({ ok: false });
    expect(f.calls).toEqual(["recordResponse", "issued", "failed"]);
    expect(f.recorder.updateToolCall).toHaveBeenLastCalledWith(
      "run-ledger",
      key,
      {
        executionState: "failed",
        expectedProvenanceId: grant?.mainOwnedProvenanceId,
      },
    );
  });

  it("Native の例外や応答の破損では pending のままにする", async () => {
    for (const method of ["throw", "bad-json"]) {
      const f = fixture();
      const grant = await f.send();
      if (method === "throw")
        f.native.mockRejectedValueOnce(new Error("応答を受け取れない"));
      else f.native.mockResolvedValueOnce("{");
      expect(await f.run(grant)).toMatchObject({ ok: false });
      expect(f.calls).toEqual(["recordResponse", "issued", "consumed"]);
      expect(f.evidence).not.toHaveBeenCalled();
    }
  });

  it("前の権限の成功応答を返す replay では pending のままにする", async () => {
    const f = fixture();
    const grant = await f.send();
    const oldEventUid = `${grant?.requestId}:event`;
    f.native.mockResolvedValueOnce(
      JSON.stringify({
        entityId: "entity",
        version: 1,
        changeEventUid: oldEventUid,
        undoJournalId: "journal",
      }),
    );
    expect(await f.run(grant)).toMatchObject({ ok: true });
    expect(f.native).toHaveBeenCalledWith(
      expect.not.objectContaining({ eventUid: oldEventUid }),
    );
    expect(f.calls).toEqual(["recordResponse", "issued", "consumed"]);
  });

  it("公開を拒否する前に成功を確定する", async () => {
    const f = fixture();
    const grant = await f.send();
    f.assertPlaintextPublication.mockImplementationOnce(() => {
      f.calls.push("publication");
      throw new Error("公開を拒否");
    });
    expect(await f.run(grant)).toMatchObject({ ok: false });
    expect(f.calls).toEqual([
      "recordResponse",
      "issued",
      "consumed",
      "dispatch",
      "committed",
      "publication",
    ]);
  });

  it("成功の永続化に失敗しても Native の成功応答を返す", async () => {
    const f = fixture();
    const grant = await f.send();
    f.recorder.updateToolCall
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error("確定の書込み失敗"));
    expect(await f.run(grant)).toMatchObject({ ok: true });
    expect(f.native).toHaveBeenCalledOnce();
    expect(f.recorder.updateToolCall.mock.calls.slice(1)).toEqual([
      [
        "run-ledger",
        key,
        {
          capabilityState: "consumed",
          expectedProvenanceId: grant?.mainOwnedProvenanceId,
        },
      ],
      [
        "run-ledger",
        key,
        {
          executionState: "committed",
          expectedProvenanceId: grant?.mainOwnedProvenanceId,
        },
      ],
    ]);
    expect(f.evidence).not.toHaveBeenCalled();
  });

  it.each(["発行", "消費", "dispatch"])(
    "%s の遅着を切替先に引き継がない",
    async (phase) => {
      const f = fixture();
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = vi.fn();
      const pause = async () => {
        entered();
        await waiting;
      };
      if (phase === "発行")
        f.recorder.updateToolCall.mockImplementationOnce(pause);
      const sending = f.send();
      if (phase === "発行") {
        await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
        f.isCurrent.mockReturnValue(false);
        release();
        expect(await sending).toBeUndefined();
      } else {
        const grant = await sending;
        if (phase === "消費")
          f.recorder.updateToolCall.mockImplementationOnce(pause);
        else
          f.native.mockImplementationOnce(async (payload) => {
            await pause();
            return JSON.stringify({ changeEventUid: payload.eventUid });
          });
        const running = f.run(grant);
        await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
        f.isCurrent.mockReturnValue(false);
        release();
        expect(await running).toMatchObject({ ok: phase === "dispatch" });
      }
      expect(f.native).toHaveBeenCalledTimes(phase === "dispatch" ? 1 : 0);
      expect(f.recorder.updateToolCall).toHaveBeenCalledTimes(
        phase === "発行" ? 1 : 2,
      );
      expect(f.evidence).not.toHaveBeenCalled();
    },
  );
});

it("Main の再読込書込みは外部変更を残して競合を返す", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gmx-mount-ipc-"));
  const profile = join(dir, "profile");
  const root = join(dir, "mount");
  const mount = createExternalMountManager(() => {}, {
    profileDataGuard: createProfileDataGuard(() => profile),
  });
  onTestFinished(async () => {
    await mount.disposeAll();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20 });
  });
  mkdirSync(profile);
  mkdirSync(root);
  const target = { rootId: "r", relPath: "scene.md" };
  const file = join(root, target.relPath);
  writeFileSync(file, "initial");
  registerIpcRouter(null, mount.handlers);
  const invoke = invokeHandler();
  const event = { sender: { id: 7, isDestroyed: () => false } };
  await expect(
    invoke(event, "external_mount_register", {
      rootId: target.rootId,
      path: root,
      label: "R",
    }),
  ).resolves.toMatchObject({ ok: true });
  const read = await invoke(event, "external_mount_read_file", target);
  if (!read.ok) throw new Error(read.error);
  writeFileSync(file, "external\r\n");
  await expect(
    invoke(event, "external_mount_write_file", {
      ...target,
      content: read.value,
      expectedContent: read.value,
    }),
  ).resolves.toEqual({
    ok: false,
    error: "EXTERNAL_MOUNT_WRITE_CONFLICT",
    kind: "conflict",
  });
  expect(readFileSync(file, "utf8")).toBe("external\r\n");
});

describe("Gate A2 IPC router", () => {
  const args = { projectId: "project", interactionId: "interaction" };
  const event = { sender: { id: 27, isDestroyed: () => false } };

  it("returns a closed result without wiring", async () => {
    registerIpcRouter(null);
    await expect(
      invokeHandler()(event, AGENT_APPROVAL_GET_COMMAND, args),
    ).resolves.toEqual({
      ok: true,
      value: { kind: "unavailable" },
    });
  });

  it("round-trips a get through the injected wiring", async () => {
    const value = {
      kind: "closed",
      interactionId: args.interactionId,
      state: "rejected",
    } as const;
    const get = vi.fn<AgentApprovalIpcWiring["get"]>().mockResolvedValue(value);
    registerIpcRouter(
      null,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        begin: async () => ({ kind: "refused", reason: "unavailable" }),
        answer: () => "unknown",
        get,
      },
    );
    await expect(
      invokeHandler()(event, AGENT_APPROVAL_GET_COMMAND, args),
    ).resolves.toEqual({ ok: true, value });
    expect(get).toHaveBeenCalledExactlyOnceWith({
      ...args,
      senderId: event.sender.id,
    });
  });
});

describe("agent_run_notify IPC", () => {
  const recorder = {
    recordResponse: vi.fn(),
    recordSubagentExecution: vi.fn(),
    resolveRun: vi.fn(),
    updateToolCall: vi.fn(),
  };

  it.each([
    { enabled: false },
    { enabled: true, recorder },
  ] satisfies LegacyRunRecording[])(
    "returns not_recording without a lifecycle port ($enabled)",
    async (recording) => {
      const getAiSettings = vi.fn();
      const issueCallerIdentity = vi.fn();
      const gate = await createProfileEgressGate(null);
      const issue = vi
        .spyOn(gate, "issueCallerIdentity")
        .mockImplementation(issueCallerIdentity);
      registerIpcRouter(
        { getAiSettings } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        undefined,
        gate,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        recording,
      );
      const event = {
        get sender(): never {
          throw new Error("closed recording must leave the sender untouched");
        },
      };
      await expect(
        invokeHandler()(event, AGENT_RUN_NOTIFY_COMMAND, null),
      ).resolves.toEqual({
        ok: true,
        value: { status: "not_recording" },
      });
      expect(issue).not.toHaveBeenCalled();
      expect(getAiSettings).not.toHaveBeenCalled();
      expect(recorder.recordResponse).not.toHaveBeenCalled();
    },
  );
});

describe("AgentRun 再開・破棄の IPC", () => {
  const scope = {
    projectId: "project",
    chatSessionId: "chat",
    expectedWorkspacePath: "/workspace",
  };
  const target = { ...scope, runId: "run", expectedVersion: 0 };
  const operation = { ...target, operationId: "operation" };
  const checkpoint = {
    operationId: operation.operationId,
    projectId: operation.projectId,
    expectedWorkspacePath: operation.expectedWorkspacePath,
    cut: {
      kind: "tool_result",
      toolUseId: "tool",
      content: "本文",
      isError: false,
      summary: "要約",
      tokensUsed: 1,
    },
  };

  it.each([
    ["agent_run_interrupted_status", scope],
    ["agent_run_interrupted_content", target],
    ["agent_run_close_after_preserve", operation],
    ["agent_run_resume", { ...operation, requestId: "request" }],
    ["agent_run_checkpoint", checkpoint],
  ] as const)(
    "%s は旗が閉じていれば依存もログも使わない",
    async (command, request) => {
      const getAiSettings = vi.fn();
      const dbExecute = vi.fn();
      const agentRunStart = vi.fn();
      const workspaceMatches = vi.fn();
      const resolveStartBinding = vi.fn();
      const start = vi.fn();
      const recorder = {
        recordResponse: vi.fn(),
        recordSubagentExecution: vi.fn(),
      };
      const gate = await createProfileEgressGate(null);
      const issue = vi.spyOn(gate, "issueCallerIdentity");
      const assertInvoke = vi.spyOn(gate, "assertInvoke");
      const shell = vi.fn(() => ({}));
      registerIpcRouter(
        {
          getAiSettings,
          dbExecute,
          agentRunStart,
        } as unknown as NapiBackendLike,
        shell,
        undefined,
        undefined,
        undefined,
        gate,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          ...{
            recorder,
            lifecycle: {
              workspaceMatches,
              resolveStartBinding,
              recorder: { start },
            } as unknown as AgentRunLifecycle,
          },
          enabled: false,
        },
      );

      const sender = vi.fn(() => {
        throw new Error("sender に触れた");
      });
      const event = Object.defineProperty({ sender: undefined }, "sender", {
        get: sender,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      const unreadable = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("応答やログに出してはいけない本文");
          },
        },
      );
      for (const invalid of [
        null,
        { ...request, userMessage: "応答やログに出してはいけない本文" },
        unreadable,
      ]) {
        await expect(invokeHandler()(event, command, invalid)).resolves.toEqual(
          {
            ok: true,
            value: {
              status:
                command === "agent_run_close_after_preserve" ||
                command === AGENT_RUN_CHECKPOINT_COMMAND
                  ? "not_recording"
                  : "invalid",
            },
          },
        );
      }
      await expect(invokeHandler()(event, command, request)).resolves.toEqual({
        ok: true,
        value: { status: "not_recording" },
      });
      for (const spy of [
        sender,
        issue,
        assertInvoke,
        shell,
        mocks.buildShellCommandHandlers,
        mocks.getWindow,
        workspaceMatches,
        resolveStartBinding,
        start,
        getAiSettings,
        dbExecute,
        agentRunStart,
        recorder.recordResponse,
        recorder.recordSubagentExecution,
        warn,
        error,
        log,
        debug,
      ]) {
        expect(spy).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["送信元が違う", "refused", ["window", "identity", "issued"]],
    ["認可で拒否", "refused", ["window", "identity", "issued", "gate"]],
    [
      "入力が不正",
      "invalid",
      ["window", "identity", "issued", "gate", "parse"],
    ],
    [
      "入力検査が失敗",
      "invalid",
      ["window", "identity", "issued", "gate", "parse"],
    ],
    [
      "workspace が違う",
      "unrecorded",
      ["window", "identity", "issued", "gate", "parse", "workspace"],
    ],
    [
      "Run がない",
      "unrecorded",
      [
        "window",
        "identity",
        "issued",
        "gate",
        "parse",
        "workspace",
        "recorder",
      ],
    ],
    [
      "書込みを受け付ける",
      "recorded",
      [
        "window",
        "identity",
        "issued",
        "gate",
        "parse",
        "workspace",
        "recorder",
      ],
    ],
    [
      "記録器が拒絶",
      "unrecorded",
      [
        "window",
        "identity",
        "issued",
        "gate",
        "parse",
        "workspace",
        "recorder",
      ],
    ],
  ] as const)(
    "agent_run_checkpoint は %s とき %s を返す",
    async (scenario, status, order) => {
      const calls: string[] = [];
      const sender = { id: 7, isDestroyed: () => false };
      const identity = { senderId: sender.id };
      mocks.getWindow.mockImplementation(() => {
        calls.push("window");
        return { webContents: sender, isDestroyed: () => false };
      });
      const gate = await createProfileEgressGate(null);
      vi.spyOn(gate, "issueCallerIdentity").mockImplementation(() => {
        calls.push("identity");
        return identity as ReturnType<typeof gate.issueCallerIdentity>;
      });
      vi.spyOn(gate, "isIssuedCallerIdentity").mockImplementation(() => {
        calls.push("issued");
        return scenario !== "送信元が違う";
      });
      const assertInvoke = vi
        .spyOn(gate, "assertInvoke")
        .mockImplementation(() => {
          calls.push("gate");
          if (scenario === "認可で拒否") throw new Error("秘密の認可情報");
        });
      const request = new Proxy(
        scenario === "入力が不正"
          ? { ...checkpoint, extra: "秘密の本文" }
          : checkpoint,
        {
          ownKeys(target) {
            calls.push("parse");
            if (scenario === "入力検査が失敗") throw new Error("秘密の本文");
            return Reflect.ownKeys(target);
          },
        },
      );
      const workspaceMatches = vi.fn(() => {
        calls.push("workspace");
        return scenario !== "workspace が違う";
      });
      const recordCheckpointCut = vi.fn(async () => {
        calls.push("recorder");
        if (scenario === "記録器が拒絶")
          throw new Error("秘密の本文・パス・ID");
        return scenario === "Run がない" ? "unrecorded" : "recorded";
      });
      const logging = (["warn", "error", "log", "debug"] as const).map(
        (level) => vi.spyOn(console, level).mockImplementation(() => {}),
      );
      const recording: LegacyRunRecording = {
        enabled: true,
        recorder: {} as Extract<
          LegacyRunRecording,
          { enabled: true }
        >["recorder"],
        lifecycle: {
          workspaceMatches,
          recorder: { recordCheckpointCut },
        } as unknown as AgentRunLifecycle,
      };
      try {
        await expect(
          dispatchAgentRunInvoke(
            AGENT_RUN_CHECKPOINT_COMMAND,
            request,
            { sender } as Parameters<typeof dispatchAgentRunInvoke>[2],
            recording,
            gate,
          ),
        ).resolves.toEqual({ ok: true, value: { status } });
        expect(calls).toEqual(order);
        if (calls.includes("gate")) {
          expect(assertInvoke).toHaveBeenCalledExactlyOnceWith(
            AGENT_RUN_CHECKPOINT_COMMAND,
            { callerIdentity: identity },
          );
        }
        if (calls.includes("workspace")) {
          expect(workspaceMatches).toHaveBeenCalledExactlyOnceWith(
            scope.expectedWorkspacePath,
          );
        }
        if (calls.includes("recorder")) {
          expect(recordCheckpointCut).toHaveBeenCalledExactlyOnceWith(
            {
              senderId: sender.id,
              operationId: operation.operationId,
              projectId: operation.projectId,
            },
            checkpoint.cut,
          );
        }
        for (const spy of logging) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of logging) spy.mockRestore();
      }
    },
  );
});

describe("プロット線の取り消し・やり直しの系譜", () => {
  it.each([
    "create",
    "update",
    "delete",
    "attach",
    "detach",
    "delete_snapshot",
    "restore_snapshot",
  ])(
    "plot_thread_plan_%s は作者の操作に限り、AI の道具には公開しない",
    (op) => {
      const cmd = `plot_thread_plan_${op}`;
      expect(
        Object.values(AGENT_TOOL_COMMANDS).map((tool) => tool.command),
      ).not.toContain(cmd);
      const bind = (origin: string) =>
        bindRendererAuthorityForIpc(
          cmd,
          {
            payload: { requestId: "r", origin, authorityRoute: "human-direct" },
          },
          7,
        ).payload;
      expect(bind("human")).toMatchObject({
        authorityRoute: "human-direct",
        caller: "human-ui",
      });
      expect(bind("ai-apply")).not.toMatchObject({
        authorityRoute: "human-direct",
      });
    },
  );

  it.each([
    ["plot_thread_update", "patch", "undo"],
    ["plot_thread_link_update", "patch", "redo"],
    ["plot_thread_branch_update", "patch", "undo"],
    ["plot_thread_delete_snapshot", "payload", "redo"],
  ] as const)(
    "%s は画面の値を使わず main が id を作る",
    (command, key, origin) => {
      const bound = bindRendererAuthorityForIpc(
        command,
        { id: "row-1", [key]: { origin, undoJournalId: "renderer-value" } },
        7,
      )[key] as Record<string, unknown>;

      expect(bound.origin).toBe(origin);
      expect(bound.undoJournalId).toEqual(expect.any(String));
      expect(bound.undoJournalId).not.toBe("renderer-value");
      expect(bound).not.toHaveProperty("authorityRoute");
    },
  );

  it("取り消しでない書込みは送られたまま渡す", () => {
    const args = { payload: { origin: "human" } };
    expect(bindRendererAuthorityForIpc("plot_thread_create", args, 7)).toBe(
      args,
    );
  });
});

describe("AI tree dialog history", () => {
  it("初回の journal を同じ sender の undo と redo で使える", async () => {
    const receipt = {
      undoJournalId: "dialog-journal",
      maintenanceTransactionId: "tx",
    };
    const aiTreePlanApply = vi.fn(async () => JSON.stringify(receipt));
    const aiTreePlanUndo = vi.fn(async () => JSON.stringify(receipt));
    registerIpcRouter({
      dbExecute: async () => policyRow(true, false),
      aiTreePlanApply,
      aiTreePlanUndo,
    } as unknown as NapiBackendLike);
    const route = (cmd: string, payload: Record<string, unknown>) =>
      invokeHandler()({ sender: { id: 740 } }, cmd, { payload });
    const common = {
      projectId: "p1",
      sessionId: "session",
      updatedAt: "2026-12-04T00:00:00.000Z",
    };
    const plan = {
      ...common,
      kind: "reorganize",
      surface: "in-app-agent",
      traceId: null,
      model: null,
      creates: [],
      updates: [{ id: "s", title: "new", placement: null, baseVersion: 1 }],
    };
    const lineage = {
      originalTransactionId: "tx",
      undoJournalId: "dialog-journal",
    };
    const undo = {
      ...common,
      ...lineage,
      requestId: "undo",
      expectedVersions: [{ id: "s", version: 2 }],
    };
    expect((await route("ai_tree_plan_undo", undo)).ok).toBe(false);
    expect(
      await route("ai_tree_dialog_apply", {
        ...plan,
        requestId: "apply",
        redo: false,
        ops: [{ op: "rename", nodeId: "s", title: "new" }],
      }),
    ).toEqual({ ok: true, value: receipt });
    expect((await route("ai_tree_plan_undo", undo)).ok).toBe(true);
    expect(
      (
        await route("ai_tree_plan_apply", {
          ...plan,
          ...lineage,
          requestId: "redo",
          redo: true,
          updates: [{ ...plan.updates[0], baseVersion: 3 }],
        })
      ).ok,
    ).toBe(true);
    expect(aiTreePlanUndo).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        authorityRoute: "history-replay",
        origin: "undo",
      }),
    );
    expect(aiTreePlanApply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        authorityRoute: "history-replay",
        origin: "redo",
      }),
    );
  });
});

describe("応答に添える道具の許可", () => {
  const senderId = 723;
  const projectId = "p1";
  const executionId = "execution-1";
  const toolName = "create_foreshadow";
  const input = { title: "Opening clue" };
  const block = (id: string) => ({
    type: "tool_use",
    id,
    name: toolName,
    input,
  });
  const invalid = { ...block("__proto__"), input: null };
  const backend = { dbExecute: async () => policyRow(true, true) };
  const issue = (response: unknown) =>
    issueAgentAuthorityCapabilitiesForSender(
      senderId,
      {
        chatMessageId: "assistant-1",
        auditContext: { projectId, executionId, pathId: "chat_agent_main" },
      },
      response,
      backend as unknown as NapiBackendLike,
    ) as Promise<Pick<AgentWireResponse, "agentAuthorityCapabilities">>;

  function consume(toolCallId: string, grant: AgentAuthorityCapabilityGrant) {
    const requestId = agentAuthorityRequestId({
      toolName,
      projectId,
      executionId,
      toolCallId,
    });
    return consumeAgentAuthorityCapability(
      "agent_foreshadow_create",
      agentCapabilityPayload(
        { ...grant, requestId },
        { ...input, toolCallId, foreshadowId: grant.expectedEntityId },
      ),
      senderId,
    );
  }

  it("引数を読めなかった呼び出しには許可を出さない", async () => {
    const result = await issue({
      blocks: [
        { ...block("bad"), input: {}, inputUnreadable: true },
        block("good"),
      ],
    });
    expect(Object.keys(result.agentAuthorityCapabilities!)).toEqual(["good"]);
  });

  it("引数を読めなかった事を、台帳の記録に伝える", async () => {
    const recordResponse = vi.fn(async (_input: unknown) => "recorded");
    await recordLegacyAgentResponse(
      { recordResponse } as never,
      senderId,
      {
        chatMessageId: "assistant-1",
        auditContext: {
          projectId,
          executionId,
          operationId: "turn",
          pathId: "chat_agent_main",
        },
      },
      {
        blocks: [
          { ...block("bad"), input: {}, inputUnreadable: true },
          block("good"),
        ],
      },
      "model",
    );
    expect(recordResponse.mock.calls[0]![0]).toMatchObject({
      toolUses: [
        { id: "bad", name: toolName, input: {}, inputUnreadable: true },
        { id: "good", name: toolName, input },
      ],
    });
  });

  const names = [
    "__proto__",
    "toString",
    "constructor",
    "hasOwnProperty",
    "valueOf",
  ];
  it.each(names.flatMap((id) => [{ ids: [id] }, { ids: [id, "call-2"] }]))(
    "呼出し ID $ids をそのまま鍵にし、各許可を 1 回だけ使える",
    async ({ ids }) => {
      const result = await issue({ blocks: ids.map(block) });
      const clone = structuredClone(result);
      for (const response of [result, clone]) {
        const grants = response.agentAuthorityCapabilities!;
        expect(grants).toBeDefined();
        expect(Object.keys(grants)).toEqual(ids);
        expect(Object.getPrototypeOf(grants)).toBe(Object.prototype);
        for (const id of ids) expect(Object.hasOwn(grants, id)).toBe(true);
      }
      const grants = clone.agentAuthorityCapabilities!;
      if (ids.length === 2) {
        const first = grants[ids[0]!]!;
        const second = grants["call-2"]!;
        expect(first.capability).not.toBe(second.capability);
        expect(first.mainOwnedProvenanceId).not.toBe(
          second.mainOwnedProvenanceId,
        );
      }
      for (const [toolCallId, grant] of Object.entries(grants)) {
        expect(consume(toolCallId, grant)).toMatchObject({ toolCallId });
        expect(consume(toolCallId, grant)).toBeNull();
      }
    },
  );

  it("入力がオブジェクトの呼出しだけに許可を添える", async () => {
    const result = await issue({ blocks: [invalid, block("call-2")] });
    const grants = result.agentAuthorityCapabilities!;
    expect(Object.keys(grants)).toEqual(["call-2"]);
    expect(Object.hasOwn(grants, "__proto__")).toBe(false);
    expect(consume("call-2", grants["call-2"]!)).not.toBeNull();
  });

  it("許可を発行しないときは欄を付けずに応答そのものを返す", async () => {
    const response = { blocks: [invalid] };
    const result = await issue(response);
    expect(result).toBe(response);
    expect(Object.hasOwn(result, "agentAuthorityCapabilities")).toBe(false);
  });
});

describe("承認の許可期限", () => {
  const call = {
    senderId: 724,
    projectId: "p1",
    toolName: "create_foreshadow",
    toolCallId: "call-1",
    executionId: "execution-1",
    chatMessageId: "message-1",
    model: "gpt-test",
    modelInput: { title: "Clue" },
  };
  const canonicalInputDigest = agentToolInputDigest(
    call.toolName,
    call.modelInput,
  )!;
  function prepare() {
    const prepared = prepareAgentAuthorityCapability({
      ...call,
      canonicalInputDigest,
      ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
      origin: "approval-exchange",
      approvedTarget: { baseVersions: null, expected: null },
    });
    if (!prepared) throw new Error("Expected a prepared capability");
    return prepared;
  }
  function consume(grant: AgentAuthorityCapabilityGrant) {
    return consumeAgentAuthorityCapability(
      "agent_foreshadow_create",
      agentCapabilityPayload(
        { ...grant, requestId: agentAuthorityRequestId(call) },
        { ...call.modelInput, foreshadowId: grant.expectedEntityId },
      ),
      call.senderId,
    );
  }

  it.each([999, 1_000])("残り 1 秒の許可を %i ms 後に使う", (elapsed) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const prepared = prepare();
    prepared.activate(undefined, 1_000);
    vi.setSystemTime(Date.now() + elapsed);
    expect(consume(prepared.grant) !== null).toBe(elapsed < 1_000);
  });

  it.each([0, -1, 0.5, NaN, Infinity, 60_001])(
    "無効な残り時間 %s では許可を登録しない",
    (ttlMs) => {
      const prepared = prepare();
      expect(() => prepared.activate(undefined, ttlMs)).toThrow(
        "Invalid capability TTL",
      );
      expect(consume(prepared.grant)).toBeNull();
    },
  );

  it.each([59_999, 60_000])(
    "記録に 40 秒かけて受理後 %i ms に書込みの許可を使う",
    async (elapsed) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const port = new FakeAgentRunApprovalPort();
      const runId = "run-expiry";
      port.createRunningRun(runId);
      await port.appendToolCalls(runId, [
        {
          ...call,
          name: call.toolName,
          canonicalArgs: call.modelInput,
          argsDigest: canonicalInputDigest,
          mainOwnedProvenanceId: "",
          capabilityState: "not_issued",
          executionState: "pending",
        },
      ]);
      const interactionId = "approval-expiry";
      const onPending = vi.fn();
      const exchange = createMainAgentApprovalExchange(
        {
          projectId: call.projectId,
          sender: { id: call.senderId, isDestroyed: () => false },
          backend: { dbExecute: async () => policyRow(true, true) },
          identity: {
            senderId: call.senderId,
            profileId: "profile",
            callerId: "caller",
            callerEpoch: 1,
            workspaceId: "workspace",
            sessionId: "session",
          },
          profile: {
            isIssuedCallerIdentity: () => true,
            restricted: false,
            activating: false,
            unavailable: false,
          },
        },
        {
          port,
          acquireWait: () => () => undefined,
          onPending,
          setTimer: () => () => {},
          newId: () => interactionId,
        },
      );
      const approve = await exchange.observeResponse(call);
      if (!approve) throw new Error("Expected an observed target");
      const controller = new AbortController();
      const pending = approve(
        { runId, transact: (op) => op(port.readRun(runId).version) },
        controller.signal,
      );
      try {
        await vi.waitFor(() => expect(onPending).toHaveBeenCalledOnce());
        const update = port.updateToolCall.bind(port);
        vi.spyOn(port, "updateToolCall").mockImplementation(
          (id, key, patch) => {
            if (patch.capabilityState === "issued")
              vi.setSystemTime(Date.now() + 40_000);
            return update(id, key, patch);
          },
        );
        const acceptedAt = Date.now();
        expect(
          exchange.resolve({ ...call, interactionId, decision: "approved" }),
        ).toBe("accepted");
        const result = await pending;
        if (result.kind !== "approved") throw new Error("Expected approval");
        expect(Date.now()).toBe(acceptedAt + 40_000);
        vi.setSystemTime(acceptedAt + elapsed);
        expect(consume(result.grant) !== null).toBe(elapsed < 60_000);
      } finally {
        controller.abort();
      }
    },
  );
});

describe("同じ応答の構成案の再読", () => {
  async function plans(
    op: "create" | "move" | "rename",
    executionId = "reply",
  ) {
    const sender = { id: 719, isDestroyed: () => false };
    const folder = { id: "F", version: 1, title: "Before", parent_id: null };
    const scene = { id: "S", version: 3, title: "Scene", parent_id: null };
    const common = {
      senderId: sender.id,
      projectId: "p1",
      chatMessageId: "message",
      model: "gpt-test",
      toolName: "apply_ai_tree_plan",
    };
    const rename = {
      ...common,
      toolCallId: "call-1",
      executionId: "reply",
      modelInput: {
        kind: "reorganize",
        ops: [{ op: "rename", nodeId: folder.id, title: "Approved" }],
      },
    };
    const next = {
      ...common,
      toolCallId: "call-2",
      executionId,
      modelInput: {
        kind: "reorganize",
        ops: [
          op === "create"
            ? {
                op,
                tempId: "tmp:new",
                nodeType: "scene",
                title: "New",
                parentRef: folder.id,
              }
            : op === "move"
              ? { op, nodeId: scene.id, newParentRef: folder.id }
              : { op, nodeId: folder.id, title: "Next" },
        ],
      },
    };
    const requestId = agentAuthorityRequestId(rename);
    const receipt = {
      changeEventUid: requestId,
      versions: [{ id: folder.id, version: 2 }],
    };
    const aiTreePlanApply = vi.fn(async () => {
      folder.title = "Approved";
      folder.version++;
      return JSON.stringify(receipt);
    });
    const backend = {
      dbExecute: async (sql: string, params: unknown) =>
        sql.includes("FROM tree_nodes") && Array.isArray(params)
          ? nativeDbReadResult(
              [folder, scene].filter(({ id }) => params.includes(id)),
            )
          : policyRow(true, true),
      aiTreePlanApply,
    };
    registerIpcRouter(backend as unknown as NapiBackendLike);
    const port = new FakeAgentRunApprovalPort();
    const runId = "run-tree";
    port.createRunningRun(runId);
    for (const call of [rename, next]) {
      await port.appendToolCalls(runId, [
        {
          ...call,
          name: call.toolName,
          canonicalArgs: call.modelInput,
          argsDigest: agentToolInputDigest(call.toolName, call.modelInput)!,
          mainOwnedProvenanceId: "",
          capabilityState: "not_issued",
          executionState: "pending",
        },
      ]);
    }
    let decision: "approved" | "rejected" = "approved";
    const onNextCard = vi.fn();
    let pending = 0;
    const exchange = createMainAgentApprovalExchange(
      {
        backend,
        projectId: common.projectId,
        sender,
        identity: {
          senderId: sender.id,
          profileId: "profile",
          callerId: "caller",
          callerEpoch: 1,
          workspaceId: "workspace",
          sessionId: "session",
        },
        profile: {
          isIssuedCallerIdentity: () => true,
          restricted: false,
          activating: false,
          unavailable: false,
        },
      },
      {
        port,
        acquireWait: () => () => {},
        buildCard: buildAgentApprovalCard,
        newId: () => `interaction-${++pending}`,
        setTimer: () => () => {},
        onPending(info) {
          if (info.toolCallId === next.toolCallId)
            onNextCard(exchange.getAwaiting(info)?.card);
          exchange.resolve({ ...info, decision });
        },
      },
    );
    const first = await exchange.observeResponse(rename);
    const later = await exchange.observeResponse(next);
    if (!first || !later) throw new Error("構成案の観測に失敗");
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    const run: Parameters<typeof first>[0] = {
      runId,
      transact: (op) => op(port.readRun(runId).version),
    };
    return {
      folder,
      scene,
      receipt,
      onNextCard,
      later: () => later(run, controller.signal),
      async rename(
        outcome: "committed" | "rejected" | "failed" | "unused" = "committed",
      ) {
        decision = outcome === "rejected" ? "rejected" : "approved";
        const result = await first(run, controller.signal);
        expect(result.kind).toBe(decision);
        decision = "approved";
        if (result.kind !== "approved" || outcome === "unused") return;
        if (outcome === "failed")
          aiTreePlanApply.mockRejectedValueOnce(new Error("failed"));
        const payload = agentCapabilityPayload(
          { ...result.grant, requestId },
          {
            ...rename.modelInput,
            sessionId: "session",
            surface: "in-app-agent",
            updatedAt: "2026-11-29T00:00:00Z",
            model: rename.model,
            traceId: null,
            creates: [],
            updates: [
              {
                id: folder.id,
                placement: null,
                title: "Approved",
                baseVersion: 1,
              },
            ],
            redo: false,
            undoJournalId: null,
            originalTransactionId: null,
          },
        );
        const response = await invokeHandler()(
          { sender },
          "ai_tree_plan_apply",
          { payload },
        );
        expect(aiTreePlanApply).toHaveBeenCalledOnce();
        expect(response.ok).toBe(outcome === "committed");
      },
    };
  }

  it.each(["create", "move", "rename"] as const)(
    "承認して実行した改名の後は同じ応答の %s を許す",
    async (op) => {
      const f = await plans(op);
      await f.rename();
      expect((await f.later()).kind).toBe("approved");
      expect(JSON.stringify(f.onNextCard.mock.calls[0])).toContain("Approved");
    },
  );

  const changed = { kind: "refused", reason: "target_changed" };
  it.each(["識別子", "版"])(
    "実行結果の%sが一致しない改名を反映しない",
    async (field) => {
      const f = await plans("create");
      if (field === "識別子") f.receipt.changeEventUid = "other";
      else f.receipt.versions[0].version++;
      await f.rename();
      expect(await f.later()).toEqual(changed);
    },
  );

  it("承認した改名を反映したカードの表示中に作者が改名したら無効にする", async () => {
    const f = await plans("move");
    await f.rename();
    f.onNextCard.mockImplementation(() => {
      f.folder.title = "Author";
    });
    expect((await f.later()).kind).toBe("superseded");
  });
  it("作者による作成先の改名を拒む", async () => {
    const f = await plans("create");
    f.folder.title = "Approved";
    expect(await f.later()).toEqual(changed);
  });

  it("同じ回でも別の応答で実行した改名を拒む", async () => {
    const f = await plans("move", "another-reply");
    await f.rename();
    expect(await f.later()).toEqual(changed);
  });

  it.each(["rejected", "failed", "unused"] as const)(
    "改名の呼び出しが %s なら同じ題への変化も拒む",
    async (outcome) => {
      const f = await plans("create");
      await f.rename(outcome);
      f.folder.title = "Approved";
      expect(await f.later()).toEqual(changed);
    },
  );

  it.each(["Author", "Before"])(
    "実行後に作者が %s に改名したら拒む",
    async (title) => {
      const f = await plans("create");
      await f.rename();
      f.folder.title = title;
      expect(await f.later()).toEqual(changed);
    },
  );

  it("移動先の改名を実行しても移動対象の変化を拒む", async () => {
    const f = await plans("move");
    await f.rename();
    f.scene.title = "Author";
    expect(await f.later()).toEqual(changed);
  });
});

describe("Agent approval capability exchange helpers", () => {
  it.each([
    ["structureWrite", null, false],
    ["bodyWrite", "Opening scene", false],
    ["bodyWrite", null, true],
    ["none", "Opening scene", true],
    ["unreadable", null, false],
    ["expires during read", null, false],
  ] as const)(
    "rechecks current policy at IPC consumption, restriction=%s synopsis=%j",
    async (restriction, synopsis, allowed) => {
      const dbExecute = vi.fn(async () => policyRow(true, true));
      const aiTreePlanApply = vi.fn(async () =>
        JSON.stringify({ createdIds: ["scene-1"] }),
      );
      registerIpcRouter({
        dbExecute,
        aiTreePlanApply,
      } as unknown as NapiBackendLike);
      const op = {
        op: "create",
        tempId: "tmp:scene",
        parentRef: null,
        nodeType: "scene",
        title: "Opening",
        ...(synopsis === null ? {} : { synopsis }),
      };
      const modelInput = { kind: "scaffold", ops: [op] };
      const grant = prepareApprovalCapability(
        "apply_ai_tree_plan",
        modelInput,
        null,
      );
      const payload = agentCapabilityPayload(grant, {
        ...modelInput,
        sessionId: "session",
        surface: "in-app-agent",
        updatedAt: "2026-11-29T00:00:00Z",
        model: "gpt-test",
        traceId: null,
        creates: [
          {
            tempId: op.tempId,
            id: "scene-1",
            nodeType: op.nodeType,
            title: op.title,
            sortOrder: "a0",
            synopsis,
            parentId: null,
          },
        ],
        updates: [],
        redo: false,
        undoJournalId: null,
        originalTransactionId: null,
      });
      const invoke = () =>
        invokeHandler()({ sender: { id: 719 } }, "ai_tree_plan_apply", {
          payload,
        });

      if (restriction === "unreadable") {
        dbExecute.mockRejectedValue(new Error("policy read unavailable"));
      } else if (restriction === "expires during read") {
        vi.useFakeTimers({ toFake: ["Date"] });
        dbExecute.mockImplementationOnce(async () => {
          await Promise.resolve();
          vi.setSystemTime(Date.now() + AGENT_APPROVAL_CAPABILITY_TTL_MS + 1);
          return policyRow(true, true);
        });
      } else {
        dbExecute.mockResolvedValue(
          policyRow(
            restriction !== "structureWrite",
            restriction !== "bodyWrite",
          ),
        );
      }
      expect((await invoke()).ok).toBe(allowed);
      expect(dbExecute).toHaveBeenCalledTimes(1);
      expect(aiTreePlanApply).toHaveBeenCalledTimes(allowed ? 1 : 0);

      dbExecute.mockResolvedValue(policyRow(true, true));
      expect((await invoke()).ok).toBe(false);
      expect(aiTreePlanApply).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );

  it.each(["sender", "window", "workspace"] as const)(
    "refuses a grant when the %s changes during its policy read",
    async (changed) => {
      const { BrowserWindow } = await import("electron");
      let senderDestroyed = false;
      let windowDestroyed = false;
      const sender = { id: 719, isDestroyed: () => senderDestroyed };
      const dbExecute = vi.fn(async () => policyRow(true, true));
      const agentForeshadowCreate = vi.fn(async () =>
        JSON.stringify({ entityId: "foreshadow", undoJournalId: "journal" }),
      );
      const backend = {
        dbExecute,
        agentForeshadowCreate,
        initializeProfileEgress: async () =>
          JSON.stringify({
            profileId: "profile",
            callerEpoch: 1,
            restricted: false,
            handlesInvalidated: false,
            inFlightStopped: true,
            sqlPolicy: nativeSqlPolicyV3(),
          }),
        registerProfileEgressCaller: vi.fn(),
        invalidateProfileEgressCallers: vi.fn(),
      } as unknown as NapiBackendLike;
      const gate = await createProfileEgressGate(backend);
      gate.observeBackendEvent?.("workspace:opened", { path: "/first" });
      const original = gate.issueCallerIdentity(sender.id);
      registerIpcRouter(backend, {}, undefined, undefined, undefined, gate);
      const input = { title: "Opening clue" };
      const grant = prepareApprovalCapability(
        "create_foreshadow",
        input,
        null,
        sender.id,
      );
      const payload = agentCapabilityPayload(grant, {
        ...input,
        sessionId: "session",
        foreshadowId: grant.expectedEntityId,
        originalTransactionId: null,
        undoJournalId: null,
      });
      const invoke = () =>
        invokeHandler()({ sender }, "agent_foreshadow_create", { payload });
      let returnPolicy!: (value: string) => void;
      const policy = new Promise<string>((resolve) => {
        returnPolicy = resolve;
      });
      dbExecute.mockReturnValueOnce(policy);
      const fromWebContents = vi.mocked(BrowserWindow.fromWebContents);
      const previous = fromWebContents.getMockImplementation() ?? (() => null);
      try {
        fromWebContents.mockReturnValue({
          isDestroyed: () => windowDestroyed,
        } as InstanceType<typeof BrowserWindow>);
        const first = invoke();
        await vi.waitFor(() => expect(dbExecute).toHaveBeenCalledOnce());
        if (changed === "workspace") {
          gate.observeBackendEvent?.("workspace:opened", { path: "/second" });
          expect(gate.isIssuedCallerIdentity(original)).toBe(false);
        } else if (changed === "sender") {
          senderDestroyed = true;
        } else {
          windowDestroyed = true;
        }
        returnPolicy(policyRow(true, true));
        expect((await first).ok).toBe(false);
        expect(agentForeshadowCreate).not.toHaveBeenCalled();

        senderDestroyed = false;
        windowDestroyed = false;
        expect((await invoke()).ok).toBe(false);
        expect(agentForeshadowCreate).not.toHaveBeenCalled();
      } finally {
        fromWebContents.mockImplementation(previous);
      }
    },
  );

  it("pins the 14 protected tools to both main commands and the manifest effects", () => {
    const protectedTools = [...AGENT_APPROVAL_PROTECTED_TOOLS].sort();
    expect(protectedTools).toHaveLength(14);
    expect(protectedTools).toEqual(
      Object.keys(AGENT_TOOL_COMMANDS)
        .filter((toolName) => toolName !== "propose_scene_body")
        .sort(),
    );
    expect([...AGENT_APPROVAL_VERSIONED_TOOLS].sort()).toEqual([
      "apply_ai_tree_plan",
      "delete_event",
      "set_event_participants",
      "update_codex_entry",
      "update_event",
      "update_foreshadow",
    ]);
    expect(protectedTools).toEqual(
      AGENT_TOOL_MANIFEST.filter(
        (tool) => tool.effect === "mutate" || tool.effect === "destructive",
      )
        .map((tool) => tool.name)
        .sort(),
    );
  });

  it("exports the tool policy lookup and secret-aware input digest", async () => {
    const backend = {
      dbExecute: vi.fn(async () =>
        nativeDbReadResult([
          {
            ai_policy:
              '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":false}}',
          },
        ]),
      ),
    } as unknown as NapiBackendLike;

    expect(await isAgentToolPolicyAllowed(backend, "p1", "update_event")).toBe(
      false,
    );
    expect(await isAgentToolPolicyAllowed(backend, "p1", "unknown_tool")).toBe(
      false,
    );
    expect(backend.dbExecute).toHaveBeenCalledTimes(1);
    expect(
      agentToolInputDigest("create_event", { title: "event", secret: true }),
    ).toBe(null);
    expect(agentToolInputDigest("create_event", { title: "event" })).toEqual(
      expect.any(String),
    );
  });

  it("scopes a reused toolCallId to its response and keeps the key on approval reissue", async () => {
    const projectId = "project-1";
    const toolName = "update_codex_entry";
    const toolCallId = "call_0";
    const sender = { id: 719, isDestroyed: () => false };
    const modelInput = { id: "entry-1", summary: "Updated" };
    const chatMessageId = "assistant-1";
    const backend = {
      dbExecute: vi.fn(async (sql: string) =>
        sql.includes("FROM codex_entries")
          ? nativeDbReadResult([
              {
                id: modelInput.id,
                version: 4,
                name: "Entry",
                summary: "Previous",
                content: "{}",
                aliases: "[]",
              },
            ])
          : policyRow(true, true),
      ),
    };
    const response = {
      blocks: [
        { type: "tool_use", id: toolCallId, name: toolName, input: modelInput },
      ],
    };
    const consume = (grant: AgentAuthorityCapabilityGrant, requestId: string) =>
      consumeAgentAuthorityCapability(
        "agent_codex_update",
        agentCapabilityPayload(
          { ...grant, requestId },
          {
            projectId,
            toolCallId,
            entryId: modelInput.id,
            summary: modelInput.summary,
            baseVersion: 4,
          },
        ),
        sender.id,
      );
    const firstExecutionId = "execution-1";
    const requestIds: string[] = [];
    for (const executionId of [firstExecutionId, "execution-2"]) {
      const result = (await issueAgentAuthorityCapabilitiesForSender(
        sender.id,
        {
          chatMessageId,
          auditContext: { projectId, executionId, pathId: "chat_agent_main" },
        },
        response,
        backend as unknown as NapiBackendLike,
      )) as AgentWireResponse;
      const grant = result.agentAuthorityCapabilities?.[toolCallId];
      expect(grant).toMatchObject({ executionId });
      if (!grant) throw new Error("Expected a response capability");
      const requestId = agentAuthorityRequestId({
        toolName,
        projectId,
        executionId,
        toolCallId,
      });
      requestIds.push(requestId);
      expect(consume(grant, requestId)).toMatchObject({
        executionId,
        requestId,
      });
    }
    const originalRequestId =
      "agent-tool:763406301eddfbfe121db81bb17b852e35295620f01e8d785c0e4a9c40c7fe40";
    expect(requestIds[0]).toBe(originalRequestId);
    expect(requestIds[1]).not.toBe(originalRequestId);

    const port = new FakeAgentRunApprovalPort();
    const runId = "run-reissue";
    port.createRunningRun(runId);
    const call = {
      senderId: sender.id,
      toolName,
      projectId,
      executionId: firstExecutionId,
      toolCallId,
      chatMessageId,
      model: "gpt-test",
      modelInput,
    };
    await port.appendToolCalls(runId, [
      {
        ...call,
        name: toolName,
        canonicalArgs: modelInput,
        argsDigest: agentToolInputDigest(toolName, modelInput)!,
        mainOwnedProvenanceId: "",
        capabilityState: "not_issued",
        executionState: "pending",
      },
    ]);
    const onPending = vi.fn();
    const exchange = createMainAgentApprovalExchange(
      {
        backend,
        projectId,
        sender,
        identity: {
          senderId: sender.id,
          profileId: "profile",
          callerId: "caller",
          callerEpoch: 1,
          workspaceId: "workspace",
          sessionId: "session",
        },
        profile: {
          isIssuedCallerIdentity: () => true,
          restricted: false,
          activating: false,
          unavailable: false,
        },
      },
      {
        port,
        acquireWait: () => () => undefined,
        onPending,
        setTimer: () => () => {},
        newId: () => "approval-reissue",
      },
    );
    const approve = await exchange.observeResponse(call);
    if (!approve) throw new Error("Expected an observed Codex target");
    const controller = new AbortController();
    const pending = approve(
      {
        runId,
        transact: (op) => op(port.readRun(runId).version),
      },
      controller.signal,
    );
    try {
      await vi.waitFor(() => expect(onPending).toHaveBeenCalledOnce());
      expect(
        exchange.resolve({
          ...call,
          interactionId: "approval-reissue",
          decision: "approved",
        }),
      ).toBe("accepted");
      const result = await pending;
      if (result.kind !== "approved")
        throw new Error(`Expected approval, got ${result.kind}`);
      expect(consume(result.grant, originalRequestId)).toMatchObject({
        executionId: firstExecutionId,
        requestId: originalRequestId,
      });
    } finally {
      controller.abort();
      await pending;
    }
  });

  it("activates exchange capabilities only on demand and enforces their 60-second one-shot TTL", () => {
    vi.useFakeTimers();
    expect(AGENT_APPROVAL_CAPABILITY_TTL_MS).toBe(60_000);
    const input = { title: "from model" };
    const canonicalInputDigest = agentToolInputDigest(
      "create_foreshadow",
      input,
    );
    if (!canonicalInputDigest) throw new Error("test input rejected");
    const prepare = (senderId: number, toolCallId: string) => {
      const prepared = prepareAgentAuthorityCapability({
        senderId,
        projectId: "p1",
        toolName: "create_foreshadow",
        toolCallId,
        executionId: `execution-${toolCallId}`,
        chatMessageId: `assistant-${toolCallId}`,
        model: "gpt-test",
        modelInput: input,
        canonicalInputDigest,
        ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
        origin: "approval-exchange",
        approvedTarget: { baseVersions: [], expected: null },
      });
      if (!prepared) throw new Error("test capability was not prepared");
      const grant = {
        ...prepared.grant,
        requestId: agentAuthorityRequestId({
          toolName: "create_foreshadow",
          projectId: "p1",
          executionId: prepared.grant.executionId,
          toolCallId,
        }),
      };
      return {
        prepared,
        payload: agentCapabilityPayload(grant, {
          toolCallId,
          title: "from model",
        }),
      };
    };
    const { prepared, payload } = prepare(720, "call-1");
    expect(
      consumeAgentAuthorityCapability("agent_foreshadow_create", payload, 720),
    ).toBeNull();

    prepared.activate();
    expect(
      consumeAgentAuthorityCapability("agent_foreshadow_create", payload, 720),
    ).toMatchObject({
      origin: "approval-exchange",
      approvedTarget: { baseVersions: [], expected: null },
    });
    expect(
      consumeAgentAuthorityCapability("agent_foreshadow_create", payload, 720),
    ).toBeNull();

    const within = prepare(721, "call-2");
    within.prepared.activate();
    vi.advanceTimersByTime(AGENT_APPROVAL_CAPABILITY_TTL_MS - 1);
    expect(
      consumeAgentAuthorityCapability(
        "agent_foreshadow_create",
        within.payload,
        721,
      ),
    ).not.toBeNull();

    const expires = prepare(722, "call-3");
    expires.prepared.activate();
    vi.advanceTimersByTime(60_000);
    expect(
      consumeAgentAuthorityCapability(
        "agent_foreshadow_create",
        expires.payload,
        722,
      ),
    ).toBeNull();

    const revoked = prepare(723, "call-4");
    revoked.prepared.activate();
    revoked.prepared.revoke();
    expect(
      consumeAgentAuthorityCapability(
        "agent_foreshadow_create",
        revoked.payload,
        723,
      ),
    ).toBeNull();
  });

  it("keeps the existing response-time issuer at five minutes", async () => {
    vi.useFakeTimers();
    const grant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from model" },
      722,
    );
    const payload = agentCapabilityPayload(grant, { title: "from model" });
    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(
      consumeAgentAuthorityCapability("agent_foreshadow_create", payload, 722),
    ).not.toBeNull();

    const expired = await issueAgentCapability(
      "create_foreshadow",
      { title: "from model" },
      723,
    );
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(
      consumeAgentAuthorityCapability(
        "agent_foreshadow_create",
        agentCapabilityPayload(expired, { title: "from model" }),
        723,
      ),
    ).toBeNull();
  });

  it.each([
    [
      "update_codex_entry",
      "agent_codex_update",
      { id: "entry-1", summary: "edit" },
      { entryId: "entry-1", baseVersion: 99, summary: "edit" },
      "entry-1",
    ],
    [
      "update_foreshadow",
      "agent_foreshadow_update",
      { id: "foreshadow-1", baseVersion: 3, title: "edit" },
      { foreshadowId: "foreshadow-1", baseVersion: 3, title: "edit" },
      "foreshadow-1",
    ],
    [
      "update_event",
      "agent_event_update",
      { eventId: "event-1", title: "edit" },
      { eventId: "event-1", baseVersion: 99, title: "edit" },
      "event-1",
    ],
    [
      "set_event_participants",
      "agent_event_set_participants",
      { eventId: "event-1", codexEntryIds: ["entry-1"] },
      { eventId: "event-1", codexEntryIds: ["entry-1"], baseVersion: 99 },
      "event-1",
    ],
  ] as const)(
    "binds %s to the approved Native version",
    (toolName, command, input, payloadFields, id) => {
      const grant = prepareApprovalCapability(toolName, input, [
        { id, version: 42 },
      ]);
      const bound = bindRendererAuthorityForIpc(
        command,
        {
          payload: agentCapabilityPayload(grant, payloadFields),
        },
        719,
      ).payload as Record<string, unknown>;

      expect(bound.authorityRoute).toBe("interactive-agent-command");
      expect(bound.baseVersion).toBe(42);
    },
  );

  it("uses the approved event version and frozen child snapshot for deletion", () => {
    const input = { eventId: "event-1" };
    const children = {
      participants: [{ codexEntryId: "p", role: null }],
      sceneLinks: [{ sceneId: "s", linkIncarnation: "" }],
      effectEventIds: ["effect"],
      causeEventIds: ["cause"],
    };
    const snapshot = structuredClone(children);
    const grant = prepareApprovalCapability(
      "delete_event",
      input,
      [{ id: input.eventId, version: 42 }],
      719,
      { kind: "delete_event", ...children },
    );
    children.participants[0]!.codexEntryId = "changed";
    children.effectEventIds.length = 0;
    const bound = bindRendererAuthorityForIpc(
      "agent_event_delete",
      {
        payload: agentCapabilityPayload(grant, {
          ...input,
          baseVersion: 99,
          expected: { participants: [] },
        }),
      },
      719,
    ).payload as Record<string, unknown>;
    expect(bound.authorityRoute).toBe("interactive-agent-command");
    expect(bound.baseVersion).toBe(42);
    expect(bound.expected).toStrictEqual(snapshot);
  });

  it.each([
    null,
    {
      kind: "event_relation",
      related: false,
      causeVersion: 1,
      effectVersion: 2,
    },
    {
      kind: "delete_event",
      participants: [],
      sceneLinks: [],
      causeEventIds: [],
    },
  ])(
    "refuses an event deletion with incomplete or unrelated approval evidence",
    (expected) => {
      const input = { eventId: "event-1" };
      const grant = prepareApprovalCapability(
        "delete_event",
        input,
        [{ id: input.eventId, version: 42 }],
        719,
        expected as AgentApprovalExpected | null,
      );
      const bound = bindRendererAuthorityForIpc(
        "agent_event_delete",
        {
          payload: agentCapabilityPayload(grant, input),
        },
        719,
      ).payload as Record<string, unknown>;
      expect(bound.authorityRoute).toBe("");
    },
  );

  it("discards renderer-provided deletion expectations on the response-time path", async () => {
    const input = { eventId: "event-1" };
    const grant = await issueAgentCapability("delete_event", input, 722);
    const bound = bindRendererAuthorityForIpc(
      "agent_event_delete",
      {
        payload: agentCapabilityPayload(grant, {
          ...input,
          baseVersion: 1,
          expected: { sceneLinks: [] },
        }),
      },
      722,
    ).payload as Record<string, unknown>;
    expect(bound.authorityRoute).toBe("interactive-agent-command");
    expect(bound).not.toHaveProperty("expected");
  });

  it.each([
    "event_delete",
    "scene_event_link",
    "scene_event_unlink",
    "event_relation_add",
    "event_relation_remove",
  ])("omits approval-only expectations on the manual %s path", (command) => {
    const payload = {
      projectId: "p1",
      origin: "human",
      eventId: "event-1",
      requestId: "r1",
      baseVersion: 3,
    };
    const clean = bindRendererAuthorityForIpc(command, { payload }, 731);
    const fromRenderer = bindRendererAuthorityForIpc(
      command,
      {
        payload: { ...payload, expected: { forged: true } },
      },
      731,
    );
    expect(clean.payload).toMatchObject({
      authorityRoute: "human-direct",
      baseVersion: 3,
    });
    expect(fromRenderer.payload).toEqual(clean.payload);
  });

  it("replaces every tree update baseVersion with its approved version", () => {
    const ops = [{ op: "rename", nodeId: "node-1", title: "Renamed" }];
    const grant = prepareApprovalCapability(
      "apply_ai_tree_plan",
      { kind: "reorganize", ops },
      [{ id: "node-1", version: 27 }],
    );
    const bound = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      {
        payload: agentCapabilityPayload(grant, {
          kind: "reorganize",
          ops,
          creates: [],
          updates: [
            {
              id: "node-1",
              placement: null,
              title: "Renamed",
              baseVersion: 99,
            },
          ],
          redo: false,
        }),
      },
      719,
    ).payload as {
      authorityRoute?: string;
      updates?: Array<{ baseVersion?: number }>;
    };

    expect(bound.authorityRoute).toBe("interactive-agent-command");
    expect(bound.updates?.[0]?.baseVersion).toBe(27);
  });

  it.each([
    ["move only", [{ op: "move", nodeId: "node-1" }], false],
    [
      "create and move",
      [
        {
          op: "create",
          tempId: "tmp:scene",
          parentRef: null,
          nodeType: "scene",
          title: "Opening",
        },
        { op: "move", nodeId: "node-1" },
      ],
      false,
    ],
    [
      "create and rename",
      [
        {
          op: "create",
          tempId: "tmp:scene",
          parentRef: null,
          nodeType: "scene",
          title: "Opening",
        },
        { op: "rename", nodeId: "node-1" },
      ],
      false,
    ],
    ["unknown op", [{ op: "delete", nodeId: "node-1" }], false],
    ["rename without nodeId", [{ op: "rename" }], false],
    ["empty ops", [], false],
    [
      "create only",
      [
        {
          op: "create",
          tempId: "tmp:scene",
          parentRef: null,
          nodeType: "scene",
          title: "Opening",
        },
      ],
      true,
    ],
  ] as const)(
    "tree plan capability version rule: %s",
    (_label, ops, accepted) => {
      const grant = prepareApprovalCapability(
        "apply_ai_tree_plan",
        { kind: "scaffold", ops },
        null,
      );
      const creates = ops.some((op) => op.op === "create")
        ? [
            {
              tempId: "tmp:scene",
              id: "tree-node-1",
              parentId: null,
              nodeType: "scene",
              title: "Opening",
            },
          ]
        : [];
      const bound = bindRendererAuthorityForIpc(
        "ai_tree_plan_apply",
        {
          payload: agentCapabilityPayload(grant, {
            kind: "scaffold",
            ops,
            creates,
            updates: [],
          }),
        },
        719,
      ).payload as Record<string, unknown>;
      expect(bound.authorityRoute).toBe(
        accepted ? "interactive-agent-command" : "",
      );
    },
  );

  it("binds a create-only tree plan without versions and rejects unversioned updates", () => {
    const ops = [
      {
        op: "create",
        tempId: "tmp:scene",
        parentRef: null,
        nodeType: "scene",
        title: "Opening",
      },
    ];
    const createGrant = prepareApprovalCapability(
      "apply_ai_tree_plan",
      { kind: "scaffold", ops },
      null,
    );
    const createBound = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      {
        payload: agentCapabilityPayload(createGrant, {
          kind: "scaffold",
          ops,
          creates: [
            {
              tempId: "tmp:scene",
              id: "tree-node-1",
              parentId: null,
              nodeType: "scene",
              title: "Opening",
            },
          ],
          updates: [],
        }),
      },
      719,
    ).payload as { authorityRoute?: string };
    expect(createBound.authorityRoute).toBe("interactive-agent-command");

    const updateGrant = prepareApprovalCapability(
      "apply_ai_tree_plan",
      {
        kind: "reorganize",
        ops: [{ op: "rename", nodeId: "node-1", title: "Renamed" }],
      },
      null,
    );
    const updateBound = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      {
        payload: agentCapabilityPayload(updateGrant, {
          kind: "reorganize",
          ops: [{ op: "rename", nodeId: "node-1", title: "Renamed" }],
          creates: [],
          updates: [{ id: "node-1", placement: null, title: "Renamed" }],
        }),
      },
      719,
    ).payload as { authorityRoute?: string };
    expect(updateBound.authorityRoute).toBe("");
  });

  it("revokes the real IPC capability when Stop follows approval", async () => {
    const port = new FakeAgentRunApprovalPort();
    const control = prepareApprovalCapability(
      "update_codex_entry",
      { id: "entry-stop", summary: "Updated" },
      [{ id: "entry-stop", version: 4 }],
    );
    expect(
      consumeAgentAuthorityCapability(
        "agent_codex_update",
        agentCapabilityPayload(control, {
          toolCallId: "call-1",
          entryId: "entry-stop",
          summary: "Updated",
          baseVersion: 4,
        }),
        719,
      ),
    ).not.toBeNull();
    port.createRunningRun("run-stop");
    const modelInput = { id: "entry-stop", summary: "Updated" };
    const target = {
      summary: "Update entry",
      basis: null,
      baseVersions: [{ id: "entry-stop", version: 4 }],
      expected: null,
    } as const;
    const run = {
      runId: "run-stop",
      transact: <T>(op: (version: number) => Promise<T>) =>
        op(port.readRun("run-stop").version),
    };
    await port.appendToolCalls("run-stop", [
      {
        toolCallId: "call-stop",
        name: "update_codex_entry",
        canonicalArgs: modelInput,
        argsDigest: agentToolInputDigest("update_codex_entry", modelInput)!,
        executionId: "execution-stop",
        chatMessageId: "message-stop",
        mainOwnedProvenanceId: "",
        model: "gpt-test",
        capabilityState: "not_issued",
        executionState: "pending",
      },
    ]);
    const controller = new AbortController();
    const exchange = createAgentApprovalExchange({
      port,
      acquireWait: () => () => undefined,
      isPolicyAllowed: () => true,
      inputDigest: (name, input) => agentToolInputDigest(name, input),
      readTarget: () => target,
      prepareCapability: (request, approvedTarget) => {
        const prepared = prepareAgentAuthorityCapability({
          senderId: request.senderId,
          projectId: request.projectId,
          toolName: request.toolName,
          toolCallId: request.toolCallId,
          executionId: request.executionId,
          chatMessageId: request.chatMessageId,
          model: request.model,
          modelInput: request.modelInput,
          canonicalInputDigest: agentToolInputDigest(
            request.toolName,
            request.modelInput,
          )!,
          ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
          origin: "approval-exchange",
          approvedTarget: {
            baseVersions: approvedTarget.baseVersions,
            expected: approvedTarget.expected,
          },
        });
        if (!prepared) return null;
        return {
          ...prepared,
          activate: (ttlMs: number) => prepared.activate(undefined, ttlMs),
        };
      },
      onPending: () => {},
      setTimer: () => () => {},
      newId: () => "interaction-stop",
    });
    const request = {
      senderId: 719,
      projectId: "p1",
      executionId: "execution-stop",
      chatMessageId: "message-stop",
      toolCallId: "call-stop",
      toolName: "update_codex_entry",
      model: "gpt-test",
      modelInput,
      observed: target,
      run,
      signal: controller.signal,
    };
    const completion = exchange.request(request);
    await vi.waitFor(() =>
      expect(port.readRun("run-stop").status).toBe("waiting_approval"),
    );
    exchange.resolve({
      interactionId: "interaction-stop",
      senderId: 719,
      projectId: "p1",
      decision: "approved",
    });
    const result = await completion;
    expect(result.kind).toBe("approved");
    if (result.kind !== "approved") return;
    controller.abort();
    const payload = agentCapabilityPayload(
      {
        ...result.grant,
        requestId: agentAuthorityRequestId(request),
      },
      {
        toolCallId: "call-stop",
        entryId: "entry-stop",
        summary: "Updated",
        baseVersion: 4,
      },
    );
    expect(
      consumeAgentAuthorityCapability("agent_codex_update", payload, 719),
    ).toBeNull();

    port.createRunningRun("run-failed");
    await port.appendToolCalls("run-failed", [
      {
        toolCallId: "call-failed",
        name: "update_codex_entry",
        canonicalArgs: modelInput,
        argsDigest: agentToolInputDigest("update_codex_entry", modelInput)!,
        executionId: "execution-failed",
        chatMessageId: "message-failed",
        mainOwnedProvenanceId: "",
        model: "gpt-test",
        capabilityState: "not_issued",
        executionState: "pending",
      },
    ]);
    const secondExchange = createAgentApprovalExchange({
      port,
      acquireWait: () => () => undefined,
      isPolicyAllowed: () => true,
      inputDigest: (name, input) => agentToolInputDigest(name, input),
      readTarget: () => target,
      prepareCapability: (inputRequest, approvedTarget) => {
        const prepared = prepareAgentAuthorityCapability({
          senderId: inputRequest.senderId,
          projectId: inputRequest.projectId,
          toolName: inputRequest.toolName,
          toolCallId: inputRequest.toolCallId,
          executionId: inputRequest.executionId,
          chatMessageId: inputRequest.chatMessageId,
          model: inputRequest.model,
          modelInput: inputRequest.modelInput,
          canonicalInputDigest: agentToolInputDigest(
            inputRequest.toolName,
            inputRequest.modelInput,
          )!,
          ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
          origin: "approval-exchange",
          approvedTarget: {
            baseVersions: approvedTarget.baseVersions,
            expected: approvedTarget.expected,
          },
        });
        if (!prepared) return null;
        return {
          ...prepared,
          activate: (ttlMs: number) => prepared.activate(undefined, ttlMs),
        };
      },
      onPending: () => {},
      setTimer: () => () => {},
      newId: () => "interaction-failed",
    });
    const failedRequest = {
      ...request,
      executionId: "execution-failed",
      chatMessageId: "message-failed",
      toolCallId: "call-failed",
      run: {
        runId: "run-failed",
        transact: <T>(op: (version: number) => Promise<T>) =>
          op(port.readRun("run-failed").version),
      },
      signal: new AbortController().signal,
    };
    const secondCompletion = secondExchange.request(failedRequest);
    await vi.waitFor(() =>
      expect(port.readRun("run-failed").status).toBe("waiting_approval"),
    );
    secondExchange.resolve({
      interactionId: "interaction-failed",
      senderId: 719,
      projectId: "p1",
      decision: "approved",
    });
    const failedResult = await secondCompletion;
    expect(failedResult.kind).toBe("approved");
    if (failedResult.kind !== "approved") return;
    await secondExchange.recordExecution(
      "run-failed",
      "execution-failed",
      "call-failed",
      "failed",
    );
    expect(
      consumeAgentAuthorityCapability(
        "agent_codex_update",
        agentCapabilityPayload(
          {
            ...failedResult.grant,
            requestId: agentAuthorityRequestId(failedRequest),
          },
          {
            toolCallId: "call-failed",
            entryId: "entry-stop",
            summary: "Updated",
            baseVersion: 4,
          },
        ),
        719,
      ),
    ).toBeNull();
  });

  it.each([
    [
      "stamp_scene_event",
      "agent_scene_event_link",
      { sceneId: "scene-1", eventId: "event-1" },
      {
        kind: "scene_event_link",
        linkIncarnation: "link-incarnation-1",
        eventVersion: 9,
      },
    ],
    [
      "unstamp_scene_event",
      "agent_scene_event_unlink",
      { sceneId: "scene-1", eventId: "event-1" },
      {
        kind: "scene_event_link",
        linkIncarnation: null,
        eventVersion: 9,
      },
    ],
    [
      "unstamp_scene_event",
      "agent_scene_event_unlink",
      { sceneId: "scene-1", eventId: "event-1" },
      {
        kind: "scene_event_link",
        linkIncarnation: "",
        eventVersion: 9,
      },
    ],
    [
      "add_event_relation",
      "agent_event_relation_add",
      { causeEventId: "cause-1", effectEventId: "effect-1" },
      {
        kind: "event_relation",
        related: false,
        causeVersion: 5,
        effectVersion: 7,
      },
    ],
    [
      "remove_event_relation",
      "agent_event_relation_remove",
      { causeEventId: "cause-1", effectEventId: "effect-1" },
      {
        kind: "event_relation",
        related: true,
        causeVersion: 5,
        effectVersion: 7,
      },
    ],
  ] as const)(
    "binds %s expected state from the approved target",
    (toolName, command, input, expected) => {
      const grant = prepareApprovalCapability(
        toolName,
        input,
        [],
        719,
        expected,
      );
      const bound = bindRendererAuthorityForIpc(
        command,
        {
          payload: agentCapabilityPayload(grant, {
            ...input,
            expected: { forged: true },
          }),
        },
        719,
      ).payload as Record<string, unknown>;

      expect(bound.authorityRoute).toBe("interactive-agent-command");
      const { kind: _kind, ...nativeExpected } = expected;
      expect(bound.expected).toStrictEqual(nativeExpected);
    },
  );

  it("rejects exchange binding when any versioned tool lacks an approved target version", () => {
    const missingVersionCases = [
      [
        "update_codex_entry",
        "agent_codex_update",
        { id: "entry-1", summary: "edit" },
        { entryId: "entry-1", summary: "edit" },
      ],
      [
        "update_foreshadow",
        "agent_foreshadow_update",
        { id: "foreshadow-1", baseVersion: 3, title: "edit" },
        { foreshadowId: "foreshadow-1", baseVersion: 3, title: "edit" },
      ],
      [
        "update_event",
        "agent_event_update",
        { eventId: "event-1", title: "edit" },
        { eventId: "event-1", baseVersion: 99, title: "edit" },
      ],
      [
        "delete_event",
        "agent_event_delete",
        { eventId: "event-1" },
        { eventId: "event-1", baseVersion: 99 },
      ],
      [
        "set_event_participants",
        "agent_event_set_participants",
        { eventId: "event-1", codexEntryIds: ["entry-1"] },
        { eventId: "event-1", codexEntryIds: ["entry-1"], baseVersion: 99 },
      ],
      [
        "apply_ai_tree_plan",
        "ai_tree_plan_apply",
        {
          kind: "reorganize",
          ops: [{ op: "rename", nodeId: "node-1", title: "Renamed" }],
        },
        {
          kind: "reorganize",
          ops: [{ op: "rename", nodeId: "node-1", title: "Renamed" }],
          creates: [],
          updates: [{ id: "node-1", placement: null, title: "Renamed" }],
        },
      ],
    ] as const;
    for (const [
      toolName,
      command,
      input,
      payloadFields,
    ] of missingVersionCases) {
      for (const [versions, includeApprovedTarget] of [
        [[], true],
        [null, true],
        [[], false],
      ] as const) {
        const grant = prepareApprovalCapability(
          toolName,
          input,
          versions,
          719,
          null,
          includeApprovedTarget,
        );
        const bound = bindRendererAuthorityForIpc(
          command,
          {
            payload: agentCapabilityPayload(grant, payloadFields),
          },
          719,
        ).payload as { authorityRoute?: string };
        expect(bound.authorityRoute).toBe("");
      }
    }

    const invalidVersion = prepareApprovalCapability(
      "delete_event",
      { eventId: "event-1" },
      [{ id: "event-1", version: 1.5 }],
      719,
      {
        kind: "delete_event",
        participants: [],
        sceneLinks: [],
        effectEventIds: [],
        causeEventIds: [],
      },
    );
    const invalidBound = bindRendererAuthorityForIpc(
      "agent_event_delete",
      {
        payload: agentCapabilityPayload(invalidVersion, {
          eventId: "event-1",
          baseVersion: 99,
        }),
      },
      719,
    ).payload as { authorityRoute?: string };
    expect(invalidBound.authorityRoute).toBe("");
  });
});

describe("MP-12 background memory consent", () => {
  it("admits only the author's live main frame and reserves the transport for Main", async () => {
    const { BrowserWindow } = await import("electron");
    const fromWebContents = vi.mocked(BrowserWindow.fromWebContents);
    const original = fromWebContents.getMockImplementation() ?? (() => null);
    const win = { isDestroyed: () => false } as InstanceType<
      typeof BrowserWindow
    >;
    const role = "memory_observer";
    const identity = {
      route: role,
      policyVersion: "mastra-memory/1",
      provider: "ollama",
      destination: "http://localhost:11434/v1/chat/completions",
    };
    let accepted = false;
    const status = vi.fn(async () => JSON.stringify({ identity, accepted }));
    const accept = vi.fn(async () => {
      accepted = true;
    });
    const sendChatMessage = vi.fn();
    const confirm = vi.fn(async () => true);
    const frame = { detached: false };
    const sender = { id: 52, mainFrame: frame, isDestroyed: () => false };
    const owner = { sender, senderFrame: frame };
    const request = { role, selection: { provider: "ollama" } };
    try {
      fromWebContents.mockReturnValue(win);
      registerIpcRouter(
        {
          mastraMemoryConsentStatus: status,
          mastraMemoryConsentAccept: accept,
          sendChatMessage,
        } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm,
      );
      const invoke = invokeHandler();
      const stale = { sender, senderFrame: { detached: true } };
      expect(
        await invoke(stale, "mastra_memory_consent_request", request),
      ).toMatchObject({ ok: false });
      expect(status).not.toHaveBeenCalled();
      expect(
        await invoke(owner, "mastra_memory_consent_request", request),
      ).toMatchObject({
        ok: true,
        value: { identity, accepted: true },
      });
      expect(confirm).toHaveBeenCalledExactlyOnceWith(win, identity);
      expect(accept).toHaveBeenCalledOnce();
      expect(
        await invoke(owner, "send_chat_message", {
          auditContext: { pathId: role },
        }),
      ).toEqual({
        ok: false,
        error: "MASTRA_MEMORY_MAIN_TRANSPORT_REQUIRED",
      });
      expect(sendChatMessage).not.toHaveBeenCalled();
    } finally {
      fromWebContents.mockImplementation(original);
    }
  });
});

describe("registerIpcRouter fail-soft logging", () => {
  it("binds Scan staging publication only to the import authority route", () => {
    const bound = bindRendererAuthorityForIpc("scan_staging_project_publish", {
      payload: {
        projectId: "p1",
        requestId: "scan-request-1",
        sessionId: "renderer-session",
        eventUid: "scan-event-1",
        origin: "import",
        originalTransactionId: null,
        undoJournalId: null,
      },
    });

    expect(bound.payload).toMatchObject({
      origin: "import",
      authorityRoute: "import-apply",
      caller: "import-session",
      controls: [
        "import-policy",
        "source-package-evidence",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
    });

    const forged = bindRendererAuthorityForIpc("scan_staging_project_publish", {
      payload: {
        projectId: "p1",
        requestId: "scan-request-2",
        sessionId: "renderer-session",
        eventUid: "scan-event-2",
        origin: "human",
      },
    });
    expect((forged.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it("binds entity_tags_set to human-direct or import-apply only", () => {
    const tagsPayload = (origin: string) => ({
      payload: {
        projectId: "p1",
        requestId: `tags-${origin}`,
        sessionId: "renderer-session",
        eventUid: `tags-${origin}:event`,
        origin,
        originalTransactionId: null,
        undoJournalId: null,
        entityKind: "codex",
        entityId: "entry-1",
        tagIds: [],
        updatedAt: null,
      },
    });
    const routeOf = (origin: string) =>
      (
        bindRendererAuthorityForIpc("entity_tags_set", tagsPayload(origin))
          .payload as { authorityRoute?: string }
      ).authorityRoute;

    expect(routeOf("human")).toBe("human-direct");
    // The Codex import sets the imported entry's tags in its import session.
    expect(routeOf("import")).toBe("import-apply");
    // No other route is opened for the tag writer.
    expect(routeOf("ai-apply")).toBe("");
    expect(routeOf("restore")).toBe("");
    expect(routeOf("migration")).toBe("");
  });

  it.each([
    "identity_correction_rule_create",
    "identity_correction_rule_supersede",
    "identity_correction_rule_retire",
  ] as const)(
    "binds %s to human-direct and rejects agent origin",
    (command) => {
      const bind = (origin: string) =>
        bindRendererAuthorityForIpc(command, {
          payload: {
            origin,
            authorityRoute: "interactive-agent-command",
          },
        });

      expect(
        (bind("human").payload as { authorityRoute?: string }).authorityRoute,
      ).toBe("human-direct");
      expect(
        (bind("ai-apply").payload as { authorityRoute?: string })
          .authorityRoute,
      ).toBe("");
    },
  );

  it("binds strict renderer authority from the main-owned command policy", () => {
    const bound = bindRendererAuthorityForIpc("tree_node_create", {
      payload: {
        projectId: "p1",
        requestId: "request-1",
        sessionId: "session-1",
        eventUid: "event-1",
        origin: "human",
        authorityRoute: "interactive-agent-command",
        caller: "chat-tool-executor",
        controls: ["knowledge-write-policy"],
        provenance: { requestId: "request-1", traceId: "forged" },
        writesAuthorityProtectedField: true,
        originalTransactionId: null,
        undoJournalId: null,
        id: "node-1",
        nodeType: "scene",
        title: "Scene",
        sortOrder: "a0",
      },
    });

    expect(bound.payload).toMatchObject({
      origin: "human",
      authorityRoute: "human-direct",
      caller: "human-ui",
      controls: [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
    });
  });

  it("keeps writer session correlation separate from sender-bound authority", () => {
    const first = bindRendererAuthorityForIpc(
      "tree_node_create",
      {
        payload: {
          projectId: "p1",
          requestId: "sender-request-1",
          sessionId: "renderer-claimed-a",
          eventUid: "sender-event-1",
          origin: "human",
          id: "node-1",
          nodeType: "scene",
          title: "Scene",
          sortOrder: "a0",
        },
      },
      701,
    );
    const second = bindRendererAuthorityForIpc(
      "tree_node_create",
      {
        payload: {
          projectId: "p1",
          requestId: "sender-request-2",
          sessionId: "renderer-claimed-b",
          eventUid: "sender-event-2",
          origin: "human",
          id: "node-2",
          nodeType: "scene",
          title: "Scene 2",
          sortOrder: "a1",
        },
      },
      701,
    );
    const otherSender = bindRendererAuthorityForIpc(
      "tree_node_create",
      {
        payload: {
          projectId: "p1",
          requestId: "sender-request-3",
          sessionId: "renderer-claimed-c",
          eventUid: "sender-event-3",
          origin: "human",
          id: "node-3",
          nodeType: "scene",
          title: "Scene 3",
          sortOrder: "a2",
        },
      },
      702,
    );

    const firstPayload = first.payload as {
      sessionId: string;
      writerSessionId: string;
      authoritySessionId: string;
    };
    const secondPayload = second.payload as {
      sessionId: string;
      writerSessionId: string;
      authoritySessionId: string;
    };
    const otherSenderPayload = otherSender.payload as {
      sessionId: string;
      writerSessionId: string;
      authoritySessionId: string;
    };
    expect(firstPayload.sessionId).toBe("renderer-claimed-a");
    expect(firstPayload.writerSessionId).toBe(firstPayload.sessionId);
    expect(secondPayload.sessionId).toBe("renderer-claimed-b");
    expect(secondPayload.writerSessionId).toBe(secondPayload.sessionId);
    expect(firstPayload.authoritySessionId).not.toBe(firstPayload.sessionId);
    expect(secondPayload.authoritySessionId).toBe(
      firstPayload.authoritySessionId,
    );
    expect(otherSenderPayload.authoritySessionId).not.toBe(
      firstPayload.authoritySessionId,
    );
  });

  it("derives a nested tree change event from the sender-bound identity", () => {
    const bound = bindRendererAuthorityForIpc(
      "tree_node_patch",
      {
        payload: {
          projectId: "p1",
          requestId: "tree-request-1",
          sessionId: "renderer-claimed",
          eventUid: "tree-event-1",
          origin: "human",
          nodeId: "scene-1",
          patch: { content: "{}" },
          changeEvent: {
            eventUid: "renderer-event",
            sessionId: "renderer-session",
            timestamp: 123,
          },
        },
      },
      703,
    );

    const payload = bound.payload as {
      eventUid: string;
      sessionId: string;
      changeEvent: {
        eventUid: string;
        sessionId: string;
        timestamp: number;
      };
    };
    expect(payload.changeEvent).toEqual({
      eventUid: payload.eventUid,
      sessionId: payload.sessionId,
      timestamp: 123,
    });
  });

  it("rejects a renderer agent writer without a main-issued capability", () => {
    const bound = bindRendererAuthorityForIpc(
      "agent_foreshadow_create",
      {
        payload: {
          projectId: "p1",
          requestId: "agent-tool:forged",
          sessionId: "renderer-claimed",
          eventUid: "agent-event-1",
          origin: "ai-apply",
          chatMessageId: "assistant-1",
          toolCallId: "call-1",
          agentAuthorityCapability: "renderer-forged-capability",
          title: "forged",
        },
      },
      703,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it("rejects an Agent command that forges human origin without a capability", () => {
    const bound = bindRendererAuthorityForIpc(
      "agent_codex_create",
      {
        payload: {
          projectId: "p1",
          requestId: "agent-tool:human-bypass",
          sessionId: "renderer-claimed",
          eventUid: "agent-event-human-bypass",
          origin: "human",
          typeSlug: "character",
          name: "forged",
        },
      },
      704,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it("binds the non-Agent Codex renderer alias to the human route", () => {
    const bound = bindRendererAuthorityForIpc(
      "codex_create",
      {
        payload: {
          projectId: "p1",
          requestId: "renderer-codex-create",
          sessionId: "renderer-session",
          eventUid: "renderer-codex-event",
          origin: "human",
          caller: "renderer-forged-caller",
          controls: [],
          entryId: "entry-1",
          typeSlug: "character",
          name: "正常な作成",
        },
      },
      704,
    );

    expect(bound.payload).toMatchObject({
      authorityRoute: "human-direct",
      origin: "human",
      caller: "human-ui",
      controls: [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
    });
  });

  it("rejects an ambiguous ai-apply origin on a non-Agent renderer command", () => {
    const bound = bindRendererAuthorityForIpc("codex_create", {
      payload: {
        projectId: "p1",
        requestId: "ambiguous-ai-request",
        eventUid: "ambiguous-ai-event",
        origin: "ai-apply",
        entryId: "entry-1",
        typeSlug: "character",
        name: "ambiguous",
      },
    });

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it.each([
    "codex_mutate",
    "event_create",
    "event_update",
    "event_delete",
    "chronicle_bulk_mutate",
    "event_participants_set",
    "scene_event_link",
    "scene_event_link_batch",
    "scene_event_unlink",
    "event_relation_add",
    "event_relation_remove",
  ])("binds renderer command %s to the human route", (command) => {
    const bound = bindRendererAuthorityForIpc(
      command,
      {
        payload: {
          projectId: "p1",
          requestId: `renderer-${command}-request`,
          sessionId: "renderer-session",
          eventUid: `renderer-${command}-event`,
          origin: "human",
        },
      },
      705,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "human-direct",
    );
    expect((bound.payload as { caller?: string }).caller).toBe("human-ui");
  });

  it.each([
    "agent_event_create",
    "agent_event_update",
    "agent_event_delete",
    "agent_chronicle_bulk_mutate",
    "agent_event_set_participants",
    "agent_scene_event_link",
    "agent_scene_event_link_batch",
    "agent_scene_event_unlink",
    "agent_event_relation_add",
    "agent_event_relation_remove",
  ])("rejects human-origin attempts on Agent command %s", (command) => {
    const bound = bindRendererAuthorityForIpc(
      command,
      {
        payload: {
          projectId: "p1",
          requestId: `agent-${command}-request`,
          sessionId: "renderer-session",
          eventUid: `agent-${command}-event`,
          origin: "human",
        },
      },
      706,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it("旧経路の応答を capability 発行より先に記録し、台帳の失敗時も応答を返す", async () => {
    const text = { type: "text", content: "返信" };
    const thinking = {
      type: "thinking",
      content: "思考",
      signature: "署名",
      summary: "要約",
    };
    const ending = { type: "text", content: "続き" };
    const blocks = [
      text,
      thinking,
      { type: "unknown", content: "保存対象外" },
      { type: "tool_use", id: "r", name: "get_scene", input: { id: "s" } },
      {
        type: "tool_use",
        id: "w",
        name: "create_foreshadow",
        input: { title: "clue" },
      },
      ending,
    ];
    const response = { blocks, stopReason: "tool_use" };
    const sendAgentMessage = vi.fn(async () => JSON.stringify(response));
    const dbExecute = vi.fn(async () =>
      nativeDbReadResult([
        {
          ai_policy:
            '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
        },
      ]),
    );
    const recorder = {
      recordResponse:
        vi.fn<
          Extract<
            LegacyRunRecording,
            { enabled: true }
          >["recorder"]["recordResponse"]
        >(),
      recordSubagentExecution: vi.fn(async () => {}),
      resolveRun: vi.fn(() => ({
        kind: "recorded" as const,
        runId: "run-a",
        isCurrent: () => true,
        transact: vi.fn(),
      })),
      updateToolCall: vi.fn(async () => {}),
    };
    const nativeRunCalls = vi.fn();
    const backend = new Proxy(
      {
        sendAgentMessage,
        dbExecute,
        getNarrativeMaintenanceWorkspaceBinding: () =>
          JSON.stringify({ authorityId: "workspace", generation: 1 }),
        getAiSettings: async () =>
          JSON.stringify({ provider: "openai", model: "settings-model" }),
      },
      {
        get(target, method, receiver) {
          if (typeof method === "string" && method.startsWith("agentRun"))
            return nativeRunCalls;
          return Reflect.get(target, method, receiver);
        },
      },
    );
    const register = (gate: LegacyRunRecording) =>
      registerIpcRouter(
        backend as unknown as NapiBackendLike,
        {},
        {
          resolveApiKeyForRequest: () => "test-key",
          getApiKeyForRequest: () => null,
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        gate,
      );
    const request = (pathId = "chat_agent_main", model: string | null = null) =>
      invokeHandler()({ sender: { id: 704 } }, "send_agent_message", {
        tools: [],
        messages: [],
        chatMessageId: "assistant-a",
        model,
        auditContext: {
          expectedWorkspacePath: "/tmp/workspace",
          projectId: "p",
          operationId: "turn",
          executionId: "execution",
          parentExecutionId:
            pathId === "agent_research_subagent" ? "parent" : null,
          pathId,
        },
      });
    register({ enabled: false });
    expect(await request()).toMatchObject({
      ok: true,
      value: {
        ...response,
        agentAuthorityCapabilities: { w: expect.anything() },
      },
    });
    expect(nativeRunCalls).not.toHaveBeenCalled();
    register({ enabled: true, recorder });
    dbExecute.mockClear();
    let finish!: (status: "recorded") => void;
    recorder.recordResponse.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = request();
    await vi.waitFor(() =>
      expect(recorder.recordResponse).toHaveBeenCalledOnce(),
    );
    expect(dbExecute).not.toHaveBeenCalled();
    expect(recorder.recordResponse).toHaveBeenCalledWith({
      senderId: 704,
      projectId: "p",
      operationId: "turn",
      executionId: "execution",
      chatMessageId: "assistant-a",
      model: "settings-model",
      responseBlocks: [text, thinking, ending],
      toolUses: blocks
        .filter((block) => "id" in block)
        .map(({ id, name, input }) => ({ id, name, input })),
    });
    finish("recorded");
    const recorded = await pending;
    expect(recorded).toMatchObject({
      ok: true,
      value: {
        ...response,
        agentAuthorityCapabilities: { w: expect.anything() },
      },
    });
    if (!recorded.ok) throw new Error("Expected a recorded reply");
    const { w: grant } = (
      recorded.value as {
        agentAuthorityCapabilities: {
          w: Awaited<ReturnType<typeof issueAgentCapability>>;
        };
      }
    ).agentAuthorityCapabilities;
    expect(
      consumeAgentAuthorityCapability(
        "agent_foreshadow_create",
        agentCapabilityPayload(grant, {
          projectId: "p",
          requestId: agentAuthorityRequestId({
            toolName: "create_foreshadow",
            projectId: "p",
            executionId: "execution",
            toolCallId: "w",
          }),
          toolCallId: "w",
          title: "clue",
        }),
        704,
      ),
    ).toMatchObject({
      model: "settings-model",
      executionId: "execution",
      chatMessageId: "assistant-a",
    });
    dbExecute.mockClear();
    for (const result of [
      "marked_not_resumable",
      "failed",
      "not_recording",
    ] as const) {
      recorder.recordResponse.mockResolvedValueOnce(result);
      expect(await request("chat_agent_main", "request-model")).toEqual({
        ok: true,
        value: response,
      });
    }
    expect(recorder.recordResponse).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "request-model" }),
    );
    expect(dbExecute).not.toHaveBeenCalled();
    recorder.recordResponse.mockRejectedValueOnce(
      new Error("storage unavailable"),
    );
    expect(await request()).toEqual({ ok: true, value: response });
    recorder.recordResponse.mockClear();
    expect(await request("agent_research_subagent")).toEqual({
      ok: true,
      value: response,
    });
    expect(recorder.recordSubagentExecution).toHaveBeenCalledExactlyOnceWith({
      senderId: 704,
      operationId: "turn",
      projectId: "p",
      executionId: "execution",
    });
    expect(await request("context_creator")).toEqual({
      ok: true,
      value: response,
    });
    expect(recorder.recordResponse).not.toHaveBeenCalled();
    expect(recorder.recordSubagentExecution).toHaveBeenCalledOnce();
  });

  it.each(["保存成功", "保存拒否"])(
    "W1 の %s を待ってから capability の可否を返し、研究の枝は監査だけに残す",
    async (scenario) => {
      const state = { runId: "run-1", status: "running", version: 0 };
      let release!: () => void;
      const pendingWrite = new Promise<void>((resolve) => {
        release = resolve;
      });
      const backend = {
        agentRunStart: vi.fn(async () => JSON.stringify(state)),
        agentRunAppendToolCalls: vi.fn(async () => "null"),
        agentRunAddAuditExecutionId: vi.fn(async () => "null"),
        agentRunWriteCheckpoint: vi.fn(
          async ({
            checkpoint,
          }: {
            checkpoint: {
              conversation: [
                { executionId: string; thinkingBlocks: unknown[] },
              ];
            };
          }) => {
            if (checkpoint.conversation[0].executionId === "child")
              return "null";
            await pendingWrite;
            if (scenario === "保存拒否")
              throw new Error("AGENT_RUN_CHECKPOINT_TOO_LARGE");
            return "null";
          },
        ),
        agentRunMarkNotResumable: vi.fn(async () => JSON.stringify(state)),
      };
      const recorder = createAgentRunRecorder({
        backend: backend as unknown as Parameters<
          typeof createAgentRunRecorder
        >[0]["backend"],
        isEnabled: () => true,
        toolInputDigest: () => null,
        newRunId: () => state.runId,
      });
      const turn: Parameters<typeof recorder.start>[0] = {
        senderId: 704,
        operationId: "turn",
        projectId: "p",
        chatSessionId: "chat",
        route: "legacy",
        userMessageId: "user",
        userMessage: "依頼",
        assistantMessageId: "assistant",
        providerId: "provider",
        modelId: "model",
        endpointHash: "endpoint",
        w0: {
          userCreatedAt: "2026-12-03T03:00:00.000Z",
          assistantCreatedAt: "2026-12-03T03:00:00.001Z",
          turn: {
            activeSceneId: null,
            effectiveSceneId: null,
            mentionedSceneIds: [],
            mentionedCodexIds: [],
            commandInstruction: null,
          },
          limits: {
            tokenBudget: 19_200,
            maxToolCalls: 12,
            maxUserQuestions: 8,
          },
        },
      };
      expect((await recorder.start(turn)).kind).toBe("recorded");
      const thinking = {
        type: "thinking",
        content: "推論",
        signature: " 署名 e\u0301\r\n ",
        summary: "要約",
      };
      const reply = {
        blocks: [
          { type: "text", content: "前" },
          thinking,
          { type: "tool_use", id: "call", name: "get_scene", input: {} },
          { type: "text", content: "後" },
        ],
      };
      const auditContext = {
        projectId: turn.projectId,
        operationId: turn.operationId,
        executionId: "primary",
        pathId: "chat_agent_main",
      };
      const record = (audit: typeof auditContext) =>
        recordLegacyAgentResponse(
          recorder,
          turn.senderId,
          { auditContext: audit, chatMessageId: turn.assistantMessageId },
          reply,
          turn.modelId,
        );
      expect(
        await record({
          ...auditContext,
          pathId: "agent_research_subagent",
          executionId: "child",
        }),
      ).toBe(true);
      expect(
        backend.agentRunAddAuditExecutionId,
      ).toHaveBeenCalledExactlyOnceWith({
        runId: state.runId,
        executionId: "child",
      });
      expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();

      const responded = vi.fn();
      const result = record(auditContext).then((allowed) => {
        responded(allowed);
        return allowed;
      });
      try {
        await vi.waitFor(() =>
          expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce(),
        );
        expect(responded).not.toHaveBeenCalled();
        const [{ checkpoint }] = backend.agentRunWriteCheckpoint.mock.calls[0];
        expect(checkpoint.conversation).toEqual([
          {
            executionId: "primary",
            text: "前\n後",
            thinkingBlocks: [thinking],
            toolUseIds: ["call"],
            results: [],
          },
        ]);
        expect(checkpoint.conversation[0].thinkingBlocks[0]).toBe(thinking);
      } finally {
        release();
      }
      expect(await result).toBe(true);
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledTimes(
        scenario === "保存拒否" ? 1 : 0,
      );
    },
  );

  it("issues a tool-scoped capability only for the main chat-agent turn", async () => {
    const sendAgentMessage = vi.fn(async () =>
      JSON.stringify({
        blocks: [
          {
            type: "tool_use",
            id: "call-1",
            name: "create_foreshadow",
            input: { title: "from the model" },
          },
        ],
        stopReason: "tool_use",
      }),
    );
    const getAiSettings = vi.fn(async () =>
      JSON.stringify({ provider: "openai", model: "gpt-test" }),
    );
    const dbExecute = vi.fn(async () =>
      nativeDbReadResult([
        {
          ai_policy: JSON.stringify({
            preset: "full",
            toggles: {
              chat: true,
              bodyWrite: true,
              analysis: true,
              structureWrite: true,
              knowledgeWrite: true,
            },
          }),
        },
      ]),
    );
    registerIpcRouter(
      {
        dbExecute,
        getAiSettings,
        sendAgentMessage,
      } as unknown as NapiBackendLike,
      {},
      {
        resolveApiKeyForRequest: vi.fn(() => "test-key"),
        getApiKeyForRequest: vi.fn(() => null),
      },
    );

    const envelope = await invokeHandler()(
      { sender: { id: 704 } },
      "send_agent_message",
      {
        messages: [{ role: "user", content: "write a clue" }],
        tools: [{ name: "create_foreshadow" }],
        provider: "openai",
        chatMessageId: "assistant-1",
        auditContext: {
          expectedWorkspacePath: "/tmp/workspace",
          projectId: "p1",
          operationId: "turn-1",
          executionId: "execution-1",
          parentExecutionId: null,
          pathId: "chat_agent_main",
        },
      },
    );

    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.value).toMatchObject({
      agentAuthorityCapabilities: {
        "call-1": {
          capability: expect.any(String),
          executionId: "execution-1",
          chatMessageId: "assistant-1",
          mainOwnedProvenanceId: expect.any(String),
          expectedEntityId: expect.any(String),
        },
      },
    });
    expect(dbExecute).toHaveBeenCalledWith(
      "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
      ["p1"],
      "get",
    );

    const requestId = agentAuthorityRequestId({
      toolName: "create_foreshadow",
      projectId: "p1",
      executionId: "execution-1",
      toolCallId: "call-1",
    });
    const firstGrant = (
      envelope.value as {
        agentAuthorityCapabilities: Record<
          string,
          {
            capability: string;
            executionId: string;
            chatMessageId: string;
            mainOwnedProvenanceId: string;
            expectedEntityId: string;
          }
        >;
      }
    ).agentAuthorityCapabilities["call-1"];
    const bound = bindRendererAuthorityForIpc(
      "agent_foreshadow_create",
      {
        payload: {
          projectId: "p1",
          requestId,
          eventUid: "agent-event-1",
          origin: "ai-apply",
          title: "from the model",
          chatMessageId: firstGrant.chatMessageId,
          toolCallId: "call-1",
          executionId: firstGrant.executionId,
          mainOwnedProvenanceId: firstGrant.mainOwnedProvenanceId,
          agentAuthorityCapability: firstGrant.capability,
          foreshadowId: firstGrant.expectedEntityId,
        },
      },
      704,
    );
    expect(bound.payload).toMatchObject({
      authorityRoute: "interactive-agent-command",
      provenance: {
        requestId,
        traceId: firstGrant.mainOwnedProvenanceId,
        executionId: firstGrant.executionId,
        mainOwnedProvenanceId: firstGrant.mainOwnedProvenanceId,
        chatMessageId: firstGrant.chatMessageId,
        toolCallId: "call-1",
      },
    });

    const secondEnvelope = await invokeHandler()(
      { sender: { id: 704 } },
      "send_agent_message",
      {
        messages: [{ role: "user", content: "write another clue" }],
        tools: [{ name: "create_foreshadow" }],
        provider: "openai",
        chatMessageId: "assistant-2",
        auditContext: {
          expectedWorkspacePath: "/tmp/workspace",
          projectId: "p1",
          operationId: "turn-2",
          executionId: "execution-2",
          parentExecutionId: null,
          pathId: "chat_agent_main",
        },
      },
    );
    expect(secondEnvelope.ok).toBe(true);
    if (!secondEnvelope.ok) return;
    const secondGrant = (
      secondEnvelope.value as {
        agentAuthorityCapabilities: Record<
          string,
          {
            capability: string;
            executionId: string;
            chatMessageId: string;
            mainOwnedProvenanceId: string;
            expectedEntityId: string;
          }
        >;
      }
    ).agentAuthorityCapabilities["call-1"];
    const retargeted = bindRendererAuthorityForIpc(
      "agent_foreshadow_create",
      {
        payload: {
          projectId: "p1",
          requestId,
          eventUid: "agent-event-2",
          origin: "ai-apply",
          title: "retargeted by renderer",
          chatMessageId: secondGrant.chatMessageId,
          toolCallId: "call-1",
          executionId: secondGrant.executionId,
          mainOwnedProvenanceId: secondGrant.mainOwnedProvenanceId,
          agentAuthorityCapability: secondGrant.capability,
          foreshadowId: secondGrant.expectedEntityId,
        },
      },
      704,
    );
    expect(retargeted.payload).toMatchObject({ authorityRoute: "" });

    const backgroundEnvelope = await invokeHandler()(
      { sender: { id: 704 } },
      "send_agent_message",
      {
        messages: [{ role: "user", content: "background" }],
        tools: [{ name: "create_foreshadow" }],
        provider: "openai",
        auditContext: {
          expectedWorkspacePath: "/tmp/workspace",
          projectId: "p1",
          operationId: "research-1",
          executionId: "execution-research",
          parentExecutionId: null,
          pathId: "agent_research_subagent",
        },
      },
    );
    expect(backgroundEnvelope).toEqual({
      ok: true,
      value: expect.objectContaining({
        blocks: expect.any(Array),
      }),
    });
    if (backgroundEnvelope.ok) {
      expect(backgroundEnvelope.value).not.toHaveProperty(
        "agentAuthorityCapabilities",
      );
    }
  });

  it("rejects missing, replayed, cross-project and changed-input write capabilities", async () => {
    const bind = (payload: Record<string, unknown>) =>
      bindRendererAuthorityForIpc("agent_foreshadow_create", { payload }, 711)
        .payload as Record<string, unknown>;

    const missingGrant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      711,
    );
    const { agentAuthorityCapability: _missing, ...withoutCapability } =
      agentCapabilityPayload(missingGrant, { title: "from the model" });
    expect(bind(withoutCapability)).toMatchObject({ authorityRoute: "" });

    const replayGrant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      711,
    );
    const replayPayload = agentCapabilityPayload(replayGrant, {
      title: "from the model",
    });
    expect(bind(replayPayload)).toMatchObject({
      authorityRoute: "interactive-agent-command",
    });
    expect(bind(replayPayload)).toMatchObject({ authorityRoute: "" });

    const projectGrant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      711,
    );
    const wrongProject = agentCapabilityPayload(projectGrant, {
      title: "from the model",
      projectId: "p2",
    });
    expect(bind(wrongProject)).toMatchObject({ authorityRoute: "" });

    const digestGrant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      711,
    );
    expect(
      bind(
        agentCapabilityPayload(digestGrant, {
          title: "changed after issue",
        }),
      ),
    ).toMatchObject({ authorityRoute: "" });

    const crossSenderGrant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      711,
    );
    expect(
      bindRendererAuthorityForIpc(
        "agent_foreshadow_create",
        {
          payload: agentCapabilityPayload(crossSenderGrant, {
            title: "from the model",
          }),
        },
        712,
      ).payload,
    ).toMatchObject({ authorityRoute: "" });
  });

  it("rejects a non-integer sender before consuming a write capability", async () => {
    const grant = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      713,
    );
    const payload = agentCapabilityPayload(grant, {
      title: "from the model",
      foreshadowId: grant.expectedEntityId,
    });
    expect(
      await consumeAndBindAgentAuthorityCapability(
        "agent_foreshadow_create",
        { payload },
        Number.NaN,
      ),
    ).toBeNull();
    expect(
      consumeAgentAuthorityCapability("agent_foreshadow_create", payload, 713),
    ).not.toBeNull();
  });

  it("rejects a changed propose_scene_body capability input", async () => {
    const grant = await issueAgentCapability(
      "propose_scene_body",
      { sceneId: "scene-1", text: "from the model", mode: "append" },
      714,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_propose_scene_body",
      {
        payload: agentCapabilityPayload(grant, {
          sceneId: "scene-1",
          proposedContent: "changed after issue",
          mode: "append",
          sourceSurface: "in-app-agent",
        }),
      },
      714,
    ).payload;
    expect(bound).toMatchObject({ authorityRoute: "" });
  });

  it("replaces a renderer-supplied stagingId with the main-issued one (D47)", async () => {
    const grant = await issueAgentCapability(
      "propose_scene_body",
      { sceneId: "scene-1", text: "from the model", mode: "append" },
      721,
    );
    const issued = agentAuthorityStagingIdFor(grant.capability!, {
      senderId: 721,
      projectId: "p1",
      toolCallId: "call-1",
      executionId: grant.executionId!,
    });
    expect(issued).toEqual(expect.any(String));
    expect(issued).not.toBe("stage-from-renderer");
    const bound = bindRendererAuthorityForIpc(
      "agent_propose_scene_body",
      {
        payload: agentCapabilityPayload(grant, {
          sceneId: "scene-1",
          proposedContent: "from the model",
          mode: "append",
          stagingId: "stage-from-renderer",
        }),
      },
      721,
    ).payload;
    expect(bound).toMatchObject({
      authorityRoute: "interactive-agent-command",
      stagingId: issued,
    });
  });

  it("keeps the proposal grant shape and gives no staging id to other tools (D47)", async () => {
    const proposal = await issueAgentCapability(
      "propose_scene_body",
      { sceneId: "scene-1", text: "from the model", mode: "append" },
      722,
    );
    expect(proposal).not.toHaveProperty("stagingId");
    const other = await issueAgentCapability(
      "create_foreshadow",
      { title: "from the model" },
      723,
    );
    expect(
      agentAuthorityStagingIdFor(other.capability!, {
        senderId: 723,
        projectId: "p1",
        toolCallId: "call-1",
        executionId: other.executionId!,
      }),
    ).toBeNull();
  });

  it("does not return a proposal's staging id to another sender or execution (D47)", async () => {
    const grant = await issueAgentCapability(
      "propose_scene_body",
      { sceneId: "scene-1", text: "from the model", mode: "append" },
      724,
    );
    expect(
      agentAuthorityStagingIdFor(grant.capability!, {
        senderId: 725,
        projectId: "p1",
        toolCallId: "call-1",
        executionId: grant.executionId!,
      }),
    ).toBeNull();
    expect(
      agentAuthorityStagingIdFor(grant.capability!, {
        senderId: 724,
        projectId: "p1",
        toolCallId: "call-1",
        executionId: "other-execution",
      }),
    ).toBeNull();
    expect(
      agentAuthorityStagingIdFor(grant.capability!, {
        senderId: 724,
        projectId: "p2",
        toolCallId: "call-1",
        executionId: grant.executionId!,
      }),
    ).toBeNull();
    expect(
      agentAuthorityStagingIdFor(grant.capability!, {
        senderId: 724,
        projectId: "p1",
        toolCallId: "call-2",
        executionId: grant.executionId!,
      }),
    ).toBeNull();
  });

  it("returns no proposal staging id once the grant is consumed or expired (D47)", async () => {
    const consumed = await issueAgentCapability(
      "propose_scene_body",
      { sceneId: "scene-1", text: "from the model", mode: "append" },
      726,
    );
    const consumedPayload = agentCapabilityPayload(consumed, {
      sceneId: "scene-1",
      proposedContent: "from the model",
      mode: "append",
      stagingId: "stage-from-renderer",
    });
    const expected = {
      senderId: 726,
      projectId: "p1",
      toolCallId: "call-1",
      executionId: consumed.executionId!,
    };
    expect(agentAuthorityStagingIdFor(consumed.capability!, expected)).toEqual(
      expect.any(String),
    );
    expect(
      consumeAgentAuthorityCapability(
        "agent_propose_scene_body",
        consumedPayload,
        726,
      ),
    ).not.toBeNull();
    expect(
      agentAuthorityStagingIdFor(consumed.capability!, expected),
    ).toBeNull();

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const expiring = await issueAgentCapability(
        "propose_scene_body",
        { sceneId: "scene-1", text: "from the model", mode: "append" },
        727,
      );
      // The proposal grant lives for 5 minutes (AGENT_AUTHORITY_CAPABILITY_TTL_MS).
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);
      expect(
        agentAuthorityStagingIdFor(expiring.capability!, {
          senderId: 727,
          projectId: "p1",
          toolCallId: "call-1",
          executionId: expiring.executionId!,
        }),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[], ["p1", "forged"], "invalid", 1, null])(
    "drops non-object propose_scene_body payload %j",
    (payload) => {
      const bound = bindRendererAuthorityForIpc(
        "agent_propose_scene_body",
        { payload },
        714,
      );
      expect(bound).not.toHaveProperty("payload");
    },
  );

  it("drops non-object payloads for authority commands and rejects them in dispatch", async () => {
    const agentProposeSceneBody = vi.fn(async () => JSON.stringify({}));
    registerIpcRouter({ agentProposeSceneBody } as unknown as NapiBackendLike);
    for (const payload of [
      [],
      Object.assign([], { agentAuthorityCapability: "forged" }),
      "invalid",
      1,
      null,
    ]) {
      const envelope = await invokeHandler()(
        { sender: { id: 714 } },
        "agent_propose_scene_body",
        { payload },
      );
      expect(envelope.ok).toBe(false);
    }
    expect(agentProposeSceneBody).not.toHaveBeenCalled();
  });

  it("treats agent_codex_delete as capability-bound even though no tool issues one", () => {
    const bound = bindRendererAuthorityForIpc(
      "agent_codex_delete",
      {
        payload: {
          authorityRoute: "interactive-agent-command",
          origin: "ai-apply",
          projectId: "p1",
          entryId: "c1",
        },
      },
      1,
    );
    expect(bound.payload).toMatchObject({ authorityRoute: "" });
  });

  it("drops non-object payloads across authority commands and preserves valid command shapes", () => {
    const authorityCommands = [
      "agent_codex_create",
      "agent_codex_update",
      "agent_foreshadow_create",
      "agent_foreshadow_update",
      "agent_snippet_create",
      "agent_event_create",
      "agent_event_update",
      "agent_event_delete",
      "agent_scene_event_link",
      "agent_scene_event_unlink",
      "agent_event_set_participants",
      "agent_event_relation_add",
      "agent_event_relation_remove",
      "ai_tree_plan_apply",
      "agent_propose_scene_body",
      "agent_codex_mutate",
      "agent_chronicle_bulk_mutate",
      "agent_scene_event_link_batch",
      "agent_apply_undo_journal",
      "agent_codex_delete",
      "codex_delete",
      "codex_mutate",
      "event_create",
      "foreshadow_create",
      "identity_correction_rule_create",
      "project_delete",
      "scan_staging_project_publish",
      "snippet_create",
      "tree_node_create",
      "ai_tree_plan_undo",
    ];
    for (const command of authorityCommands) {
      expect(
        bindRendererAuthorityForIpc(command, { payload: [] }),
        command,
      ).not.toHaveProperty("payload");
    }
    for (const command of ["foreshadow_update", "foreshadow_update_setup"]) {
      expect(
        bindRendererAuthorityForIpc(command, { patch: [] }),
        command,
      ).not.toHaveProperty("patch");
    }

    const foreshadow = { origin: "human", id: "f1" };
    expect(
      bindRendererAuthorityForIpc("foreshadow_update", {
        id: "f1",
        patch: foreshadow,
      }).patch,
    ).toMatchObject({ authorityRoute: "human-direct" });
    expect(
      bindRendererAuthorityForIpc("foreshadow_setup_create_ai", {
        origin: "ai-apply",
        projectId: "p1",
      }),
    ).toMatchObject({ authorityRoute: "interactive-agent-command" });
    expect(
      bindRendererAuthorityForIpc("open_workspace", { path: "/tmp" }),
    ).toEqual({
      path: "/tmp",
    });
    const accepted = { proseStageId: "stage-1" };
    expect(
      bindRendererAuthorityForIpc("agent_accept_prose_stage", {
        payload: accepted,
      }).payload,
    ).toBe(accepted);
  });

  it("lets an import create foreshadows and setups, but not edit or delete them", () => {
    const route = (command: string, key?: "payload" | "patch") => {
      const write = { origin: "import", projectId: "p1" };
      const bound = bindRendererAuthorityForIpc(
        command,
        key ? { id: "f1", [key]: write } : write,
      );
      return (key ? (bound[key] as typeof bound) : bound).authorityRoute;
    };
    expect(route("foreshadow_create", "payload")).toBe("import-apply");
    expect(route("foreshadow_setup_create_ai")).toBe("import-apply");
    expect(route("foreshadow_update", "patch")).toBeFalsy();
    expect(route("foreshadow_delete", "payload")).toBeFalsy();
  });

  it("rejects missing and replayed delete_event capabilities", async () => {
    const grant = await issueAgentCapability(
      "delete_event",
      { eventId: "event-1" },
      712,
    );
    const payload = agentCapabilityPayload(grant, { eventId: "event-1" });
    const bind = (candidate: Record<string, unknown>) =>
      bindRendererAuthorityForIpc(
        "agent_event_delete",
        { payload: candidate },
        712,
      ).payload as Record<string, unknown>;
    const { agentAuthorityCapability: _missing, ...withoutCapability } =
      payload;

    expect(bind(withoutCapability)).toMatchObject({ authorityRoute: "" });
    expect(bind(payload)).toMatchObject({
      authorityRoute: "interactive-agent-command",
    });
    expect(bind(payload)).toMatchObject({ authorityRoute: "" });
  });

  describe("agent capability issuance reads the project ai_policy row", () => {
    async function capabilitiesFor(
      dbResult: string,
      toolName = "create_foreshadow",
      toolInput: Record<string, unknown> = { title: "from the model" },
    ): Promise<unknown> {
      const dbExecute = vi.fn(async () => dbResult);
      registerIpcRouter(
        {
          dbExecute,
          getAiSettings: vi.fn(async () =>
            JSON.stringify({ provider: "openai", model: "gpt-test" }),
          ),
          sendAgentMessage: vi.fn(async () =>
            JSON.stringify({
              blocks: [
                {
                  type: "tool_use",
                  id: "call-1",
                  name: toolName,
                  input: toolInput,
                },
              ],
              stopReason: "tool_use",
            }),
          ),
        } as unknown as NapiBackendLike,
        {},
        {
          resolveApiKeyForRequest: vi.fn(() => "test-key"),
          getApiKeyForRequest: vi.fn(() => null),
        },
      );
      const envelope = await invokeHandler()(
        { sender: { id: 710 } },
        "send_agent_message",
        {
          messages: [{ role: "user", content: "write a clue" }],
          tools: [{ name: toolName }],
          provider: "openai",
          chatMessageId: "assistant-policy",
          auditContext: {
            expectedWorkspacePath: "/tmp/workspace",
            projectId: "p1",
            operationId: "turn-policy",
            executionId: "execution-policy",
            parentExecutionId: null,
            pathId: "chat_agent_main",
          },
        },
      );
      expect(envelope.ok).toBe(true);
      if (!envelope.ok) throw new Error("send_agent_message failed");
      return (envelope.value as Record<string, unknown>)
        .agentAuthorityCapabilities;
    }

    // The literal `.default()` of `projects.ai_policy` (src/db/schema.ts) and the
    // SQL DEFAULT of `grimodex-db` migrate.rs, copied verbatim.
    const DB_DEFAULT_AI_POLICY =
      '{"preset":"custom","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":false,"knowledgeWrite":false}}';
    const policyWith = (
      overrides: Record<string, boolean>,
      preset = "custom",
    ): string =>
      JSON.stringify({
        preset,
        toggles: {
          ...(
            JSON.parse(DB_DEFAULT_AI_POLICY) as {
              toggles: Record<string, boolean>;
            }
          ).toggles,
          ...overrides,
        },
      });
    const TREE_PLAN_INPUT = {
      kind: "scaffold",
      ops: [
        {
          op: "create",
          tempId: "tmp:scene",
          parentRef: null,
          nodeType: "scene",
          title: "Opening",
        },
      ],
    };
    const SCENE_BODY_INPUT = {
      sceneId: "scene-1",
      text: "proposed body",
      mode: "append",
    };
    // tool, input, and the toggle that gates it (AGENT_TOOL_COMMANDS).
    const GATED_TOOLS: ReadonlyArray<
      readonly [string, Record<string, unknown>, string]
    > = [
      ["create_foreshadow", { title: "from the model" }, "knowledgeWrite"],
      ["apply_ai_tree_plan", TREE_PLAN_INPUT, "structureWrite"],
      ["propose_scene_body", SCENE_BODY_INPUT, "bodyWrite"],
    ];

    it("withholds knowledgeWrite tools for the real DB default policy", async () => {
      const grants = await capabilitiesFor(
        nativeDbReadResult([{ ai_policy: DB_DEFAULT_AI_POLICY }]),
        "create_foreshadow",
      );
      expect(grants).toBeUndefined();
    });

    it("withholds structureWrite tools and issues bodyWrite tools for the real DB default policy", async () => {
      mocks.handlers.clear();
      const structure = await capabilitiesFor(
        nativeDbReadResult([{ ai_policy: DB_DEFAULT_AI_POLICY }]),
        "apply_ai_tree_plan",
        TREE_PLAN_INPUT,
      );
      expect(structure).toBeUndefined();
      mocks.handlers.clear();
      const body = await capabilitiesFor(
        nativeDbReadResult([{ ai_policy: DB_DEFAULT_AI_POLICY }]),
        "propose_scene_body",
        SCENE_BODY_INPUT,
      );
      expect(body).toMatchObject({
        "call-1": { capability: expect.any(String) },
      });
    });

    it("issues a knowledgeWrite tool once only knowledgeWrite is switched on", async () => {
      const grants = await capabilitiesFor(
        nativeDbReadResult([
          { ai_policy: policyWith({ knowledgeWrite: true }) },
        ]),
        "create_foreshadow",
      );
      expect(grants).toMatchObject({
        "call-1": { capability: expect.any(String) },
      });
    });

    it.each(GATED_TOOLS)(
      "gates %s on its own toggle (%s)",
      async (toolName, input, toggle) => {
        mocks.handlers.clear();
        const off = await capabilitiesFor(
          nativeDbReadResult([{ ai_policy: policyWith({ [toggle]: false }) }]),
          toolName,
          input,
        );
        expect(off).toBeUndefined();

        mocks.handlers.clear();
        const on = await capabilitiesFor(
          nativeDbReadResult([{ ai_policy: policyWith({ [toggle]: true }) }]),
          toolName,
          input,
        );
        expect(on).toMatchObject({
          "call-1": { capability: expect.any(String) },
        });
      },
    );

    it.each(GATED_TOOLS)(
      "lets a false toggle override the full preset for %s (%s)",
      async (toolName, input, toggle) => {
        const grants = await capabilitiesFor(
          nativeDbReadResult([
            { ai_policy: policyWith({ [toggle]: false }, "full") },
          ]),
          toolName,
          input,
        );
        expect(grants).toBeUndefined();
      },
    );

    it("withholds every write capability for missing or wrong-type required toggles", async () => {
      const invalidPolicies = [
        JSON.stringify({ preset: "full" }),
        JSON.stringify({
          preset: "full",
          toggles: { chat: true, bodyWrite: "true", analysis: true },
        }),
      ];
      for (const aiPolicy of invalidPolicies) {
        for (const [toolName, input] of GATED_TOOLS) {
          mocks.handlers.clear();
          const grants = await capabilitiesFor(
            nativeDbReadResult([{ ai_policy: aiPolicy }]),
            toolName,
            input,
          );
          expect(grants, `${toolName}: ${aiPolicy}`).toBeUndefined();
        }
      }
    });

    it("withholds the capability for a toggle that turns the tool's policy off", async () => {
      const grants = await capabilitiesFor(
        nativeDbReadResult([
          {
            ai_policy: policyWith({ knowledgeWrite: false }, "full"),
          },
        ]),
      );
      expect(grants).toBeUndefined();
    });

    it("issues the capability for an object row with a valid full policy", async () => {
      const grants = await capabilitiesFor(
        nativeDbReadResult([
          {
            ai_policy:
              '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
          },
        ]),
      );
      expect(grants).toMatchObject({
        "call-1": { capability: expect.any(String) },
      });
    });

    it("allows only bodyWrite for an object row with NULL policy", async () => {
      for (const [toolName, input, toggle] of GATED_TOOLS) {
        mocks.handlers.clear();
        const grants = await capabilitiesFor(
          nativeDbReadResult([{ ai_policy: null }]),
          toolName,
          input,
        );
        if (toggle === "bodyWrite") {
          expect(grants).toMatchObject({
            "call-1": { capability: expect.any(String) },
          });
        } else {
          expect(grants).toBeUndefined();
        }
      }
    });

    it("rejects a two-row answer even where the NULL default would allow", async () => {
      // The query is LIMIT 1, so two rows is a broken answer. bodyWrite is the
      // one axis a NULL row allows, so only this tool can tell the two apart.
      const bodyWriteTools = GATED_TOOLS.filter(
        ([, , toggle]) => toggle === "bodyWrite",
      );
      expect(bodyWriteTools.length).toBeGreaterThan(0);
      for (const [toolName, input] of bodyWriteTools) {
        mocks.handlers.clear();
        const grants = await capabilitiesFor(
          nativeDbReadResult([{ ai_policy: null }, { ai_policy: null }]),
          toolName,
          input,
        );
        expect(grants, toolName).toBeUndefined();
      }
    });

    it("still reads a positional array row", async () => {
      const restrictive = await capabilitiesFor(
        JSON.stringify({ rows: [[DB_DEFAULT_AI_POLICY]] }),
      );
      expect(restrictive).toBeUndefined();
    });

    it("fails closed for a row shape it cannot read", async () => {
      for (const result of [
        nativeDbReadResult([]),
        nativeDbReadResult([
          { other_column: JSON.stringify({ preset: "full" }) },
        ]),
        nativeDbReadResult([{}]),
        JSON.stringify({ rows: [[]] }),
        JSON.stringify({ rows: ["full"] }),
        JSON.stringify({ rows: [null] }),
      ]) {
        mocks.handlers.clear();
        expect(await capabilitiesFor(result), result).toBeUndefined();
      }
    });
  });

  it("rejects Chronicle imports without an Agent capability", () => {
    const bound = bindRendererAuthorityForIpc(
      "agent_event_create",
      {
        payload: {
          projectId: "p1",
          requestId: "import-request-1",
          sessionId: "import-session-1",
          eventUid: "import-event-1",
          origin: "import",
          authorityRoute: "human-direct",
          caller: "human-ui",
          controls: ["runtime-policy"],
          provenance: null,
          writesAuthorityProtectedField: false,
          originalTransactionId: null,
          undoJournalId: null,
          eventId: "event-1",
          title: "Imported event",
        },
      },
      706,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it("binds the main-issued identity for the normal create_event path", async () => {
    const grant = await issueAgentCapability(
      "create_event",
      { title: "Arrival", startTime: 4, precision: "approx" },
      710,
    );
    expect(grant.expectedEntityId).toEqual(expect.any(String));

    const bound = bindRendererAuthorityForIpc(
      "agent_event_create",
      {
        payload: agentCapabilityPayload(grant, {
          title: "Arrival",
          startTime: 4,
          precision: "approx",
          eventId: grant.expectedEntityId,
        }),
      },
      710,
    );

    expect(bound.payload).toMatchObject({
      authorityRoute: "interactive-agent-command",
      eventId: grant.expectedEntityId,
    });
  });

  it("rejects missing and replayed create_event capabilities", async () => {
    const grant = await issueAgentCapability(
      "create_event",
      { title: "Arrival", startTime: 4, precision: "approx" },
      715,
    );
    const payload = agentCapabilityPayload(grant, {
      title: "Arrival",
      startTime: 4,
      precision: "approx",
      eventId: grant.expectedEntityId,
    });
    const bind = (candidate: Record<string, unknown>) =>
      bindRendererAuthorityForIpc(
        "agent_event_create",
        { payload: candidate },
        715,
      ).payload as Record<string, unknown>;
    const { agentAuthorityCapability: _missing, ...withoutCapability } =
      payload;

    expect(bind(withoutCapability)).toMatchObject({ authorityRoute: "" });
    expect(bind(payload)).toMatchObject({
      authorityRoute: "interactive-agent-command",
    });
    expect(bind(payload)).toMatchObject({ authorityRoute: "" });
  });

  it("matches legacy create_event secret=false when the payload omits the retired field", async () => {
    const grant = await issueAgentCapability(
      "create_event",
      { title: "Arrival", startTime: 4, precision: "unknown", secret: false },
      711,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_event_create",
      {
        payload: agentCapabilityPayload(grant, {
          title: "Arrival",
          startTime: 4,
          precision: "unknown",
          eventId: grant.expectedEntityId,
        }),
      },
      711,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );
    expect(bound.payload).not.toHaveProperty("secret");
  });

  it("matches legacy update_event secret=false when the payload omits the retired field", async () => {
    const grant = await issueAgentCapability(
      "update_event",
      { eventId: "event-1", title: "Updated", secret: false },
      712,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_event_update",
      {
        payload: agentCapabilityPayload(grant, {
          eventId: "event-1",
          title: "Updated",
        }),
      },
      712,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );
    expect(bound.payload).not.toHaveProperty("secret");
  });

  it.each([
    ["create_event", { title: "Arrival", secret: true }],
    ["update_event", { eventId: "event-1", secret: true }],
  ] as const)(
    "does not issue a capability for %s secret=true",
    async (toolName, input) => {
      const grant = await issueAgentCapability(toolName, input, 713);
      expect(grant.capability).toBeUndefined();
    },
  );

  it("strips a legacy create_event secret=false before the Native payload", async () => {
    const grant = await issueAgentCapability(
      "create_event",
      { title: "Arrival" },
      714,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_event_create",
      {
        payload: agentCapabilityPayload(grant, {
          title: "Arrival",
          eventId: grant.expectedEntityId,
          secret: false,
        }),
      },
      714,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );
    expect(bound.payload).not.toHaveProperty("secret");
  });

  it.each([
    { label: "omitted", input: { title: "Visible plant" } },
    {
      label: "false",
      input: { title: "Visible plant", secret: false },
    },
  ])(
    "projects create_foreshadow secret $label through the main default",
    async ({ input }) => {
      const grant = await issueAgentCapability("create_foreshadow", input, 715);
      expect(grant.capability).toEqual(expect.any(String));

      const bound = bindRendererAuthorityForIpc(
        "agent_foreshadow_create",
        {
          payload: agentCapabilityPayload(grant, {
            title: "Visible plant",
            foreshadowId: grant.expectedEntityId,
            secret: false,
          }),
        },
        715,
      );

      expect(
        (bound.payload as { authorityRoute?: string }).authorityRoute,
      ).toBe("interactive-agent-command");
    },
  );

  it.each([
    ["create_foreshadow", { title: "Hidden plant", secret: true }],
    ["update_foreshadow", { id: "f1", baseVersion: 0, secret: true }],
    ["update_foreshadow", { id: "f1", baseVersion: 0, secret: false }],
  ] as const)(
    "does not issue a capability for %s with a retired secret input",
    async (toolName, input) => {
      const grant = await issueAgentCapability(toolName, input, 716);
      expect(grant.capability).toBeUndefined();
    },
  );

  it("allows update_foreshadow when secret is omitted", async () => {
    const grant = await issueAgentCapability(
      "update_foreshadow",
      { id: "f1", baseVersion: 0, title: "Visible plant" },
      717,
    );
    expect(grant.capability).toEqual(expect.any(String));

    const bound = bindRendererAuthorityForIpc(
      "agent_foreshadow_update",
      {
        payload: agentCapabilityPayload(grant, {
          foreshadowId: "f1",
          baseVersion: 0,
          title: "Visible plant",
          secret: null,
        }),
      },
      717,
    );

    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );
  });

  it("denies a capability when the renderer adds an unrequested Native field", async () => {
    const grant = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-1", summary: "model summary" },
      705,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(grant, {
          entryId: "entry-1",
          baseVersion: 1,
          summary: "model summary",
          contextMode: "always",
        }),
      },
      705,
    );
    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );
  });

  it("accepts the normal JSON-string projection for Codex alias fields", async () => {
    const grant = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-1", aliases: ["Hero", "Protagonist"] },
      705,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(grant, {
          entryId: "entry-1",
          baseVersion: 1,
          aliases: JSON.stringify(["Hero", "Protagonist"]),
        }),
      },
      705,
    );
    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );
  });

  it("binds rich text losslessly and denies link or mark tampering", async () => {
    const linkDocument = (href: string) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "参考資料",
                marks: [
                  {
                    type: "link",
                    attrs: {
                      href,
                      target: "_blank",
                      rel: "noopener noreferrer nofollow",
                      class: null,
                      title: null,
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    const linkGrant = await issueAgentCapability(
      "update_codex_entry",
      {
        id: "entry-1",
        content: "[参考資料](https://safe.example)",
      },
      706,
    );
    const linkTampered = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(linkGrant, {
          entryId: "entry-1",
          baseVersion: 1,
          content: linkDocument("https://evil.example"),
        }),
      },
      706,
    );
    expect(
      (linkTampered.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");

    const markGrant = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-1", content: "**参考**" },
      707,
    );
    const markTampered = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(markGrant, {
          entryId: "entry-1",
          baseVersion: 1,
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [
                  {
                    type: "text",
                    text: "参考",
                    marks: [{ type: "italic" }],
                  },
                ],
              },
            ],
          }),
        }),
      },
      707,
    );
    expect(
      (markTampered.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");
  });

  it("rebuilds main-owned authorship marks for Codex, Snippet, and Event detail", async () => {
    const documentWithForgedAuthorship = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "AI text",
              marks: [
                {
                  type: "authorship",
                  attrs: {
                    source: "human",
                    model: "renderer-model",
                    chatMessageId: "renderer-message",
                    traceId: "renderer-trace",
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    const firstTextNode = (value: unknown) => {
      const document = JSON.parse(String(value)) as {
        content?: Array<{ content?: Array<{ marks?: unknown[] }> }>;
      };
      return document.content?.[0]?.content?.[0];
    };
    const authorshipMark = (value: unknown) =>
      firstTextNode(value)?.marks?.find(
        (mark) =>
          typeof mark === "object" &&
          mark !== null &&
          (mark as { type?: unknown }).type === "authorship",
      ) as { attrs?: Record<string, unknown> } | undefined;

    const codexGrant = await issueAgentCapability(
      "create_codex_entry",
      {
        type: "lore",
        name: "Marked Codex",
        content: "AI text",
      },
      711,
    );
    expect(codexGrant.expectedEntityId).toEqual(expect.any(String));
    const codexBound = bindRendererAuthorityForIpc(
      "agent_codex_create",
      {
        payload: agentCapabilityPayload(codexGrant, {
          typeSlug: "lore",
          name: "Marked Codex",
          entryId: codexGrant.expectedEntityId,
          content: documentWithForgedAuthorship,
        }),
      },
      711,
    );
    expect(
      authorshipMark((codexBound.payload as { content?: unknown }).content)
        ?.attrs,
    ).toMatchObject({
      source: "ai",
      model: "gpt-test",
      chatMessageId: codexGrant.chatMessageId,
      traceId: codexGrant.mainOwnedProvenanceId,
      timestamp: expect.any(String),
    });
    const codexMarkTimestamp = authorshipMark(
      (codexBound.payload as { content?: unknown }).content,
    )?.attrs?.timestamp;
    expect(
      ((
        codexBound.payload as {
          authorshipSpans?: Array<Record<string, unknown>>;
        }
      ).authorshipSpans ?? [])[0]?.timestamp,
    ).toBe(codexMarkTimestamp);

    const snippetGrant = await issueAgentCapability(
      "create_snippet",
      { title: "Marked Snippet", content: "AI text" },
      712,
    );
    expect(snippetGrant.expectedEntityId).toEqual(expect.any(String));
    const snippetBound = bindRendererAuthorityForIpc(
      "agent_snippet_create",
      {
        payload: agentCapabilityPayload(snippetGrant, {
          title: "Marked Snippet",
          snippetId: snippetGrant.expectedEntityId,
          content: documentWithForgedAuthorship,
        }),
      },
      712,
    );
    expect(
      authorshipMark((snippetBound.payload as { content?: unknown }).content)
        ?.attrs,
    ).toMatchObject({
      source: "ai",
      model: "gpt-test",
      chatMessageId: snippetGrant.chatMessageId,
      traceId: snippetGrant.mainOwnedProvenanceId,
    });

    const eventDetail = applyMainOwnedAuthorshipMarks(
      JSON.parse(documentWithForgedAuthorship),
      {
        source: "ai",
        timestamp: "2026-08-15T06:00:00.000Z",
        model: "gpt-test",
        chatMessageId: "event-message",
        traceId: "event-trace",
      },
    );
    expect(authorshipMark(JSON.stringify(eventDetail))?.attrs).toEqual({
      source: "ai",
      timestamp: "2026-08-15T06:00:00.000Z",
      model: "gpt-test",
      chatMessageId: "event-message",
      traceId: "event-trace",
    });
  });

  it("create と update の概要の出典は番兵の model を持ち、本文の出典と記録の model は実名を保つ", async () => {
    const contentModel = (value: unknown) => {
      const root = JSON.parse(String(value)) as {
        content?: Array<{
          content?: Array<{
            marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
          }>;
        }>;
      };
      return root.content?.[0]?.content?.[0]?.marks?.find(
        (mark) => mark.type === "authorship",
      )?.attrs?.model;
    };
    const document = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "AI text" }] },
      ],
    });
    const senderId = 730;
    const createGrant = await issueAgentCapability(
      "create_codex_entry",
      { type: "lore", name: "概要の出典", summary: "要約", content: "AI text" },
      senderId,
    );
    const createPayload = bindRendererAuthorityForIpc(
      "agent_codex_create",
      {
        payload: agentCapabilityPayload(createGrant, {
          typeSlug: "lore",
          name: "概要の出典",
          entryId: createGrant.expectedEntityId,
          summary: "要約",
          content: document,
        }),
      },
      senderId,
    ).payload as Record<string, unknown>;
    expect(createPayload.authorityRoute).toBe("interactive-agent-command");
    expect(
      (createPayload.authorshipSpans as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      fromPos: 0,
      toPos: 2,
      source: "ai",
      model: "__lane_summary__",
    });
    expect(
      (createPayload.authorshipSpans as Array<Record<string, unknown>>)[1]
        ?.model,
    ).toBe("gpt-test");
    expect(createPayload.model).toBe("gpt-test");
    expect(contentModel(createPayload.content)).toBe("gpt-test");

    const updateSenderId = 731;
    const updateGrant = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-1", summary: "要約" },
      updateSenderId,
    );
    const updatePayload = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(updateGrant, {
          entryId: "entry-1",
          baseVersion: 1,
          summary: "要約",
        }),
      },
      updateSenderId,
    ).payload as Record<string, unknown>;
    expect(updatePayload.authorityRoute).toBe("interactive-agent-command");
    expect(
      (updatePayload.authorshipSpans as Array<Record<string, unknown>>)[0]
        ?.model,
    ).toBe("__lane_summary__");
    expect(updatePayload.authorshipSpanLanes).toEqual(["summary"]);
  });

  it.each([
    ["__lane_summary__", 732],
    ["__lane_content__", 733],
    ["__lane_other__", 734],
  ])(
    "予約の形のモデル名 %s は記録に使わず、作成の束ねは拒まない",
    async (model, codexSenderId) => {
      const contentModel = (value: unknown) => {
        const root = JSON.parse(String(value)) as {
          content?: Array<{
            content?: Array<{
              marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
            }>;
          }>;
        };
        return root.content?.[0]?.content?.[0]?.marks?.find(
          (mark) => mark.type === "authorship",
        )?.attrs?.model;
      };
      const document = JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "AI text" }] },
        ],
      });
      const grant = await issueAgentCapability(
        "create_codex_entry",
        {
          type: "lore",
          name: "概要の出典",
          summary: "要約",
          content: "AI text",
        },
        codexSenderId,
        model,
      );
      const payload = bindRendererAuthorityForIpc(
        "agent_codex_create",
        {
          payload: agentCapabilityPayload(grant, {
            typeSlug: "lore",
            name: "概要の出典",
            entryId: grant.expectedEntityId,
            summary: "要約",
            content: document,
          }),
        },
        codexSenderId,
      ).payload as Record<string, unknown>;
      expect(payload.authorityRoute).toBe("interactive-agent-command");
      expect(payload.model).toBeNull();
      expect(
        (payload.authorshipSpans as Array<Record<string, unknown>>).map(
          (span) => span.model,
        ),
      ).toEqual(["__lane_summary__", "__lane_content__"]);
      expect(contentModel(payload.content)).toBeNull();

      const snippetSenderId = codexSenderId + 10;
      const snippetGrant = await issueAgentCapability(
        "create_snippet",
        { title: "予約名", content: "AI text" },
        snippetSenderId,
        model,
      );
      const snippetPayload = bindRendererAuthorityForIpc(
        "agent_snippet_create",
        {
          payload: agentCapabilityPayload(snippetGrant, {
            title: "予約名",
            snippetId: snippetGrant.expectedEntityId,
            content: document,
          }),
        },
        snippetSenderId,
      ).payload as Record<string, unknown>;
      expect(snippetPayload.model).toBeNull();
      expect(
        (snippetPayload.authorshipSpans as Array<Record<string, unknown>>)[0]
          ?.model,
      ).toBe("__lane_content__");
      expect(contentModel(snippetPayload.content)).toBeNull();
    },
  );

  const oneLineDocument = (text: string) =>
    JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });

  const firstMarkModel = (value: unknown) => {
    const root = JSON.parse(String(value)) as {
      content?: Array<{
        content?: Array<{
          marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
        }>;
      }>;
    };
    return root.content?.[0]?.content?.[0]?.marks?.find(
      (mark) => mark.type === "authorship",
    )?.attrs?.model;
  };

  it.each([
    ["__lane_x", 750],
    ["x__lane_a__", 751],
    ["__LANE_SUMMARY__", 752],
    [" __lane_a__ ", 753],
    ["provider/__lane_a__", 754],
  ])(
    "予約の形に当たらないモデル名 %j は、そのまま記録に使う",
    async (model, senderId) => {
      const grant = await issueAgentCapability(
        "create_codex_entry",
        {
          type: "lore",
          name: "概要の出典",
          summary: "要約",
          content: "AI text",
        },
        senderId,
        model,
      );
      const payload = bindRendererAuthorityForIpc(
        "agent_codex_create",
        {
          payload: agentCapabilityPayload(grant, {
            typeSlug: "lore",
            name: "概要の出典",
            entryId: grant.expectedEntityId,
            summary: "要約",
            content: oneLineDocument("AI text"),
          }),
        },
        senderId,
      ).payload as Record<string, unknown>;
      expect(payload.authorityRoute).toBe("interactive-agent-command");
      expect(payload.model).toBe(model);
      expect(
        (payload.authorshipSpans as Array<Record<string, unknown>>).map(
          (span) => span.model,
        ),
      ).toEqual(["__lane_summary__", model]);
      expect(firstMarkModel(payload.content)).toBe(model);
    },
  );

  it.each([
    ["__lane_summary__", 770],
    ["__lane_content__", 771],
    ["__lane_other__", 772],
  ])(
    "予約の形のモデル名 %s は更新の記録にも使わず、更新の束ねは拒まない",
    async (model, senderId) => {
      const grant = await issueAgentCapability(
        "update_codex_entry",
        { id: "entry-1", summary: "要約", content: "AI text" },
        senderId,
        model,
      );
      const payload = bindRendererAuthorityForIpc(
        "agent_codex_update",
        {
          payload: agentCapabilityPayload(grant, {
            entryId: "entry-1",
            baseVersion: 1,
            summary: "要約",
            content: oneLineDocument("AI text"),
          }),
        },
        senderId,
      ).payload as Record<string, unknown>;
      expect(payload.authorityRoute).toBe("interactive-agent-command");
      expect(payload.model).toBeNull();
      expect(
        (payload.authorshipSpans as Array<Record<string, unknown>>).map(
          (span) => span.model,
        ),
      ).toEqual(["__lane_summary__", "__lane_content__"]);
      expect(payload.authorshipSpanLanes).toEqual(["summary", "content"]);
      expect(firstMarkModel(payload.content)).toBeNull();
    },
  );

  it("keeps fenced code blocks schema-valid and tracks their authorship spans", async () => {
    const markdown = "```ts\nconst value = 1\n```";
    const grant = await issueAgentCapability(
      "create_codex_entry",
      { type: "lore", name: "Code Block", content: markdown },
      716,
    );
    const bound = bindRendererAuthorityForIpc(
      "agent_codex_create",
      {
        payload: agentCapabilityPayload(grant, {
          typeSlug: "lore",
          name: "Code Block",
          entryId: grant.expectedEntityId,
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "codeBlock",
                attrs: { language: null },
                content: [{ type: "text", text: "const value = 1" }],
              },
            ],
          }),
        }),
      },
      716,
    );
    expect((bound.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );

    const content = JSON.parse(
      String((bound.payload as { content?: unknown }).content),
    ) as {
      content?: Array<{
        type?: string;
        content?: Array<{ marks?: unknown[] }>;
      }>;
    };
    expect(content.content?.[0]?.type).toBe("codeBlock");
    expect(content.content?.[0]?.content?.[0]?.marks ?? []).toEqual([]);

    const document = ProseMirrorNode.fromJSON(
      getSchema([StarterKit.configure()]),
      content,
    );
    document.check();

    expect(
      (bound.payload as { authorshipSpans?: Array<Record<string, unknown>> })
        .authorshipSpans,
    ).toEqual([
      expect.objectContaining({
        fromPos: 0,
        toPos: 15,
        source: "ai",
      }),
    ]);
  });

  it("keeps JSON-looking Markdown as text and rejects PM retargets or unsupported nodes", async () => {
    const jsonLookingMarkdown =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"model"}]}]}';
    const jsonLookingGrant = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-json-looking", content: jsonLookingMarkdown },
      713,
    );
    const literalDocument = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: jsonLookingMarkdown }],
        },
      ],
    });
    const jsonLookingBound = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(jsonLookingGrant, {
          entryId: "entry-json-looking",
          baseVersion: 1,
          content: literalDocument,
        }),
      },
      713,
    );
    expect(
      (jsonLookingBound.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("interactive-agent-command");

    const retargetGrant = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-retarget", content: "AI text" },
      715,
    );
    const retargeted = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(retargetGrant, {
          entryId: "entry-retarget",
          baseVersion: 1,
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "renderer retarget" }],
              },
            ],
          }),
        }),
      },
      715,
    );
    expect(
      (retargeted.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");

    const unsupported = await issueAgentCapability(
      "update_codex_entry",
      { id: "entry-unsupported", content: "AI text" },
      714,
    );
    const unsupportedBound = bindRendererAuthorityForIpc(
      "agent_codex_update",
      {
        payload: agentCapabilityPayload(unsupported, {
          entryId: "entry-unsupported",
          baseVersion: 1,
          content: JSON.stringify({
            type: "doc",
            content: [{ type: "unsupported-node" }],
          }),
        }),
      },
      714,
    );
    expect(
      (unsupportedBound.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");
  });

  it("accepts the normal tree ops projection and denies changed creates", async () => {
    const ops = [
      {
        op: "create",
        tempId: "tmp:scene",
        parentRef: null,
        nodeType: "scene",
        title: "Opening",
      },
    ];
    const makePayload = (
      grant: Awaited<ReturnType<typeof issueAgentCapability>>,
      title: string,
    ) => ({
      payload: agentCapabilityPayload(grant, {
        kind: "scaffold",
        ops,
        creates: [
          {
            tempId: "tmp:scene",
            id: "scene-1",
            parentId: null,
            nodeType: "scene",
            title,
            sortOrder: "a0",
            synopsis: null,
          },
        ],
        updates: [],
        redo: false,
      }),
    });
    const validGrant = await issueAgentCapability(
      "apply_ai_tree_plan",
      { kind: "scaffold", ops },
      708,
    );
    const valid = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      makePayload(validGrant, "Opening"),
      708,
    );
    expect((valid.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "interactive-agent-command",
    );

    const tamperedGrant = await issueAgentCapability(
      "apply_ai_tree_plan",
      { kind: "scaffold", ops },
      709,
    );
    const tampered = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      makePayload(tamperedGrant, "Renderer retarget"),
      709,
    );
    expect(
      (tampered.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");
  });

  it("selects history-replay for an AI tree redo and preserves the event identity", () => {
    const bound = bindRendererAuthorityForIpc("ai_tree_plan_apply", {
      payload: {
        projectId: "p1",
        requestId: "redo-request-1",
        eventUid: "redo-event-1",
        origin: "ai-apply",
        redo: true,
        authorityRoute: "interactive-agent-command",
        caller: "chat-tool-executor",
        controls: ["knowledge-write-policy"],
        provenance: { requestId: "redo-request-1", traceId: "forged" },
      },
    });

    expect(bound.payload).toMatchObject({
      eventUid: "redo-event-1",
      origin: "redo",
      authorityRoute: "history-replay",
      caller: "history-controller",
      controls: [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
    });
  });

  it.each(["phase.create", "phase.update", "phase.delete"])(
    "assigns a Main-owned undo journal id to codex_mutate %s replay",
    (operation) => {
      const bound = bindRendererAuthorityForIpc("codex_mutate", {
        payload: {
          projectId: "p1",
          requestId: `phase-${operation}-undo`,
          eventUid: `phase-${operation}-event`,
          origin: "undo",
          operation,
          undoJournalId: "renderer-forged-id",
        },
      });
      const payload = bound.payload as {
        undoJournalId?: string;
        authorityRoute?: string;
      };

      expect(payload.undoJournalId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(payload.undoJournalId).not.toBe("renderer-forged-id");
      expect(payload.authorityRoute).toBe("history-replay");
    },
  );

  it("assigns a Main-owned journal id to redo replay and preserves its original transaction", () => {
    const bound = bindRendererAuthorityForIpc("codex_mutate", {
      payload: {
        projectId: "p1",
        requestId: "phase-redo",
        eventUid: "phase-redo-event",
        origin: "redo",
        operation: "phase.create",
        originalTransactionId: "original-phase-transaction",
      },
    });
    const payload = bound.payload as {
      undoJournalId?: string;
      originalTransactionId?: string;
      origin?: string;
    };
    expect(payload.origin).toBe("redo");
    expect(payload.undoJournalId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(payload.originalTransactionId).toBe("original-phase-transaction");
  });

  it.each(["undo", "redo"])(
    "独自項目の %s は元の取引を保ち、画面の指定によらず Main が一時 ID を発行する",
    async (origin) => {
      const codexMutate = vi.fn(async (_payload: unknown) => "{}");
      registerIpcRouter({
        codexMutate,
      } as unknown as NapiBackendLike);
      const payload = {
        projectId: "p1",
        requestId: `phase-details-${origin}`,
        sessionId: "renderer-session",
        eventUid: `phase-details-${origin}-event`,
        operation: "phase.aggregate",
        phaseId: "phase",
        baseVersion: 1,
        detailOverrides: [{ definitionId: "d1", value: null }],
        origin,
        originalTransactionId: "forward",
      };
      const dispatch = (command: string, input: unknown) =>
        invokeHandler()({ sender: { id: 704 } }, command, { payload: input });
      const supplied = { ...payload, undoJournalId: "renderer-id" };
      const missing = await dispatch("codex_mutate", {
        ...supplied,
        originalTransactionId: undefined,
      });
      expect(missing).toMatchObject({
        ok: false,
        error: expect.stringContaining("originalTransactionId"),
      });
      expect(codexMutate).not.toHaveBeenCalled();

      for (const input of [supplied, payload]) {
        codexMutate.mockClear();
        expect((await dispatch("codex_mutate", input)).ok).toBe(true);
        expect(codexMutate).toHaveBeenCalledTimes(1);
        expect(codexMutate.mock.calls[0][0]).toMatchObject({
          origin,
          originalTransactionId: "forward",
          authorityRoute: "history-replay",
          undoJournalId: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
          ),
        });
      }
    },
  );

  it.each([
    { origin: "human", operation: "phase.delete" },
    { origin: "restore", operation: "phase.delete" },
    { origin: "human", operation: "phase.aggregate" },
    { origin: "undo", operation: "relation.create" },
    { origin: "redo", operation: "detail.value.upsert" },
    { origin: "undo", operation: "tag.create" },
    { origin: "redo", operation: "type.create" },
    { origin: "undo", operation: "entry.update" },
  ])(
    "does not assign a journal id to codex_mutate $origin/$operation",
    ({ origin, operation }) => {
      const bound = bindRendererAuthorityForIpc("codex_mutate", {
        payload: {
          projectId: "p1",
          requestId: `phase-${origin}-${operation}`,
          eventUid: `phase-${origin}-${operation}-event`,
          origin,
          operation,
        },
      });

      expect(
        (bound.payload as { undoJournalId?: unknown }).undoJournalId,
      ).toBeNull();
    },
  );

  it("binds undo journal replay to the Main-owned history actor and direction", () => {
    const bound = bindRendererAuthorityForIpc("agent_apply_undo_journal", {
      payload: {
        projectId: "p1",
        requestId: "undo-main-binding",
        sessionId: "renderer-session",
        journalId: "journal-1",
        direction: "undo",
        origin: "redo",
        caller: "renderer-forged",
        controls: ["renderer-control"],
      },
    });

    expect(bound.payload).toMatchObject({
      authorityRoute: "history-replay",
      origin: "undo",
      caller: "undo-redo-command",
      controls: [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
    });
  });

  it("requires a journal issued by the same renderer session for replay", () => {
    const payload = {
      projectId: "p1",
      requestId: "undo-capability-binding",
      sessionId: "renderer-session",
      journalId: "journal-not-issued",
      direction: "undo",
      origin: "undo",
    };
    const denied = bindRendererAuthorityForIpc(
      "agent_apply_undo_journal",
      { payload },
      740,
    );
    expect((denied.payload as { authorityRoute?: string }).authorityRoute).toBe(
      "",
    );

    recordRendererHistoryJournalForIpc(740, "p1", "journal-issued");
    const allowed = bindRendererAuthorityForIpc(
      "agent_apply_undo_journal",
      { payload: { ...payload, journalId: "journal-issued" } },
      740,
    );
    expect(
      (allowed.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("history-replay");
  });

  it("requires a Main-issued journal for AI tree undo and redo", () => {
    const undoPayload = {
      projectId: "p1",
      requestId: "tree-undo-capability-binding",
      sessionId: "renderer-session",
      undoJournalId: "tree-journal-not-issued",
      originalTransactionId: "tree-transaction",
    };
    const deniedUndo = bindRendererAuthorityForIpc(
      "ai_tree_plan_undo",
      { payload: undoPayload },
      741,
    );
    expect(
      (deniedUndo.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");

    const redoPayload = {
      projectId: "p1",
      requestId: "tree-redo-capability-binding",
      sessionId: "renderer-session",
      undoJournalId: "tree-journal-not-issued",
      originalTransactionId: "tree-transaction",
      redo: true,
    };
    const deniedRedo = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      { payload: redoPayload },
      742,
    );
    expect(
      (deniedRedo.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("");

    recordRendererHistoryJournalForIpc(741, "p1", "tree-journal-issued");
    recordRendererHistoryJournalForIpc(742, "p1", "tree-journal-issued");
    const allowedUndo = bindRendererAuthorityForIpc(
      "ai_tree_plan_undo",
      {
        payload: { ...undoPayload, undoJournalId: "tree-journal-issued" },
      },
      741,
    );
    const allowedRedo = bindRendererAuthorityForIpc(
      "ai_tree_plan_apply",
      {
        payload: { ...redoPayload, undoJournalId: "tree-journal-issued" },
      },
      742,
    );
    expect(
      (allowedUndo.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("history-replay");
    expect(
      (allowedRedo.payload as { authorityRoute?: string }).authorityRoute,
    ).toBe("history-replay");
  });

  it("rejects renderer routes that are absent from the operation manifest", async () => {
    const agentCodexCreate = vi.fn();
    const snippetUpdate = vi.fn();
    const agentChronicleBulkMutate = vi.fn();
    registerIpcRouter({
      agentCodexCreate,
      snippetUpdate,
      agentChronicleBulkMutate,
    } as unknown as NapiBackendLike);

    const importAuthority = {
      projectId: "p1",
      requestId: "request-1",
      sessionId: "session-1",
      eventUid: "event-1",
      origin: "import",
      authorityRoute: "import-apply",
      caller: "import-session",
      controls: [
        "import-policy",
        "source-package-evidence",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
    };

    const cases = [
      {
        cmd: "agent_codex_create",
        method: agentCodexCreate,
        payload: {
          ...importAuthority,
          entryId: "entry-1",
          typeSlug: "character",
          name: "Imported",
        },
      },
      {
        cmd: "snippet_update",
        method: snippetUpdate,
        payload: {
          ...importAuthority,
          snippetId: "snippet-1",
          baseVersion: 1,
          title: "Imported",
        },
      },
      {
        cmd: "agent_chronicle_bulk_mutate",
        method: agentChronicleBulkMutate,
        payload: {
          ...importAuthority,
          operations: [{ type: "event.create", eventId: "event-1" }],
        },
      },
    ] as const;

    for (const testCase of cases) {
      const envelope = await invokeHandler()(
        { sender: { id: 705 } },
        testCase.cmd,
        {
          payload: testCase.payload,
        },
      );
      expect(envelope.ok).toBe(false);
      expect(String(envelope.ok ? "" : envelope.error)).toMatch(
        /authorityRoute|authority route/,
      );
      expect(testCase.method).not.toHaveBeenCalled();
    }
  });

  it("passes the bound authority to the native strict writer", async () => {
    const agentForeshadowCreate = vi.fn(async () =>
      JSON.stringify({
        entityId: "f1",
        version: 1,
        changeEventUid: "event-1",
        undoJournalId: "journal-1",
      }),
    );
    registerIpcRouter({ agentForeshadowCreate } as unknown as NapiBackendLike);

    const envelope = await invokeHandler()(
      { sender: {} },
      "agent_foreshadow_create",
      {
        payload: {
          projectId: "p1",
          requestId: "request-1",
          sessionId: "session-1",
          eventUid: "event-1",
          origin: "human",
          authorityRoute: "human-direct",
          caller: "human-ui",
          controls: ["runtime-policy"],
          provenance: null,
          writesAuthorityProtectedField: true,
          originalTransactionId: null,
          undoJournalId: null,
          foreshadowId: "f1",
          title: "Scene clue",
        },
      },
    );

    expect(envelope.ok).toBe(true);
    expect(agentForeshadowCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "ai-apply",
        authorityRoute: "interactive-agent-command",
        caller: "chat-tool-executor",
        controls: expect.arrayContaining([
          "knowledge-write-policy",
          "agent-provenance",
          "change-feed",
        ]),
        provenance: { requestId: "request-1", traceId: "request-1" },
        writesAuthorityProtectedField: false,
      }),
    );
  });

  it("fills forward Chronicle bulk lineage before strict dispatch", async () => {
    const agentChronicleBulkMutate = vi.fn(async () =>
      JSON.stringify({
        eventResults: [],
        sceneResults: [],
        changeEventUid: "bulk-event-1",
        undoJournalId: "bulk-journal-1",
      }),
    );
    registerIpcRouter({
      agentChronicleBulkMutate,
    } as unknown as NapiBackendLike);

    const envelope = await invokeHandler()(
      { sender: {} },
      "agent_chronicle_bulk_mutate",
      {
        payload: {
          requestId: "bulk-request-1",
          projectId: "p1",
          sessionId: "session-1",
          surface: "manual",
          operations: [
            { kind: "eventDelete", eventId: "event-1", baseVersion: 0 },
          ],
        },
      },
    );

    expect(envelope.ok).toBe(true);
    expect(agentChronicleBulkMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        eventUid: "bulk-request-1",
        origin: "ai-apply",
        authorityRoute: "interactive-agent-command",
        caller: "chat-tool-executor",
        originalTransactionId: null,
        undoJournalId: null,
      }),
    );
  });

  it("injects the side-effect-free panel existence delegate", () => {
    registerIpcRouter(null);

    expect(mocks.registerShellBridgeHandlers).toHaveBeenCalledWith({
      open: mocks.openPanelWindow,
      focusByLabel: mocks.focusPanelWindow,
      existsByLabel: mocks.hasPanelWindow,
    });
  });

  it("does not copy an unimplemented renderer command into production logs", async () => {
    const sentinel = "SECRET_NOVEL_SENTINEL";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerIpcRouter(null);

    const envelope = await invokeHandler()({ sender: {} }, sentinel, {
      text: "private draft",
    });

    expect(envelope).toMatchObject({
      ok: false,
      error: `IPC_UNIMPLEMENTED: ${sentinel}`,
    });
    expect(warn).toHaveBeenCalledWith("[grim:invoke] IPC_UNIMPLEMENTED");
    expect(warn.mock.calls.flat().join(" ")).not.toContain(sentinel);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("private draft");
    warn.mockRestore();
  });

  it("logs only a fixed outcome when the native backend is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerIpcRouter(null);

    const envelope = await invokeHandler()({ sender: {} }, "db_execute", {
      sql: "SECRET SQL",
      params: [],
      method: "all",
    });

    expect(envelope).toMatchObject({
      ok: false,
      error: "IPC_BACKEND_UNAVAILABLE: db_execute",
    });
    expect(warn).toHaveBeenCalledWith("[grim:invoke] IPC_BACKEND_UNAVAILABLE");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("db_execute");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("SECRET SQL");
    warn.mockRestore();
  });

  it("schedules one delayed exact release only for a successful foreground patch", async () => {
    vi.useFakeTimers();
    try {
      const release = vi.fn(async () => '{"status":"completed"}');
      const claim = vi.fn(async () => '{"status":"claimed","runId":"run-1"}');
      const treeNodePatch = vi.fn(async () => '{"patched":true}');
      registerIpcRouter(
        {
          treeNodePatch,
          claimNarrativeMaintenanceForegroundBarrier: claim,
          releaseNarrativeMaintenanceForegroundBarrier: release,
        } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        activeNarrativeMaintenanceCiSeam,
      );
      const envelope = await invokeHandler()(
        { sender: { id: 888 } },
        "tree_node_patch",
        {
          payload: {
            projectId: "p1",
            requestId: "patch-request-1",
            sessionId: "patch-session-1",
            eventUid: "patch-event-1",
            origin: "human",
            nodeId: "scene-1",
            updatedAt: "2026-08-23T00:00:00.000Z",
            patch: { content: "{}" },
            bumpVersion: true,
            baseVersion: 0,
            changeEvent: {
              eventUid: "patch-event-1",
              sessionId: "patch-session-1",
              timestamp: 1,
            },
          },
        },
      );
      expect(envelope.ok).toBe(true);
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(
        NARRATIVE_MAINTENANCE_FOREGROUND_RELEASE_DELAY_MS - 1,
      );
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(release).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith("p1", "run-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims the exact project before arming a timer and never releases a wrong project", async () => {
    vi.useFakeTimers();
    try {
      const claim = vi.fn(async (projectId: string) =>
        projectId === "p1"
          ? '{"status":"claimed","runId":"run-1"}'
          : '{"status":"not-held"}',
      );
      const release = vi.fn(async () => '{"status":"completed"}');
      const treeNodePatch = vi.fn(async () => '{"patched":true}');
      registerIpcRouter(
        {
          treeNodePatch,
          claimNarrativeMaintenanceForegroundBarrier: claim,
          releaseNarrativeMaintenanceForegroundBarrier: release,
        } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        activeNarrativeMaintenanceCiSeam,
      );

      const invoke = invokeHandler();
      const patchArgs = (projectId: string, suffix: string) => ({
        payload: {
          projectId,
          requestId: `claim-request-${suffix}`,
          sessionId: `claim-session-${suffix}`,
          eventUid: `claim-event-${suffix}`,
          origin: "human",
          nodeId: "scene-1",
          updatedAt: "2026-08-23T00:00:00.000Z",
          patch: { content: "{}" },
          bumpVersion: true,
          baseVersion: 0,
          changeEvent: {
            eventUid: `claim-event-${suffix}`,
            sessionId: `claim-session-${suffix}`,
            timestamp: 1,
          },
        },
      });
      const wrong = await invoke(
        { sender: { id: 886 } },
        "tree_node_patch",
        patchArgs("wrong-project", "wrong"),
      );
      expect(wrong.ok).toBe(true);
      expect(claim).toHaveBeenCalledWith("wrong-project");
      await vi.runAllTimersAsync();
      expect(release).not.toHaveBeenCalled();

      const exact = await invoke(
        { sender: { id: 886 } },
        "tree_node_patch",
        patchArgs("p1", "exact"),
      );
      expect(exact.ok).toBe(true);
      expect(claim).toHaveBeenLastCalledWith("p1");
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(
        NARRATIVE_MAINTENANCE_FOREGROUND_RELEASE_DELAY_MS,
      );
      await vi.runOnlyPendingTimersAsync();
      expect(release).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith("p1", "run-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed on malformed or rejected native claims without arming a timer", async () => {
    vi.useFakeTimers();
    try {
      const claim = vi
        .fn()
        .mockResolvedValueOnce(
          '{"status":"claimed","runId":"run-1","projectId":"p1"}',
        )
        .mockRejectedValueOnce(new Error("workspace swapped"));
      const release = vi.fn();
      const treeNodePatch = vi.fn(async () => '{"patched":true}');
      registerIpcRouter(
        {
          treeNodePatch,
          claimNarrativeMaintenanceForegroundBarrier: claim,
          releaseNarrativeMaintenanceForegroundBarrier: release,
        } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        activeNarrativeMaintenanceCiSeam,
      );
      const invoke = invokeHandler();
      const patchArgs = (suffix: string) => ({
        payload: {
          projectId: "p1",
          requestId: `malformed-request-${suffix}`,
          sessionId: `malformed-session-${suffix}`,
          eventUid: `malformed-event-${suffix}`,
          origin: "human",
          nodeId: "scene-1",
          updatedAt: "2026-08-23T00:00:00.000Z",
          patch: { content: "{}" },
          bumpVersion: true,
          baseVersion: 0,
          changeEvent: {
            eventUid: `malformed-event-${suffix}`,
            sessionId: `malformed-session-${suffix}`,
            timestamp: 1,
          },
        },
      });
      await invoke(
        { sender: { id: 885 } },
        "tree_node_patch",
        patchArgs("first"),
      );
      await invoke(
        { sender: { id: 885 } },
        "tree_node_patch",
        patchArgs("second"),
      );
      await vi.runAllTimersAsync();
      expect(claim).toHaveBeenCalledTimes(2);
      expect(release).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not schedule for an inactive seam", async () => {
    const release = vi.fn();
    const treeNodePatch = vi.fn(async () => '{"patched":true}');
    registerIpcRouter(
      {
        treeNodePatch,
        releaseNarrativeMaintenanceForegroundBarrier: release,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
    );
    const envelope = await invokeHandler()(
      { sender: { id: 887 } },
      "tree_node_patch",
      {
        payload: {
          projectId: "p1",
          requestId: "patch-request-inactive",
          sessionId: "patch-session-inactive",
          eventUid: "patch-event-inactive",
          origin: "human",
          nodeId: "scene-1",
          updatedAt: "2026-08-23T00:00:00.000Z",
          patch: { content: "{}" },
          bumpVersion: true,
          baseVersion: 0,
        },
      },
    );
    expect(envelope.ok).toBe(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(release).not.toHaveBeenCalled();
  });

  it("does not schedule for a failed foreground patch", async () => {
    const release = vi.fn();
    const failedPatch = vi.fn(async () => {
      throw new Error("patch failed");
    });
    registerIpcRouter(
      {
        treeNodePatch: failedPatch,
        releaseNarrativeMaintenanceForegroundBarrier: release,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      activeNarrativeMaintenanceCiSeam,
    );
    const failedEnvelope = await invokeHandler()(
      { sender: { id: 889 } },
      "tree_node_patch",
      {
        payload: {
          projectId: "p1",
          requestId: "patch-request-2",
          sessionId: "patch-session-2",
          eventUid: "patch-event-2",
          origin: "human",
          nodeId: "scene-1",
          updatedAt: "2026-08-23T00:00:00.000Z",
          patch: { content: "{}" },
          bumpVersion: true,
          baseVersion: 0,
        },
      },
    );
    expect(failedEnvelope.ok).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(release).not.toHaveBeenCalled();
  });

  it("does not schedule for a successful patch under a non-foreground seam", async () => {
    const release = vi.fn();
    const treeNodePatch = vi.fn(async () => '{"patched":true}');
    registerIpcRouter(
      {
        treeNodePatch,
        releaseNarrativeMaintenanceForegroundBarrier: release,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      {
        ...activeNarrativeMaintenanceCiSeam,
        trigger: "dependency-gap",
      },
    );
    const envelope = await invokeHandler()(
      { sender: { id: 890 } },
      "tree_node_patch",
      {
        payload: {
          projectId: "p1",
          requestId: "patch-request-3",
          sessionId: "patch-session-3",
          eventUid: "patch-event-3",
          origin: "human",
          nodeId: "scene-1",
          updatedAt: "2026-08-23T00:00:00.000Z",
          patch: { content: "{}" },
          bumpVersion: true,
          baseVersion: 0,
        },
      },
    );
    expect(envelope.ok).toBe(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(release).not.toHaveBeenCalled();
  });
});

describe("registerIpcRouter 場面の実保存", () => {
  const scene = { projectId: "p1", sceneId: "s1" };
  const identity = {
    projectId: scene.projectId,
    origin: "human",
    requestId: "request",
    sessionId: "session",
    eventUid: "event",
    updatedAt: "2026-07-28T00:00:00.000Z",
    baseVersion: 1,
  };
  const body = {
    ...identity,
    sceneId: scene.sceneId,
    includeSidecars: true,
    contentJson: '{"type":"doc"}',
    charCount: 0,
    docContentSize: 0,
    unplacedBeatsDoc: "[]",
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    authorshipSpans: [],
    foreshadowSetups: [],
    foreshadowPayoffs: [],
    foreshadowBaseVersions: {},
    annotationAnchors: [],
    beatMentions: [],
    beatPovOverrides: [],
  };
  const stage = { stagingId: "stage", body };
  const patch = {
    ...identity,
    nodeId: scene.sceneId,
    bumpVersion: true,
    patch: { unplacedBeatsDoc: "[]", unplacedBeatPreview: null },
  };
  const routes = [
    ["tree_node_patch", "treeNodePatch", patch],
    ["save_scene_body_bundle", "saveSceneBodyBundle", body],
    ["agent_apply_prose_stage", "agentApplyProseStage", stage],
    ["agent_revert_prose_stage", "agentRevertProseStage", stage],
  ] as const;
  const event = { sender: { id: 117 } };
  const read = () => readSceneEditWrites("old");

  async function setup(method: string) {
    const gate = await createProfileEgressGate(null);
    const binding = vi
      .spyOn(gate, "readTrustedWorkspaceBinding")
      .mockReturnValue({
        workspaceId: "workspace",
        bindingToken: "old",
      });
    mocks.senderDocument.mockReturnValue(Symbol());
    const checking = vi.fn(read);
    const check = vi.spyOn(gate, "assertInvoke").mockImplementation(checking);
    const publish = vi
      .spyOn(gate, "assertPlaintextPublication")
      .mockImplementation(read);
    let release!: (wire: string) => void;
    const blocked = new Promise<string>((resolve) => (release = resolve));
    const native = vi.fn(() => blocked);
    const backend = { [method]: native } as unknown as NapiBackendLike;
    registerIpcRouter(backend, {}, undefined, undefined, undefined, gate);
    return { native, backend, release, checking, check, binding, publish };
  }

  it.each(routes)(
    "%s: 検査中から Native の完了まで 1 件、返答前に 0 件",
    async (cmd, method, payload) => {
      const { native, backend, release, checking, publish } =
        await setup(method);
      const result = invokeHandler()(event, cmd, { payload });
      expect(checking.mock.results[0].value).toMatchObject({
        total: 1,
        issued: 0,
        unclassified: 1,
      });
      expect(native).toHaveBeenCalledOnce();
      expect(native.mock.contexts[0]).toBe(backend);
      expect(read()).toEqual({
        total: 1,
        issued: 1,
        unclassified: 0,
        unknown: 0,
      });
      expect(readSceneEditWrites("old", scene).total).toBe(1);
      mocks.senderDocument.mockReturnValue(undefined);
      await Promise.resolve();
      expect(read().total).toBe(1);
      release('{"saved":true}');
      await expect(result).resolves.toEqual({
        ok: true,
        value: { saved: true },
      });
      expect(publish.mock.results[0].value).toMatchObject({ total: 0 });
      expect(read().total).toBe(0);
    },
  );

  it.each(routes)(
    "%s: 引数の検査で拒否されると未発行を解放する",
    async (cmd, method, payload) => {
      const { native, checking } = await setup(method);
      const invalid =
        "body" in payload
          ? { ...payload, body: { ...body, projectId: "" } }
          : { ...payload, projectId: "" };
      const result = await invokeHandler()(event, cmd, { payload: invalid });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("projectId"),
      });
      expect(checking.mock.results[0].value).toMatchObject({
        total: 1,
        issued: 0,
      });
      expect(native).not.toHaveBeenCalled();
      expect(read().total).toBe(0);
    },
  );

  it.each(["窓消滅", "再読込", "束縛交替"])(
    "検査時の%sは再照合するが元の保存を捨てない",
    async (change) => {
      const { native, check, binding, release } = await setup(
        "saveSceneBodyBundle",
      );
      check.mockImplementation(() => {
        if (change === "束縛交替") {
          binding.mockReturnValue({
            workspaceId: "workspace",
            bindingToken: "new",
          });
        } else {
          mocks.senderDocument.mockReturnValue(
            change === "窓消滅" ? undefined : Symbol(),
          );
        }
      });
      const result = invokeHandler()(event, "save_scene_body_bundle", {
        payload: body,
      });
      expect(native).toHaveBeenCalledOnce();
      expect(read()).toMatchObject({ total: 1, issued: 1, unknown: 1 });
      expect(readSceneEditWrites("new").total).toBe(0);
      release("{}");
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(read().total).toBe(0);
    },
  );

  it("置き場の配列を含まない patch は数えない", async () => {
    const { native, release, checking } = await setup("treeNodePatch");
    const result = invokeHandler()(event, "tree_node_patch", {
      payload: { ...patch, patch: { title: "title" } },
    });
    expect(native).toHaveBeenCalledOnce();
    expect(checking.mock.results[0].value).toMatchObject({ total: 0 });
    expect(read().total).toBe(0);
    release("{}");
    await expect(result).resolves.toMatchObject({ ok: true });
  });
});

describe("registerIpcRouter workspace-open main trace", () => {
  function backendWithOpenWorkspace(
    openWorkspace: (path: string) => Promise<string>,
  ): NapiBackendLike {
    return { openWorkspace } as unknown as NapiBackendLike;
  }

  it("consumes the trusted Open lifecycle proof before returning to renderer", async () => {
    const value = JSON.stringify({
      status: "ready",
      lifecycle: {
        schemaVersion: 1,
        revision: 6,
        status: "ready",
        bindingToken: "open-token",
        activation: "ready",
      },
    });
    const gate = await createProfileEgressGate(null);
    vi.spyOn(gate, "assertInvoke").mockImplementation(() => undefined);
    const observeWorkspaceOpenResult = vi
      .spyOn(gate, "observeWorkspaceOpenResult")
      .mockImplementation(() => undefined);
    registerIpcRouter(
      backendWithOpenWorkspace(async () => value),
      {},
      undefined,
      undefined,
      undefined,
      gate,
    );
    const envelope = await invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/target",
    });
    expect(envelope.ok).toBe(true);
    expect(observeWorkspaceOpenResult).toHaveBeenCalledExactlyOnceWith(
      JSON.parse(value),
      "/target",
    );
  });

  it("answers a panel window without Native, maintenance quiescence or the open observation", async () => {
    const openWorkspace = vi.fn(async () =>
      JSON.stringify({ status: "ready" }),
    );
    const quiesceForWorkspaceSwitch = vi.fn(async () => {});
    const answerPanel = vi.fn(async () => ({
      ok: true as const,
      value: { status: "ready" },
    }));
    const beginMainSwitch = vi.fn();
    registerIpcRouter(
      backendWithOpenWorkspace(openWorkspace),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { quiesceForWorkspaceSwitch },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { answerPanel, beginMainSwitch, afterSettingsSaved: vi.fn() },
    );

    const { BrowserWindow } = await import("electron");
    const panelWindow = {} as InstanceType<typeof BrowserWindow>;
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(panelWindow);

    await expect(
      invokeHandler()({ sender: {} }, "open_workspace", { path: "/target" }),
    ).resolves.toEqual({ ok: true, value: { status: "ready" } });
    // The sender's own window decides, not anything the renderer sent.
    expect(answerPanel).toHaveBeenCalledExactlyOnceWith(
      "open_workspace",
      expect.objectContaining({ path: "/target" }),
      panelWindow,
    );
    expect(beginMainSwitch).not.toHaveBeenCalled();
    expect(quiesceForWorkspaceSwitch).not.toHaveBeenCalled();
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it("closes panels before any switch lease and settles them with Native's result", async () => {
    const order: string[] = [];
    const openWorkspace = vi.fn(async () => {
      order.push("open");
      return JSON.stringify({ status: "ready" });
    });
    const settle = vi.fn(async () => {
      order.push("settle");
    });
    registerIpcRouter(
      backendWithOpenWorkspace(openWorkspace),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        quiesceForWorkspaceSwitch: async () => {
          order.push("quiesce");
          return undefined as never;
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        answerPanel: async () => null,
        beginMainSwitch: async () => {
          order.push("close-panels");
          return { blocked: false, settle };
        },
        afterSettingsSaved: vi.fn(),
      },
    );

    await expect(
      invokeHandler()({ sender: {} }, "open_workspace", { path: "/target" }),
    ).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["close-panels", "quiesce", "open", "settle"]);
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      command: "open_workspace",
      path: "/target",
      envelope: expect.objectContaining({ ok: true }),
    });
  });

  it("still settles the closed panels when a switch lease cannot be acquired", async () => {
    const openWorkspace = vi.fn(async () =>
      JSON.stringify({ status: "ready" }),
    );
    const settle = vi.fn(async () => {});
    registerIpcRouter(
      backendWithOpenWorkspace(openWorkspace),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        quiesceForWorkspaceSwitch: async () => {
          throw new Error("LEASE_FAILED");
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        answerPanel: async () => null,
        beginMainSwitch: async () => ({ blocked: false, settle }),
        afterSettingsSaved: vi.fn(),
      },
    );

    await expect(
      invokeHandler()({ sender: {} }, "open_workspace", { path: "/target" }),
    ).resolves.toMatchObject({ ok: false });
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      command: "open_workspace",
      path: "/target",
      envelope: expect.objectContaining({ ok: false }),
    });
  });

  it("tells the panel follow after a successful settings save only", async () => {
    const saveGlobalSettings = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("SAVE_FAILED"));
    const afterSettingsSaved = vi.fn(async () => {});
    registerIpcRouter(
      {
        getGlobalSettings: vi.fn(async () => JSON.stringify({})),
        saveGlobalSettings,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        answerPanel: async () => null,
        beginMainSwitch: vi.fn(),
        afterSettingsSaved,
      },
    );
    const save = () =>
      invokeHandler()({ sender: {} }, "save_global_settings", {
        settings: { trustedWorkspaces: ["/new"] },
      });

    await expect(save()).resolves.toMatchObject({ ok: true });
    expect(afterSettingsSaved).toHaveBeenCalledOnce();
    await expect(save()).resolves.toMatchObject({ ok: false });
    expect(afterSettingsSaved).toHaveBeenCalledOnce();
  });

  it("waits for maintenance quiescence before swapping the native workspace", async () => {
    const order: string[] = [];
    let releaseQuiescence!: () => void;
    const quiesced = new Promise<void>((resolve) => {
      releaseQuiescence = resolve;
    });
    const openWorkspace = vi.fn(async () => {
      order.push("open");
      return JSON.stringify({ status: "ready" });
    });
    const quiesceForWorkspaceSwitch = vi.fn(async () => {
      order.push("quiesce");
      await quiesced;
    });
    registerIpcRouter(
      backendWithOpenWorkspace(openWorkspace),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { quiesceForWorkspaceSwitch },
    );

    const invoke = invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/workspace-next",
    });
    await Promise.resolve();
    expect(quiesceForWorkspaceSwitch).toHaveBeenCalledOnce();
    expect(openWorkspace).not.toHaveBeenCalled();
    releaseQuiescence();
    await expect(invoke).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["quiesce", "open"]);
  });

  it("resumes the real scheduler after a successful Native workspace swap", async () => {
    vi.useFakeTimers();
    const previousBinding = { authorityId: "authority-before", generation: 1 };
    const nextBinding = { authorityId: "authority-after", generation: 2 };
    let currentBinding = previousBinding;
    const runNarrativeMaintenanceCycle = vi
      .fn()
      .mockResolvedValue({ status: "accepted", hasMore: false });
    const openWorkspace = vi.fn(async () => {
      currentBinding = nextBinding;
      return JSON.stringify({ status: "ready" });
    });
    const backend = {
      getNarrativeMaintenanceWorkspaceBinding: () => currentBinding,
      runNarrativeMaintenanceCycle,
      openWorkspace,
    };
    const scheduler = createNarrativeMaintenanceScheduler(backend);
    scheduler.start();
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      scheduler,
    );

    try {
      const envelope = await invokeHandler()({ sender: {} }, "open_workspace", {
        path: "/workspace-next",
      });
      expect(envelope).toMatchObject({ ok: true });
      expect(openWorkspace).toHaveBeenCalledOnce();

      scheduler.requestWithBinding(
        {
          projectId: "project-after-open",
          runKind: "backfill",
          workKey: "backfill:v2",
          reason: "workspace-opened",
        },
        nextBinding,
      );
      await vi.advanceTimersByTimeAsync(NARRATIVE_MAINTENANCE_BACKLOG_DELAY_MS);

      expect(runNarrativeMaintenanceCycle).toHaveBeenCalledOnce();
      expect(runNarrativeMaintenanceCycle.mock.calls[0]?.[0]).toMatchObject({
        workspaceBinding: nextBinding,
      });
    } finally {
      await scheduler.dispose();
      vi.useRealTimers();
    }
  });

  it("joins Freshness then ACKs only the Open target recovery before Native Open", async () => {
    const order: string[] = [];
    let releaseFreshness!: () => void;
    const freshnessDone = new Promise<void>((resolve) => {
      releaseFreshness = resolve;
    });
    let releaseAck!: () => void;
    const ackDone = new Promise<void>((resolve) => {
      releaseAck = resolve;
    });
    const binding = { authorityId: "target-authority", generation: 1 };
    const reconcileNarrativeMaintenanceRecovery = vi
      .fn()
      .mockImplementationOnce(async (path: string) => {
        order.push(`recover:${path}`);
        return {
          status: "reconciled",
          descriptorId: 81,
          reason: "maintenance-recovery-complete",
          recoveredBinding: binding,
          activeBinding: binding,
          reboundBinding: binding,
        };
      })
      .mockResolvedValue({ status: "none" });
    const ackNarrativeMaintenanceRecovery = vi.fn(async () => {
      order.push("ack");
      await ackDone;
      return { status: "acknowledged", descriptorId: 81, acknowledged: true };
    });
    const openWorkspace = vi.fn(async () => {
      order.push("open");
      return JSON.stringify({ status: "ready" });
    });
    const scheduler = createNarrativeMaintenanceScheduler({
      reconcileNarrativeMaintenanceRecovery,
      ackNarrativeMaintenanceRecovery,
    });
    const freshnessResume = vi.fn();
    registerIpcRouter(
      backendWithOpenWorkspace(openWorkspace),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      scheduler,
      {
        quiesceForWorkspaceSwitch: async () => {
          order.push("freshness");
          await freshnessDone;
          return { resume: freshnessResume };
        },
      },
    );
    const invoke = invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/target",
    });
    await vi.waitFor(() => expect(order).toEqual(["freshness"]));
    expect(reconcileNarrativeMaintenanceRecovery).not.toHaveBeenCalled();
    releaseFreshness();
    await vi.waitFor(() =>
      expect(ackNarrativeMaintenanceRecovery).toHaveBeenCalledOnce(),
    );
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(freshnessResume).not.toHaveBeenCalled();
    releaseAck();
    await expect(invoke).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["freshness", "recover:/target", "ack", "open"]);
    expect(reconcileNarrativeMaintenanceRecovery.mock.calls).toEqual([
      ["/target"],
      ["/target"],
    ]);
    expect(freshnessResume).toHaveBeenCalledOnce();
  });

  it.each(["recovery", "descriptor-ack"])(
    "does not Open when target %s fails",
    async (failure) => {
      const binding = { authorityId: "target-authority", generation: 1 };
      const reconcileNarrativeMaintenanceRecovery = vi.fn(async () => {
        if (failure === "recovery")
          throw new Error("target recovery unavailable");
        return {
          status: "reconciled",
          descriptorId: 82,
          reason: "maintenance-recovery-complete",
          recoveredBinding: binding,
          activeBinding: binding,
          reboundBinding: binding,
        };
      });
      const ackNarrativeMaintenanceRecovery = vi
        .fn()
        .mockRejectedValue(new Error("ACK unavailable"));
      const scheduler = createNarrativeMaintenanceScheduler({
        reconcileNarrativeMaintenanceRecovery,
        ackNarrativeMaintenanceRecovery,
      });
      const openWorkspace = vi.fn();
      registerIpcRouter(
        backendWithOpenWorkspace(openWorkspace),
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      await expect(
        invokeHandler()({ sender: {} }, "open_workspace", { path: "/target" }),
      ).resolves.toMatchObject({ ok: false });
      expect(reconcileNarrativeMaintenanceRecovery).toHaveBeenCalledWith(
        "/target",
      );
      expect(openWorkspace).not.toHaveBeenCalled();
    },
  );

  it("opens W2 without attempting an unavailable unrelated W1 recovery", async () => {
    const reconcileNarrativeMaintenanceRecovery = vi.fn(
      async (path?: string) => {
        if (path !== "/W2") throw new Error("W1 recovery unavailable");
        return { status: "none" };
      },
    );
    const scheduler = createNarrativeMaintenanceScheduler({
      reconcileNarrativeMaintenanceRecovery,
    });
    const openWorkspace = vi.fn(async () =>
      JSON.stringify({ status: "ready" }),
    );
    registerIpcRouter(
      backendWithOpenWorkspace(openWorkspace),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      scheduler,
    );
    await expect(
      invokeHandler()({ sender: {} }, "open_workspace", { path: "/W2" }),
    ).resolves.toMatchObject({ ok: true });
    expect(reconcileNarrativeMaintenanceRecovery.mock.calls).toEqual([["/W2"]]);
    expect(openWorkspace).toHaveBeenCalledWith("/W2");
  });

  it.each([undefined, 42, "", " ", "/target\0invalid"])(
    "rejects invalid Open path %j before quiescence or recovery",
    async (path) => {
      const quiesceForWorkspaceSwitch = vi.fn();
      const reconcileRecoveryBeforeWorkspaceOpen = vi.fn();
      const openWorkspace = vi.fn();
      registerIpcRouter(
        backendWithOpenWorkspace(openWorkspace),
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { quiesceForWorkspaceSwitch, reconcileRecoveryBeforeWorkspaceOpen },
      );
      await expect(
        invokeHandler()({ sender: {} }, "open_workspace", { path }),
      ).resolves.toMatchObject({ ok: false });
      expect(quiesceForWorkspaceSwitch).not.toHaveBeenCalled();
      expect(reconcileRecoveryBeforeWorkspaceOpen).not.toHaveBeenCalled();
      expect(openWorkspace).not.toHaveBeenCalled();
    },
  );

  it("cancels a manual Verify through the scheduler before Native workspace swap", async () => {
    vi.useFakeTimers();
    const binding = { authorityId: "authority-manual", generation: 4 };
    const order: string[] = [];
    let releaseVerify!: () => void;
    const verifyFinished = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    const terminalReceipt = (attemptId: string) =>
      JSON.stringify({
        schemaVersion: 1,
        attemptId,
        state: "interrupted",
        stopReason: "workspace-generation-changed",
        generation: binding.generation,
        workspaceBinding: binding,
        publishedGeneration: null,
        works: [],
        cleanup: { status: "failed", error: "rollback failed" },
        connectionReusable: false,
      });
    let activeAttemptId: string | null = null;
    const verifyNarrativeDependencyGraph = vi.fn(async (payload: unknown) => {
      order.push("verify");
      expect(payload).toMatchObject({
        projectId: "project-manual",
        attemptId: expect.stringMatching(/^manual-ipc-/),
      });
      await verifyFinished;
      return JSON.stringify({ runId: "run-manual", reportDigest: "digest" });
    });
    const cancelNarrativeMaintenanceAttempt = vi.fn(
      async (attemptId: string) => {
        order.push("cancel");
        activeAttemptId = attemptId;
        releaseVerify();
        return terminalReceipt(attemptId);
      },
    );
    const openWorkspace = vi.fn(async () => {
      order.push("open");
      return JSON.stringify({ status: "ready" });
    });
    const backend = {
      getNarrativeMaintenanceWorkspaceBinding: () => binding,
      beginNarrativeMaintenanceAttempt: vi.fn(async (attemptId: string) => {
        activeAttemptId = attemptId;
        return JSON.stringify({
          status: "open",
          attemptId,
          authorityId: binding.authorityId,
          generation: binding.generation,
        });
      }),
      cancelNarrativeMaintenanceAttempt,
      verifyNarrativeDependencyGraph,
      openWorkspace,
    };
    const scheduler = createNarrativeMaintenanceScheduler(backend);
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      scheduler,
    );

    try {
      const manual = invokeHandler()(
        { sender: {} },
        "verify_narrative_dependency_graph",
        {
          payload: {
            projectId: "project-manual",
            attemptId: "renderer-forged",
          },
        },
      );
      for (let index = 0; index < 5; index += 1) {
        await Promise.resolve();
      }
      expect(backend.beginNarrativeMaintenanceAttempt).toHaveBeenCalledOnce();
      expect(verifyNarrativeDependencyGraph).toHaveBeenCalledOnce();

      const workspaceSwitch = invokeHandler()(
        { sender: {} },
        "open_workspace",
        { path: "/workspace-manual-next" },
      );
      await expect(workspaceSwitch).resolves.toMatchObject({ ok: true });
      await expect(manual).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("CONNECTION_UNUSABLE"),
      });
      expect(cancelNarrativeMaintenanceAttempt).toHaveBeenCalledWith(
        activeAttemptId,
        "workspace-generation-changed",
      );
      expect(order).toEqual(["verify", "cancel", "open"]);
    } finally {
      await scheduler.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    {
      command: "open_workspace",
      args: { path: "/workspace-failure" },
      method: "openWorkspace",
    },
    {
      command: "restore_backup",
      args: { fileName: "grimodex-20260711-120000.db" },
      method: "restoreBackup",
    },
    {
      command: "restore_recovery_candidate",
      args: { candidateId: "rc_auto_1" },
      method: "restoreRecoveryCandidate",
    },
  ] as const)(
    "resumes retained maintenance backlog when $command fails",
    async ({ command, args, method }) => {
      const failingOperation = vi.fn(async () => {
        throw new Error(`failure from ${command}`);
      });
      const resume = vi.fn();
      const quiesceForWorkspaceSwitch = vi.fn(async () => ({ resume }));
      registerIpcRouter(
        { [method]: failingOperation } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { quiesceForWorkspaceSwitch },
      );

      const envelope = await invokeHandler()({ sender: {} }, command, args);

      expect(envelope.ok).toBe(false);
      expect(quiesceForWorkspaceSwitch).toHaveBeenCalledOnce();
      expect(failingOperation).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledOnce();
    },
  );

  it("emits one safe success summary when the dev trace is enabled", async () => {
    process.env.GRIMODEX_WORKSPACE_OPEN_TRACE = "1";
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    registerIpcRouter(
      backendWithOpenWorkspace(async () =>
        JSON.stringify({
          status: "ready",
          workspace: {
            name: "SECRET_WORKSPACE_NAME",
            isExisting: true,
            workspaceId: "SECRET_WORKSPACE_ID",
          },
        }),
      ),
    );

    const envelope = await invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/secret/workspace/path",
    });

    expect(envelope.ok).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[0]).toBe("[workspace-open-main]");
    const summary = info.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(summary).sort()).toEqual([
      "durationMs",
      "result",
      "version",
    ]);
    expect(summary).toMatchObject({ version: 1, result: "success" });
    expect(summary.durationMs).toEqual(expect.any(Number));
    expect(Number.isFinite(summary.durationMs)).toBe(true);
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(
      /SECRET|\/secret\/workspace\/path/,
    );
  });

  it("emits one safe failure summary without copying the native error", async () => {
    process.env.GRIMODEX_WORKSPACE_OPEN_TRACE = "1";
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    registerIpcRouter(
      backendWithOpenWorkspace(async () => {
        throw new Error("SECRET_NATIVE_ERROR at /secret/workspace/path");
      }),
    );

    const envelope = await invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/secret/workspace/path",
    });

    expect(envelope.ok).toBe(false);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      "[workspace-open-main]",
      expect.objectContaining({
        version: 1,
        result: "failure",
        durationMs: expect.any(Number),
      }),
    );
    expect(JSON.stringify(info.mock.calls)).not.toMatch(
      /SECRET|\/secret\/workspace\/path/,
    );
  });

  it("does not emit a summary when the dev trace is disabled", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    registerIpcRouter(
      backendWithOpenWorkspace(async () =>
        JSON.stringify({
          status: "ready",
          workspace: {
            name: "workspace",
            isExisting: true,
            workspaceId: "workspace-id",
          },
        }),
      ),
    );

    await invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/secret/workspace/path",
    });

    expect(info).not.toHaveBeenCalled();
  });

  it("emits one failure terminal when synchronous handler construction throws", async () => {
    process.env.GRIMODEX_WORKSPACE_OPEN_TRACE = "1";
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const constructionError = new Error("handler construction failed");
    registerIpcRouter(
      backendWithOpenWorkspace(async () => {
        throw new Error("backend must not be reached");
      }),
      () => {
        throw constructionError;
      },
    );

    await expect(
      invokeHandler()({ sender: {} }, "open_workspace", {
        path: "/secret/workspace/path",
      }),
    ).rejects.toBe(constructionError);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      "[workspace-open-main]",
      expect.objectContaining({
        version: 1,
        result: "failure",
        durationMs: expect.any(Number),
      }),
    );
  });

  it("preserves the successful envelope when the trace logger throws", async () => {
    process.env.GRIMODEX_WORKSPACE_OPEN_TRACE = "1";
    const info = vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    registerIpcRouter(
      backendWithOpenWorkspace(async () =>
        JSON.stringify({
          status: "ready",
          workspace: {
            name: "workspace",
            isExisting: true,
            workspaceId: "workspace-id",
          },
        }),
      ),
    );

    const envelope = await invokeHandler()({ sender: {} }, "open_workspace", {
      path: "/secret/workspace/path",
    });

    expect(envelope.ok).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
  });
});

describe("registerIpcRouter AgentRun workspace switch", () => {
  const ready = {
    status: "ready",
    lifecycle: {
      schemaVersion: 1,
      revision: 6,
      status: "ready",
      bindingToken: "new-binding",
      activation: "ready",
    },
  };

  async function fixture({
    enabled = true,
    dormantPorts = false,
    value = ready as unknown,
    failBeforeDispatch = false,
    panelWorkspace = undefined as PanelWorkspaceFollow | undefined,
  } = {}) {
    const order: string[] = [];
    const resume = vi.fn(async (retired: boolean) => {
      order.push(`recorder-resume:${retired}`);
    });
    const recorder = {
      recordResponse: vi.fn(),
      recordSubagentExecution: vi.fn(),
      resolveRun: vi.fn(),
      updateToolCall: vi.fn(),
      start: vi.fn(),
      beginFinalizing: vi.fn(),
      finishFinalizing: vi.fn(),
      finishWithoutMessages: vi.fn(),
      interrupt: vi.fn(),
      beginSwitch: vi.fn(async () => {
        order.push("recorder-begin");
        return { unsettled: [], resume };
      }),
      hasPendingResume: vi.fn(() => false),
      recoverWorkspace: vi.fn<
        AgentRunLifecycle["recorder"]["recoverWorkspace"]
      >(async () => {
        order.push("recover");
        return { kind: "done", results: [], ownerFailures: 0 };
      }),
    };
    const lifecycle = {
      recorder,
      resolveStartBinding: vi.fn(),
      workspaceMatches: vi.fn(),
      switching: {
        currentBindingToken: vi.fn(() => "old-binding"),
        readLifecycleSnapshot: vi.fn(
          async (): Promise<WorkspaceRestoreLifecycleSnapshot | undefined> =>
            undefined,
        ),
        leaseDeadlineMs: 25,
        recovery: { minActivityAgeSecs: 42, deadlineMs: 30 },
      },
    };
    const recording: LegacyRunRecording = enabled
      ? { enabled: true, recorder, lifecycle }
      : { enabled: false };
    if (!enabled && dormantPorts) {
      // Fakes behind the closed flag expose accidental accesses to either port.
      Object.assign(recording, { recorder, lifecycle });
    }
    const mastra = {
      open: false,
      start: vi.fn(),
      cancel: vi.fn(),
      requestUiTool: vi.fn(),
      answer: vi.fn(),
      quiesceForProfileEgress: vi.fn(),
      forceStopForProfileEgress: vi.fn(),
      shutdown: vi.fn(),
      setSuccessfulWriteProcessor: vi.fn(),
      handleBackendEvent: vi.fn(),
      activeTurnCount: vi.fn(),
      slotsInUse: vi.fn(),
      readHooks: vi.fn(),
      readsInFlight: vi.fn(),
      quiesceForWorkspaceSwitch: vi.fn(async () => {
        order.push("mastra");
        return { resume: mastraResume };
      }),
    };
    const mastraResume = vi.fn(async () => {
      order.push("mastra-resume");
    });
    const maintenanceResume = vi.fn(() => {
      order.push("maintenance-resume");
    });
    const freshnessResume = vi.fn(() => {
      order.push("freshness-resume");
    });
    const openWorkspace = vi.fn(async () => {
      order.push("dispatch");
      return JSON.stringify(value);
    });
    const restoreBackup = vi.fn(async () => JSON.stringify(value));
    const restoreRecoveryCandidate = vi.fn(async () => {});
    const maintenanceQuiesce = vi.fn(async () => ({
      resume: maintenanceResume,
    }));
    const freshnessQuiesce = vi.fn(async () => ({ resume: freshnessResume }));
    const gate = await createProfileEgressGate(null);
    vi.spyOn(gate, "assertInvoke").mockImplementation(() => undefined);
    const observe = vi
      .spyOn(gate, "observeWorkspaceOpenResult")
      .mockImplementation(() => {
        order.push("observe");
      });
    registerIpcRouter(
      {
        openWorkspace,
        restoreBackup,
        restoreRecoveryCandidate,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      undefined,
      gate,
      undefined,
      {
        quiesceForWorkspaceSwitch: maintenanceQuiesce,
        reconcileRecoveryBeforeWorkspaceOpen: async () => {
          if (failBeforeDispatch) throw new Error("reconcile failed");
        },
      },
      { quiesceForWorkspaceSwitch: freshnessQuiesce },
      undefined,
      undefined,
      undefined,
      undefined,
      mastra,
      recording,
      undefined,
      panelWorkspace,
    );
    return {
      invoke: () =>
        invokeHandler()({ sender: {} }, "open_workspace", { path: "/target" }),
      openWorkspace,
      restoreBackup,
      restoreRecoveryCandidate,
      mastraQuiesce: mastra.quiesceForWorkspaceSwitch,
      maintenanceQuiesce,
      freshnessQuiesce,
      observe,
      order,
      recorder,
      resume,
      switching: lifecycle.switching,
      existingResumes: [mastraResume, maintenanceResume, freshnessResume],
    };
  }

  it.each([
    ["open_workspace", { path: "/target" }],
    ["restore_backup", { fileName: "grimodex-20260711-120000.db" }],
    ["restore_recovery_candidate", { candidateId: "rc_auto_1" }],
  ] as const)(
    "settles a panel-blocked %s without quiescing or dispatching Native",
    async (command, args) => {
      const settle = vi.fn(async () => {});
      const t = await fixture({
        panelWorkspace: {
          answerPanel: async () => null,
          beginMainSwitch: async () => ({ blocked: true, settle }),
          afterSettingsSaved: vi.fn(),
        },
      });

      const envelope = await invokeHandler()({ sender: {} }, command, args);
      expect(envelope).toEqual({
        ok: false,
        error: expect.stringMatching(/^PANEL_WINDOWS_STILL_OPEN:/),
      });
      expect(settle).toHaveBeenCalledExactlyOnceWith({
        command,
        path: "path" in args ? args.path : undefined,
        envelope,
      });
      expect(t.openWorkspace).not.toHaveBeenCalled();
      expect(t.restoreBackup).not.toHaveBeenCalled();
      expect(t.restoreRecoveryCandidate).not.toHaveBeenCalled();
      expect(t.mastraQuiesce).not.toHaveBeenCalled();
      expect(t.recorder.beginSwitch).not.toHaveBeenCalled();
      expect(t.switching.currentBindingToken).not.toHaveBeenCalled();
      expect(t.maintenanceQuiesce).not.toHaveBeenCalled();
      expect(t.freshnessQuiesce).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["open_workspace", { path: "/target" }],
    ["restore_backup", { fileName: "grimodex-20260711-120000.db" }],
    ["restore_recovery_candidate", { candidateId: "rc_auto_1" }],
  ] as const)(
    "keeps Native untouched for %s when the real panel follow cannot close a window",
    async (command, args) => {
      const close = vi.fn(async () => false);
      const t = await fixture({
        panelWorkspace: createPanelWorkspaceFollow({
          windows: {
            panelLabelOf: () => null,
            openLabels: () => ["panel-chat"],
            close,
            reopen: vi.fn(),
          },
          readLifecycle: async () => null,
          readTrustedWorkspaces: async () => [],
        }),
      });

      await expect(
        invokeHandler()({ sender: {} }, command, args),
      ).resolves.toEqual({
        ok: false,
        error: expect.stringMatching(/^PANEL_WINDOWS_STILL_OPEN:/),
      });
      expect(close).toHaveBeenCalledExactlyOnceWith("panel-chat", 10_000);
      expect(t.openWorkspace).not.toHaveBeenCalled();
      expect(t.restoreBackup).not.toHaveBeenCalled();
      expect(t.restoreRecoveryCandidate).not.toHaveBeenCalled();
      expect(t.maintenanceQuiesce).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "leaves all recorder methods untouched with disabled recording (dormant ports: %s)",
    async (dormantPorts) => {
      const { invoke, recorder, switching, existingResumes } = await fixture({
        enabled: false,
        dormantPorts,
      });
      await expect(invoke()).resolves.toEqual({ ok: true, value: ready });
      for (const method of Object.values(recorder))
        expect(method).not.toHaveBeenCalled();
      expect(switching.currentBindingToken).not.toHaveBeenCalled();
      expect(switching.readLifecycleSnapshot).not.toHaveBeenCalled();
      for (const resume of existingResumes)
        expect(resume).toHaveBeenCalledExactlyOnceWith(true);
    },
  );

  it("再開の後始末が切替の期限に間に合わなければ Native を開き直さない", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    let finish!: (
      result: Awaited<ReturnType<typeof f.recorder.beginSwitch>>,
    ) => void;
    f.recorder.beginSwitch.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    f.recorder.hasPendingResume.mockReturnValueOnce(true);
    const result = f.invoke();
    await vi.advanceTimersByTimeAsync(25);
    expect(await result).toMatchObject({ ok: false });
    expect(f.openWorkspace).not.toHaveBeenCalled();
    finish({ unsettled: [], resume: f.resume });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.resume).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("retires AgentRun after an observed ready Open and before the existing leases resume", async () => {
    const { invoke, order, recorder, existingResumes } = await fixture();
    await expect(invoke()).resolves.toEqual({ ok: true, value: ready });
    expect(order).toEqual([
      "mastra",
      "recorder-begin",
      "dispatch",
      "observe",
      "recorder-resume:true",
      "recover",
      "mastra-resume",
      "maintenance-resume",
      "freshness-resume",
    ]);
    expect(recorder.recoverWorkspace).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 42,
    });
    for (const resume of existingResumes)
      expect(resume).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("keeps AgentRun intact on not-admitted while the existing leases see ok", async () => {
    const value = { status: "not-admitted" };
    const { invoke, resume, recorder, switching, existingResumes } =
      await fixture({ value });
    switching.readLifecycleSnapshot.mockResolvedValueOnce({
      ...ready.lifecycle,
      schemaVersion: 1,
      status: "ready",
      activation: "ready",
      bindingToken: "old-binding",
    });
    await expect(invoke()).resolves.toEqual({ ok: true, value });
    expect(switching.readLifecycleSnapshot).toHaveBeenCalledExactlyOnceWith();
    expect(resume).toHaveBeenCalledExactlyOnceWith(false);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
    for (const existing of existingResumes)
      expect(existing).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("aborts AgentRun and rolls back the existing leases if dispatch is not reached", async () => {
    const {
      invoke,
      openWorkspace,
      resume,
      recorder,
      switching,
      existingResumes,
    } = await fixture({ failBeforeDispatch: true });
    await expect(invoke()).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("reconcile failed"),
    });
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalledExactlyOnceWith(false);
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();
    expect(switching.readLifecycleSnapshot).not.toHaveBeenCalled();
    for (const existing of existingResumes)
      expect(existing).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("classifies a failed Open without changing the existing leases' false argument", async () => {
    const { invoke, openWorkspace, resume, switching, existingResumes } =
      await fixture();
    openWorkspace.mockRejectedValueOnce(new Error("native open failed"));
    switching.readLifecycleSnapshot.mockResolvedValueOnce({
      schemaVersion: 1,
      revision: 5,
      status: "ready",
      bindingToken: "old-binding",
      activation: "ready",
    });
    await expect(invoke()).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("native open failed"),
    });
    expect(resume).toHaveBeenCalledExactlyOnceWith(false);
    expect(switching.readLifecycleSnapshot).toHaveBeenCalledExactlyOnceWith();
    for (const existing of existingResumes)
      expect(existing).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("preserves the Open envelope when recorder lease acquisition fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { invoke, recorder, resume, existingResumes } = await fixture();
    recorder.beginSwitch.mockRejectedValueOnce(new Error("/private/run-id"));
    await expect(invoke()).resolves.toEqual({ ok: true, value: ready });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "AGENT_RUN_SWITCH_BEGIN_FAILED",
    );
    expect(resume).not.toHaveBeenCalled();
    expect(recorder.recoverWorkspace).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 42,
    });
    for (const existing of existingResumes)
      expect(existing).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("settles a late recorder lease using the completed Open result", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { invoke, recorder, resume, switching } = await fixture();
    type Lease = Awaited<ReturnType<typeof recorder.beginSwitch>>;
    let deliver!: (lease: Lease) => void;
    recorder.beginSwitch.mockReturnValueOnce(
      new Promise<Lease>((resolve) => {
        deliver = resolve;
      }),
    );
    const invocation = invoke();
    await vi.advanceTimersByTimeAsync(switching.leaseDeadlineMs);
    await expect(invocation).resolves.toEqual({ ok: true, value: ready });
    expect(resume).not.toHaveBeenCalled();
    expect(recorder.recoverWorkspace).not.toHaveBeenCalled();

    deliver({ resume, unsettled: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledExactlyOnceWith(true);
    expect(recorder.recoverWorkspace).toHaveBeenCalledExactlyOnceWith({
      minActivityAgeSecs: 42,
    });
  });
});

describe("NIR-1 router sender binding", () => {
  it("routes every manual license mutation through the main scheduler seam", async () => {
    const runManualOperation = vi.fn(
      (operation: () => Promise<unknown>): Promise<unknown> => operation(),
    );
    const licenseValidation = {
      runManualOperation<T>(operation: () => Promise<T>): Promise<T> {
        return runManualOperation(operation) as Promise<T>;
      },
    };
    const state = JSON.stringify({ status: "license_active" });
    const backend = {
      activateLicense: vi.fn(async () => state),
      revalidateLicense: vi.fn(async () => state),
      deactivateLicense: vi.fn(async () => state),
      getLicenseState: vi.fn(async () => state),
    };
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      undefined,
      licenseValidation,
    );

    for (const [command, args] of [
      ["activate_license", { key: "test-license-key" }],
      ["revalidate_license", {}],
      ["deactivate_license", {}],
    ] as const) {
      const envelope = await invokeHandler()(
        { sender: { id: 42 } },
        command,
        args,
      );
      expect(envelope.ok, command).toBe(true);
    }
    expect(runManualOperation).toHaveBeenCalledTimes(3);

    const stateEnvelope = await invokeHandler()(
      { sender: { id: 42 } },
      "get_license_state",
      {},
    );
    expect(stateEnvelope.ok).toBe(true);
    expect(runManualOperation).toHaveBeenCalledTimes(3);
    expect(backend.getLicenseState).toHaveBeenCalledOnce();
  });

  it("returns a denied egress route as an envelope before Native dispatch", async () => {
    const sendChatMessage = vi.fn();
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => ({
        profileId: "profile-1",
        callerId: "main-caller-1",
        callerEpoch: 2,
        senderId: 42,
        workspaceId: null,
        sessionId: "session-1",
      })),
      assertInvoke: vi.fn(() => {
        throw new Error("D2A_EGRESS_DENIED: old-external-ai");
      }),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      { sendChatMessage } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42 } },
      "send_chat_message",
      {},
    );

    expect(envelope).toEqual({
      ok: false,
      error: "D2A_EGRESS_DENIED: old-external-ai",
    });
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it("replaces renderer identity with the main-issued caller before Native dispatch", async () => {
    const saveAiSettings = vi.fn(async () => undefined);
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "session-1",
    };
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      { saveAiSettings } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42 } },
      "save_ai_settings",
      { settings: {}, callerIdentity: { callerId: "renderer-forged" } },
    );

    expect(envelope.ok).toBe(true);
    expect(profileEgress.issueCallerIdentity).toHaveBeenCalledWith(42);
    expect(profileEgress.assertInvoke).toHaveBeenCalledWith(
      "save_ai_settings",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(saveAiSettings).toHaveBeenCalledWith({});
  });

  it("hands a trusted unchanged restore proof to the main profile gate", async () => {
    const outcome = {
      status: "unchanged",
      operationOutcome: "failed",
      contentEffect: "none",
      lifecycle: {
        schemaVersion: 1,
        revision: 3,
        status: "ready",
        bindingToken: "bnd-normal-ready",
        activation: "ready",
      },
    } as const;
    const restoreBackup = vi.fn(async () => JSON.stringify(outcome));
    const observeWorkspaceLifecycleResult = vi.fn();
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => ({
        profileId: "profile-1",
        callerId: "main-caller-1",
        callerEpoch: 2,
        senderId: 42,
        workspaceId: "/workspace-normal",
        sessionId: "session-1",
      })),
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
      observeWorkspaceLifecycleResult,
    };
    registerIpcRouter(
      { restoreBackup } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42 } },
      "restore_backup",
      { fileName: "grimodex-test.db" },
    );

    expect(envelope).toEqual({ ok: true, value: outcome });
    expect(observeWorkspaceLifecycleResult).toHaveBeenCalledOnce();
    expect(observeWorkspaceLifecycleResult).toHaveBeenCalledWith(outcome);
  });

  it("runs the dedicated typed cold reader through D2a at entry and return", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: "/workspace-1",
      sessionId: "session-1",
    };
    const typedRead = vi.fn(async () =>
      JSON.stringify({
        status: "available",
        result: {
          projectId: "project-1",
          revisionId: "revision-1",
          bundle: { entities: [], relations: [] },
        },
      }),
    );
    const assertPlaintextPublication = vi.fn(() => {
      throw new Error("D2A_EGRESS_DENIED: plaintext-publication");
    });
    const profileEgress = {
      restricted: false,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication,
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      {
        nir1EntityRelationRevisionRead: typedRead,
        nir1EntityRelationBulkReviewList: typedRead,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42 } },
      "nir1_entity_relation_revision_read",
      {
        expectedWorkspacePath: "/workspace-1",
        projectId: "project-1",
        revisionId: "revision-1",
        callerIdentity: { callerId: "renderer-forged" },
      },
    );

    expect(envelope).toEqual({
      ok: false,
      error: "D2A_EGRESS_DENIED: plaintext-publication",
    });
    // The Main-issued identity (never the renderer's forged one) travels as
    // the trailing argument, not inside the deny-unknown-fields request.
    expect(typedRead).toHaveBeenCalledExactlyOnceWith(
      {
        expectedWorkspacePath: "/workspace-1",
        projectId: "project-1",
        revisionId: "revision-1",
      },
      JSON.stringify(identity),
    );
    expect(profileEgress.assertInvoke).toHaveBeenCalledWith(
      "nir1_entity_relation_revision_read",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(assertPlaintextPublication).toHaveBeenCalledWith(
      "nir1_entity_relation_revision_read",
      expect.objectContaining({ callerIdentity: identity }),
    );
    const command = "nir1_entity_relation_bulk_review_list";
    const page = {
      expectedWorkspacePath: "/workspace-1",
      projectId: "project-1",
      cursor: null,
      limit: 50,
    };
    expect(
      await invokeHandler()({ sender: { id: 42 } }, command, page),
    ).toEqual(envelope);
    expect(typedRead).toHaveBeenLastCalledWith(page, JSON.stringify(identity));
    for (const check of [
      profileEgress.assertInvoke,
      assertPlaintextPublication,
    ]) {
      expect(check).toHaveBeenCalledWith(
        command,
        expect.objectContaining({ callerIdentity: identity }),
      );
    }
  });

  it("runs typed prepare and target/current typed reads through D2a at both boundaries", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: "/workspace-1",
      sessionId: "session-1",
    };
    const prepare = vi.fn(async () =>
      JSON.stringify({
        runId: "run-1",
        status: "draft",
        receipt: {
          proposalSetId: "set-1",
          proposalId: "proposal-1",
          revisionId: "revision-1",
          status: "unreviewed",
        },
      }),
    );
    const readCurrent = vi.fn(async () =>
      JSON.stringify({ status: "draft", result: {} }),
    );
    const restore = vi.fn(async () =>
      JSON.stringify({
        runId: "run-1",
        response: {
          status: "unavailable",
          result: { reason: "source-revision-changed" },
        },
      }),
    );
    const assertPlaintextPublication = vi.fn((command: string) => {
      if (command === "nir1_entity_relation_revision_prepare") return;
      throw new Error("D2A_EGRESS_DENIED: plaintext-publication");
    });
    const profileEgress = {
      restricted: false,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication,
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      {
        nir1EntityRelationRevisionPrepare: prepare,
        nir1EntityRelationRevisionReadCurrent: readCurrent,
        nir1EntityRelationRevisionRestore: restore,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const workspaceBinding = {
      authorityId: "authority-1",
      generation: 1,
      authorityInstanceId: "1",
    };
    const prepareArgs = {
      payload: {
        projectId: "project-1",
        sceneId: "scene-1",
        entityIds: ["entity-1"],
        relationIds: [],
      },
      workspaceBinding,
    };
    const prepareEnvelope = await invokeHandler()(
      { sender: { id: 42 } },
      "nir1_entity_relation_revision_prepare",
      prepareArgs,
    );
    expect(prepareEnvelope).toEqual({
      ok: true,
      value: {
        runId: "run-1",
        status: "draft",
        receipt: {
          proposalSetId: "set-1",
          proposalId: "proposal-1",
          revisionId: "revision-1",
          status: "unreviewed",
        },
      },
    });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      prepareArgs.payload,
      workspaceBinding,
    );

    const currentArgs = {
      expectedWorkspacePath: "/workspace-1",
      projectId: "project-1",
      runId: "run-1",
    };
    const currentEnvelope = await invokeHandler()(
      { sender: { id: 42 } },
      "nir1_entity_relation_revision_read_current",
      currentArgs,
    );
    expect(currentEnvelope).toEqual({
      ok: false,
      error: "D2A_EGRESS_DENIED: plaintext-publication",
    });
    expect(readCurrent).toHaveBeenCalledExactlyOnceWith(
      currentArgs,
      JSON.stringify(identity),
    );
    const restoreArgs = {
      expectedWorkspacePath: "/workspace-1",
      projectId: "project-1",
      entityId: "entity-1",
      relationId: null,
    };
    const restoreEnvelope = await invokeHandler()(
      { sender: { id: 42 } },
      "nir1_entity_relation_revision_restore",
      restoreArgs,
    );
    expect(restoreEnvelope).toEqual({
      ok: false,
      error: "D2A_EGRESS_DENIED: plaintext-publication",
    });
    expect(restore).toHaveBeenCalledExactlyOnceWith(
      restoreArgs,
      JSON.stringify(identity),
    );
    expect(profileEgress.assertInvoke).toHaveBeenNthCalledWith(
      1,
      "nir1_entity_relation_revision_prepare",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(profileEgress.assertInvoke).toHaveBeenNthCalledWith(
      2,
      "nir1_entity_relation_revision_read_current",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(profileEgress.assertInvoke).toHaveBeenNthCalledWith(
      3,
      "nir1_entity_relation_revision_restore",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(assertPlaintextPublication).toHaveBeenNthCalledWith(
      1,
      "nir1_entity_relation_revision_prepare",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(assertPlaintextPublication).toHaveBeenNthCalledWith(
      2,
      "nir1_entity_relation_revision_read_current",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(assertPlaintextPublication).toHaveBeenNthCalledWith(
      3,
      "nir1_entity_relation_revision_restore",
      expect.objectContaining({ callerIdentity: identity }),
    );
  });

  it("does not return an admitted plaintext read while profile activation drains", async () => {
    const initialStatus = {
      profileId: "profile-1",
      callerEpoch: 4,
      restricted: false,
      handlesInvalidated: false,
      inFlightStopped: true,
      sqlPolicy: nativeSqlPolicyV3(),
    };
    const activatedStatus = {
      ...initialStatus,
      profileId: "profile-activated",
      callerEpoch: 5,
      restricted: true,
      handlesInvalidated: true,
    };
    let resolveReader!: (value: string | PromiseLike<string>) => void;
    const readerResponse = new Promise<string>((resolve) => {
      resolveReader = resolve;
    });
    const narrativeExtractionClaimTask = vi.fn(() => readerResponse);
    const profileActivationCommit = vi.fn(async () =>
      JSON.stringify(activatedStatus),
    );
    const backend = {
      initializeProfileEgress: vi.fn(async () => JSON.stringify(initialStatus)),
      profileActivationCommit,
      registerProfileEgressCaller: vi.fn(),
      invalidateProfileEgressCallers: vi.fn(),
      narrativeExtractionClaimTask,
    };
    const profileEgress = await createProfileEgressGate(
      backend as unknown as NapiBackendLike,
    );
    let releaseDrain!: () => void;
    const drain = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDrain = resolve;
        }),
    );
    profileEgress.registerMainEgressParticipant("reader-drain", drain);
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    // `narrative_extraction_claim_task` publishes task plaintext, so it is
    // plaintext-publication (an own-data-read such as `..._get_run` would
    // complete without re-authorization, K3/2 Q-1).
    const pendingReader = invokeHandler()(
      { sender: { id: 42 } },
      "narrative_extraction_claim_task",
      {
        payload: { runId: "run-1", projectId: "project-1" },
        workspaceBinding: {
          authorityId: "authority-1",
          generation: 1,
          authorityInstanceId: "1",
        },
      },
    );
    await vi.waitFor(() =>
      expect(narrativeExtractionClaimTask).toHaveBeenCalledOnce(),
    );

    const activation = activateGateForTest(profileEgress);
    await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
    expect(profileEgress.restricted).toBe(true);
    expect(profileActivationCommit).not.toHaveBeenCalled();

    resolveReader(JSON.stringify({ secret: "D2A_PLAINTEXT_SENTINEL" }));
    const envelope = await pendingReader;
    expect(envelope.ok).toBe(false);
    if (!envelope.ok) {
      expect(envelope.error).toMatch(
        /^D2A_EGRESS_DENIED: plaintext-publication/u,
      );
      expect(envelope.error).not.toContain("D2A_PLAINTEXT_SENTINEL");
    }

    releaseDrain();
    await activation;
  });

  it("preserves Native opaque committed receipts for single and batch DB writes", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "session-1",
    };
    const assertPlaintextPublication = vi.fn(() => {
      throw new Error("D2A_EGRESS_DENIED: plaintext-publication");
    });
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication,
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    const backend = {
      dbExecute: vi.fn(async () =>
        JSON.stringify({ rows: [], committed: true }),
      ),
      dbExecuteBatch: vi.fn(async () =>
        JSON.stringify({ rows: [], committed: true }),
      ),
    };
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const single = await invokeHandler()({ sender: { id: 42 } }, "db_execute", {
      sql: "UPDATE chat_sessions SET title = ? WHERE id = ?",
      params: ["next", "session-1"],
      method: "run",
    });
    const batch = await invokeHandler()(
      { sender: { id: 42 } },
      "db_execute_batch",
      {
        statements: [
          {
            sql: "UPDATE chat_sessions SET title = ? WHERE id = ?",
            params: ["next", "session-1"],
            method: "run",
          },
        ],
      },
    );

    expect(single).toEqual({
      ok: true,
      value: { rows: [], committed: true },
    });
    expect(batch).toEqual({
      ok: true,
      value: { rows: [], committed: true },
    });
    expect(assertPlaintextPublication).not.toHaveBeenCalled();

    backend.dbExecute.mockResolvedValueOnce(
      JSON.stringify({ rows: [], committed: true, unexpected: true }),
    );
    const malformedReceipt = await invokeHandler()(
      { sender: { id: 42 } },
      "db_execute",
      {
        sql: "UPDATE chat_sessions SET title = ? WHERE id = ?",
        params: ["next", "session-1"],
        method: "run",
      },
    );
    expect(malformedReceipt).toEqual({
      ok: false,
      error: "D2A_EGRESS_DENIED: plaintext-publication",
    });
    expect(assertPlaintextPublication).toHaveBeenCalledOnce();
  });

  it("converts successful Native mutation results to opaque receipts when main closes publication", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "session-1",
    };
    const assertPlaintextPublication = vi.fn(() => {
      throw new Error("D2A_EGRESS_DENIED: plaintext-publication");
    });
    const nativeMutation = JSON.stringify({
      rows: [{ secret: "D2A_PLAINTEXT_SENTINEL" }],
      __grimodexDbResultKind: "committed-mutation",
    });
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication,
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    const backend = {
      dbExecute: vi.fn(async () => nativeMutation),
      dbExecuteBatch: vi.fn(async () => nativeMutation),
    };
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const single = await invokeHandler()({ sender: { id: 42 } }, "db_execute", {
      sql: "UPDATE chat_sessions SET title = ? WHERE id = ?",
      params: ["next", "session-1"],
      method: "run",
    });
    const batch = await invokeHandler()(
      { sender: { id: 42 } },
      "db_execute_batch",
      {
        statements: [
          {
            sql: "UPDATE chat_sessions SET title = ? WHERE id = ?",
            params: ["next", "session-1"],
            method: "run",
          },
        ],
      },
    );

    expect(single).toEqual({
      ok: true,
      value: { rows: [], committed: true },
    });
    expect(batch).toEqual({
      ok: true,
      value: { rows: [], committed: true },
    });
    expect(assertPlaintextPublication).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(single)).not.toContain("D2A_PLAINTEXT_SENTINEL");
    expect(JSON.stringify(batch)).not.toContain("D2A_PLAINTEXT_SENTINEL");
  });

  it("strips the Native mutation marker while preserving rows when publication remains allowed", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "session-1",
    };
    const assertPlaintextPublication = vi.fn();
    const backend = {
      dbExecute: vi.fn(async () =>
        JSON.stringify({
          rows: [{ id: "created-1" }],
          __grimodexDbResultKind: "committed-mutation",
        }),
      ),
      dbExecuteBatch: vi.fn(async () => JSON.stringify({ rows: [] })),
    };
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      {
        restricted: false,
        unavailable: false,
        issueCallerIdentity: vi.fn(() => identity),
        assertInvoke: vi.fn(),
        assertPlaintextPublication,
        allowsBackendEvent: vi.fn(() => true),
        assertExternalUrl: vi.fn(),
        registerMainEgressParticipant: vi.fn(),
      },
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42 } },
      "db_execute",
      {
        sql: "INSERT INTO app_settings (key, value) VALUES (?, ?) RETURNING key",
        params: ["new-key", "new-value"],
        method: "all",
      },
    );

    expect(envelope).toEqual({
      ok: true,
      value: { rows: [{ id: "created-1" }] },
    });
    expect(assertPlaintextPublication).toHaveBeenCalledOnce();
    expect(JSON.stringify(envelope)).not.toContain("__grimodexDbResultKind");
  });

  it("逐次経路は file 型 URL のある本文を Native に送らない", async () => {
    let fetches = 0;
    const server = createServer((_request, response) => {
      fetches += 1;
      response.end("fixture");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("server unavailable");
    const nativeSend = vi.fn(async () => undefined);
    registerIpcRouter(
      {
        getAiSettings: vi.fn(async () =>
          JSON.stringify({ provider: "openai" }),
        ),
        sendChatMessageStream: nativeSend,
      } as unknown as NapiBackendLike,
      {},
      { resolveApiKeyForRequest: vi.fn(() => "fixture") },
      undefined,
      { active: false },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { open: true, singleShotRoundTrip: vi.fn(runRoundTrip) } as never,
    );

    try {
      const envelope = await invokeHandler()(
        { sender: { id: 42 } },
        "send_chat_message_stream",
        {
          streamId: "execution",
          messages: [
            {
              role: "user",
              content: "fixture",
              parts: [
                { type: "file", url: `http://127.0.0.1:${address.port}/file` },
              ],
            },
          ],
          auditContext: {
            expectedWorkspacePath: "/workspace",
            projectId: "project",
            operationId: "operation",
            executionId: "execution",
            parentExecutionId: null,
            pathId: "synopsis",
          },
        },
      );

      expect(envelope).toMatchObject({ ok: false });
      expect(fetches).toBe(0);
      expect(nativeSend).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it.each([false, true])(
    "逐次経路の門 %s に応じて Native へ送る",
    async (open) => {
      const nativeSend = vi.fn(async (_args: unknown) => undefined);
      const roundTrip = vi.fn(
        async (input: Parameters<typeof runRoundTrip>[0]) => {
          const response = await input.send(input.request, {
            signal: input.signal,
          });
          expect(response).toEqual({ blocks: [], stopReason: "end_turn" });
        },
      );
      registerIpcRouter(
        {
          getAiSettings: vi.fn(async () =>
            JSON.stringify({ provider: "openai" }),
          ),
          sendChatMessageStream: nativeSend,
        } as unknown as NapiBackendLike,
        {},
        { resolveApiKeyForRequest: vi.fn(() => "fixture") },
        undefined,
        { active: false },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { open, singleShotRoundTrip: roundTrip } as never,
      );

      const streamArgs = {
        streamId: "execution",
        messages: [{ role: "user", content: "fixture" }],
        auditContext: {
          expectedWorkspacePath: "/workspace",
          projectId: "project",
          operationId: "operation",
          executionId: "execution",
          parentExecutionId: null,
          pathId: "synopsis",
        },
      };
      const envelope = await invokeHandler()(
        { sender: { id: 42 } },
        "send_chat_message_stream",
        streamArgs,
      );

      expect(envelope).toEqual({ ok: true, value: null });
      expect(roundTrip).toHaveBeenCalledTimes(open ? 1 : 0);
      expect(nativeSend).toHaveBeenCalledOnce();
      expect(nativeSend.mock.calls[0]?.[0]).toEqual(streamArgs);
    },
  );

  it.each([false, true])(
    "inline は門 %s で送信だけを切り替え、中断は同じ Native に渡す",
    async (open) => {
      vi.spyOn(mastraGate, "openMastraAgentTurnGate").mockReturnValue(open);
      const run = vi.fn(runRoundTrip);
      const load = vi
        .spyOn(mastraLoader, "loadMastraRoundTrip")
        .mockReturnValue(run);
      const settings = { provider: "ollama", model: "fixture-model" };
      const stream = deferred<void>();
      const sendInlineAiStream = vi.fn(() => stream.promise);
      const abortInlineAiStream = vi.fn(async () => {
        stream.resolve();
        return true;
      });
      registerIpcRouter(
        {
          getAiSettings: async () => JSON.stringify(settings),
          sendInlineAiStream,
          abortInlineAiStream,
        } as unknown as NapiBackendLike,
        {},
        { resolveApiKeyForRequest: () => "fixture" },
      );
      const streamId = "inline-execution";
      const request = {
        streamId,
        messages: [{ role: "user", content: "本文" }],
        provider: null,
        model: null,
        apiVariant: null,
        endpointId: null,
        auditContext: {
          expectedWorkspacePath: "/workspace",
          projectId: "project",
          operationId: "operation",
          executionId: streamId,
          parentExecutionId: null,
          pathId: "inline_ai_stream",
        },
      };
      const invoke = invokeHandler();
      const event = { sender: { id: 42 } };
      const pending = invoke(event, "send_inline_ai_stream", request);
      await vi.waitFor(() => expect(sendInlineAiStream).toHaveBeenCalledOnce());
      expect(
        await invoke(event, "abort_inline_ai_stream", { streamId }),
      ).toEqual({
        ok: true,
        value: {
          abortCommandAcknowledged: true,
          transportTerminationObserved: true,
        },
      });
      expect(abortInlineAiStream).toHaveBeenCalledExactlyOnceWith(streamId);
      expect(await pending).toEqual({ ok: true, value: null });
      expect(load).toHaveBeenCalledTimes(open ? 1 : 0);
      expect(run).toHaveBeenCalledTimes(open ? 1 : 0);
      expect(sendInlineAiStream).toHaveBeenCalledExactlyOnceWith(
        request,
        settings,
        "fixture",
      );
    },
  );

  describe("単発送信の 1 往復", () => {
    const args = {
      messages: [{ role: "user", content: "fixture" }],
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      provider: "openai",
      model: "fixture-model",
      apiVariant: null,
      endpointId: null,
      auditContext: {
        expectedWorkspacePath: "/workspace",
        projectId: "project",
        operationId: "operation",
        executionId: "execution",
        parentExecutionId: null,
        pathId: "synopsis",
      },
    };
    const reply = {
      blocks: [{ type: "text", content: "answer" }],
      stopReason: "end_turn",
      inputTokens: 5,
      outputTokens: 2,
      cost: 0.1,
    };
    function setup(open: boolean, journey = false) {
      const gate = vi
        .spyOn(mastraGate, "openMastraAgentTurnGate")
        .mockReturnValueOnce(open)
        .mockReturnValue(!open);
      const run = vi.fn(runRoundTrip);
      const load = vi
        .spyOn(mastraLoader, "loadMastraRoundTrip")
        .mockReturnValue(run);
      const settings = {
        provider: "anthropic",
        openaiCompatibleEndpoints: [{ id: "selected" }],
      };
      const identity = {
        profileId: "profile-1",
        callerId: "caller",
        callerEpoch: 2,
        senderId: 42,
        workspaceId: null,
        sessionId: "session",
      };
      const send = vi
        .fn<NapiBackendLike["sendChatMessage"]>()
        .mockResolvedValue(JSON.stringify(reply));
      const audit = vi.fn();
      const key = vi.fn(() => "fixture");
      const getAiSettings = vi.fn(async () => JSON.stringify(settings));
      const backend = {
        getAiSettings,
        sendChatMessage: send,
        aiAuditAppendBatch: audit,
      } as unknown as NapiBackendLike;
      registerIpcRouter(
        wrapBackendForProductJourneyAi(backend, journey),
        {},
        { resolveApiKeyForRequest: key },
        undefined,
        { active: false },
        {
          restricted: false,
          unavailable: false,
          issueCallerIdentity: () => identity,
          assertInvoke: vi.fn(),
          assertPlaintextPublication: vi.fn(),
          allowsBackendEvent: () => true,
          assertExternalUrl: vi.fn(),
          registerMainEgressParticipant: vi.fn(),
        },
      );
      const handler = invokeHandler();
      const invoke = (data: unknown = args) =>
        handler({ sender: { id: 42 } }, "send_chat_message", data);
      return {
        invoke,
        gate,
        load,
        run,
        send,
        audit,
        settings,
        key,
        getAiSettings,
        identity,
      };
    }

    it("閉なら読込・env 固定なしで同じ引数を一度だけ渡す", async () => {
      const pin = vi
        .spyOn(mastraEnv, "applyMastraEnvPin")
        .mockImplementation(() => {
          throw new Error("unexpected env pin");
        });
      const { invoke, send, gate, load, settings, identity } = setup(false);
      expect(await invoke()).toStrictEqual({ ok: true, value: reply });
      expect(send).toHaveBeenCalledExactlyOnceWith(args, settings, "fixture");
      expect(
        Object.getOwnPropertyDescriptor(
          send.mock.calls[0][0],
          "callerIdentity",
        ),
      ).toStrictEqual({
        value: identity,
        enumerable: false,
        configurable: true,
        writable: false,
      });
      expect(gate).toHaveBeenCalledOnce();
      expect(load).not.toHaveBeenCalled();
      expect(pin).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "開閉 %s で接続先の照合値だけを外し、呼び出し元の情報は保つ",
      async (open) => {
        const { invoke, send, settings, identity } = setup(open);
        Object.assign(settings.openaiCompatibleEndpoints[0], {
          baseUrl: "https://example.org/v1",
        });
        const data = {
          ...args,
          provider: "openai-compatible",
          endpointId: "selected",
        };
        expect(
          await invoke({
            ...data,
            expectedOpenaiCompatibleBaseUrl: "https://example.org/v1",
          }),
        ).toStrictEqual({ ok: true, value: reply });
        expect(send).toHaveBeenCalledExactlyOnceWith(data, settings, "fixture");
        expect(send.mock.calls[0][0]).not.toHaveProperty(
          "expectedOpenaiCompatibleBaseUrl",
        );
        expect(send.mock.calls[0][0]).toHaveProperty(
          "callerIdentity",
          identity,
        );
      },
    );

    it.each([
      ["素", {}],
      [
        "thinking",
        {
          messages: [{ role: "system", content: "prefix" }, ...args.messages],
          thinking: { type: "enabled", budgetTokens: 1024 },
          systemCacheSegments: ["prefix"],
          systemVolatileTail: null,
        },
      ],
      ["出力上限", { requestMaxOutputTokens: 256 }],
      [
        "Ollama",
        {
          provider: "ollama",
          expectedOllamaEndpoint: "http://localhost:11434",
        },
      ],
      [
        "A/B",
        {
          provider: "openai-compatible",
          apiVariant: "responses",
          endpointId: "selected",
          auditContext: { ...args.auditContext, pathId: "ab_chat" },
        },
      ],
    ] as const)("開なら %s の引数と監査情報を保つ", async (_, options) => {
      const data = { ...args, ...options };
      const {
        invoke,
        send,
        run,
        load,
        gate,
        settings,
        key,
        getAiSettings,
        identity,
        audit,
      } = setup(true);
      expect(await invoke(data)).toStrictEqual({ ok: true, value: reply });
      expect(gate).toHaveBeenCalledOnce();
      expect(load).toHaveBeenCalledExactlyOnceWith(true);
      expect(run).toHaveBeenCalledOnce();
      const [input] = run.mock.calls[0];
      expect(input.mode).toBe("generate");
      expect(input.signal.aborted).toBe(false);
      expect(input.settingsProvider).toBe(settings.provider);
      expect(getAiSettings).toHaveBeenCalledOnce();
      expect(key).toHaveBeenCalledExactlyOnceWith(
        settings,
        data.provider,
        data.endpointId,
      );
      expect(send).toHaveBeenCalledExactlyOnceWith(data, settings, "fixture");
      const [received] = send.mock.calls[0];
      expect(received).toBe(input.request);
      expect(JSON.stringify(received)).toBe(JSON.stringify(data));
      expect(Object.keys(input.request)).toEqual(Object.keys(data));
      expect(
        Object.getOwnPropertyDescriptor(received, "callerIdentity"),
      ).toStrictEqual({
        value: identity,
        enumerable: false,
        configurable: true,
        writable: false,
      });
      expect(input.request.auditContext).toBe(data.auditContext);
      expect(audit).not.toHaveBeenCalled();
    });

    it("不正な message を Native へ送信しない", async () => {
      let requests = 0;
      const server = createServer((_request, response) => {
        requests++;
        response.end("not reached");
      });
      server.listen(0);
      await once(server, "listening");
      const address = server.address();
      expect(address && typeof address !== "string").toBe(true);
      const url = `http://127.0.0.1:${(address as { port: number }).port}/`;
      const { invoke, send, run } = setup(true);
      try {
        for (const content of [
          [{ type: "image", image: url }],
          [{ type: "file", data: url, mediaType: "image/png" }],
        ]) {
          const result = await invoke({
            ...args,
            messages: [{ role: "user", content }],
          });
          expect(result).toMatchObject({ ok: false });
        }
        expect(send).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(requests).toBe(0);
      } finally {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    });

    it.each(["narrative_observation_extract", "narrative_event_synthesize"])(
      "%s は Mastra を通って一度だけ送る",
      async (pathId) => {
        const { invoke, run, send, audit } = setup(true);
        const data = {
          ...args,
          auditContext: { ...args.auditContext, pathId },
        };
        expect(await invoke(data)).toStrictEqual({ ok: true, value: reply });
        expect(run).toHaveBeenCalledOnce();
        expect(run.mock.calls[0][0].request.auditContext).toBe(
          data.auditContext,
        );
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0]).toBe(run.mock.calls[0][0].request);
        expect(audit).not.toHaveBeenCalled();
      },
    );

    it.each([
      { blocks: [] },
      { blocks: [{ type: "thinking", content: "thought", signature: "s" }] },
    ])("本文のない応答もそのまま返す: $blocks", async ({ blocks }) => {
      const { invoke, run, send } = setup(true);
      const value = { ...reply, blocks };
      send.mockResolvedValueOnce(JSON.stringify(value));
      expect(await invoke()).toStrictEqual({ ok: true, value });
      expect(run).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    });

    it.each([false, true])(
      "開閉 %s で失敗の値と取消コードを保つ",
      async (open) => {
        const { invoke, send, gate, run, load } = setup(open);
        const value = { reason: "busy" };
        send
          .mockRejectedValueOnce(new WireErrorValue(value, "busy"))
          .mockRejectedValueOnce(new Error("IPC_DERIVED_CANCELLED: stopped"));
        expect(await invoke()).toStrictEqual({
          ok: false,
          error: "busy",
          errorValue: value,
        });
        const error = "IPC_DERIVED_CANCELLED: stopped";
        expect(await invoke()).toStrictEqual({
          ok: false,
          error,
          errorInfo: {
            code: "IPC_DERIVED_CANCELLED",
            message: error,
            outcome: "failed",
            retryable: true,
          },
        });
        expect(gate).toHaveBeenCalledOnce();
        expect(load).toHaveBeenCalledTimes(open ? 2 : 0);
        expect(run).toHaveBeenCalledTimes(open ? 2 : 0);
        expect(send).toHaveBeenCalledTimes(2);
      },
    );

    it("読込や生成が失敗したら別の送信をしない", async () => {
      const { invoke, load, run, send, gate } = setup(true);
      load.mockImplementationOnce(() => {
        throw new Error("load failed");
      });
      run.mockRejectedValueOnce(new Error("generate failed"));
      expect(await invoke()).toEqual({ ok: false, error: "load failed" });
      expect(await invoke()).toEqual({ ok: false, error: "generate failed" });
      expect(gate).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    });

    it("偽の AI を通し実送信は呼ばない", async () => {
      const { invoke, run, send } = setup(true, true);
      expect(await invoke()).toMatchObject({
        ok: true,
        value: { blocks: [{ type: "text", content: "Product Journey" }] },
      });
      expect(run).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      { role: "user", content: [] },
      { role: "user", content: "text", parts: [] },
    ])("SDK にはテキスト形式の履歴だけを渡す: %o", async (message) => {
      const { invoke, run, send } = setup(true);
      expect(await invoke({ ...args, messages: [message] })).toMatchObject({
        ok: false,
      });
      expect(run).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("本文の型を確認し、余分な key を拒む", async () => {
      const invalid = setup(true);
      expect(
        await invalid.invoke({
          ...args,
          messages: [{ role: "user", content: [] }],
        }),
      ).toMatchObject({ ok: false });
      expect(invalid.run).not.toHaveBeenCalled();

      const extraKey = setup(true);
      expect(
        await extraKey.invoke({
          ...args,
          messages: [{ role: "user", content: "text", parts: [] }],
        }),
      ).toMatchObject({ ok: false });
      expect(extraKey.run).not.toHaveBeenCalled();
      expect(extraKey.send).not.toHaveBeenCalled();
    });

    it("単発で file 型 URL のある本文を処理しない", async () => {
      let fetches = 0;
      const server = createServer((_request, response) => {
        fetches += 1;
        response.end("fixture");
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("server unavailable");
      const fixture = setup(true);
      try {
        const result = await fixture.invoke({
          ...args,
          messages: [
            {
              role: "user",
              content: "text",
              parts: [
                { type: "file", url: `http://127.0.0.1:${address.port}/file` },
              ],
            },
          ],
        });
        expect(result).toMatchObject({ ok: false });
        expect(fetches).toBe(0);
        expect(fixture.run).not.toHaveBeenCalled();
        expect(fixture.send).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    });
  });

  it("send_agent_message は開閉で送信先を選ぶ", async () => {
    const settings = { provider: "openai", model: "fixture-model" };
    const response = {
      blocks: [{ type: "text", content: "answer" }],
      stopReason: "end_turn",
    };
    const sendAgentMessage = vi
      .fn<NonNullable<NapiBackendLike["sendAgentMessage"]>>()
      .mockResolvedValue(JSON.stringify(response));
    const gate = vi
      .spyOn(mastraGate, "openMastraAgentTurnGate")
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const load = vi
      .spyOn(mastraLoader, "loadMastraRoundTrip")
      .mockReturnValue(runRoundTrip);
    registerIpcRouter(
      {
        getAiSettings: async () => JSON.stringify(settings),
        sendAgentMessage,
      } as unknown as NapiBackendLike,
      {},
      { resolveApiKeyForRequest: () => "fixture" },
    );
    const request = {
      messages: [
        { role: "user", content: "context" },
        {
          role: "assistant",
          content: "Searching.",
          toolUses: [{ id: "call", name: "search_codex", input: {} }],
        },
        {
          role: "tool_result",
          toolUseId: "call",
          content: "found",
          isError: false,
        },
      ],
      tools: [],
      thinking: { type: "enabled", budget_tokens: 1024 },
      provider: "openai",
      model: "fixture-model",
      auditContext: {
        expectedWorkspacePath: "/workspace",
        projectId: "project",
        operationId: "operation",
        executionId: "execution",
        parentExecutionId: null,
        pathId: "context_creator",
      },
    };
    const invoke = invokeHandler();
    const event = { sender: { id: 42 } };
    expect(await invoke(event, "send_agent_message", request)).toMatchObject({
      ok: true,
      value: response,
    });
    expect(load).toHaveBeenCalledExactlyOnceWith(true);
    expect(sendAgentMessage).toHaveBeenCalledOnce();
    expect(sendAgentMessage.mock.calls[0]?.[0]).toMatchObject({
      messages: request.messages,
    });
    gate.mockReturnValue(false);
    registerIpcRouter(
      {
        getAiSettings: async () => JSON.stringify(settings),
        sendAgentMessage,
      } as unknown as NapiBackendLike,
      {},
      { resolveApiKeyForRequest: () => "fixture" },
    );
    const closedRequest = {
      ...request,
      messages: [{ role: "user", content: "closed" }],
    };
    expect(
      await invokeHandler()(event, "send_agent_message", closedRequest),
    ).toMatchObject({
      ok: true,
      value: response,
    });
    expect(load).toHaveBeenCalledOnce();
    expect(sendAgentMessage.mock.calls[1]?.[0]).toBe(closedRequest);
  });

  it("IPC 経由の停止要求が実行中の送信へ届く", async () => {
    const settings = { provider: "openai", model: "fixture-model" };
    let signal: AbortSignal | undefined;
    const run = vi.fn<typeof runRoundTrip>(({ signal: current }) => {
      signal = current;
      return new Promise((_, reject) =>
        current.addEventListener("abort", () => reject(current.reason), {
          once: true,
        }),
      );
    });
    vi.spyOn(mastraGate, "openMastraAgentTurnGate").mockReturnValue(true);
    vi.spyOn(mastraLoader, "loadMastraRoundTrip").mockReturnValue(run);
    const abortChatStream = vi.fn(async () => true);
    const sendAgentMessage = vi.fn(async () => "{}");
    registerIpcRouter(
      {
        getAiSettings: async () => JSON.stringify(settings),
        sendAgentMessage,
        abortChatStream,
      } as unknown as NapiBackendLike,
      {},
      { resolveApiKeyForRequest: () => "fixture" },
    );
    const request = {
      messages: [{ role: "user", content: "context" }],
      tools: [],
      provider: "openai",
      model: "fixture-model",
      auditContext: {
        expectedWorkspacePath: "/workspace",
        projectId: "project",
        operationId: "operation",
        executionId: "execution",
        parentExecutionId: null,
        pathId: "context_creator",
      },
    };
    const invoke = invokeHandler();
    const event = { sender: { id: 42 } };
    const pending = invoke(event, "send_agent_message", request);
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(
      await invoke(event, "abort_chat_stream", { streamId: "execution" }),
    ).toMatchObject({ ok: true });
    await expect(pending).resolves.toEqual({
      ok: false,
      error: AI_REQUEST_STOPPED_BY_USER,
    });
    expect(signal?.aborted).toBe(true);
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(abortChatStream).toHaveBeenCalledWith("execution");
  });

  describe("接続テストの単発送信", () => {
    const auditContext = {
      expectedWorkspacePath: "/workspace",
      projectId: null,
      operationId: "operation",
      executionId: "execution",
      parentExecutionId: null,
      pathId: "ai_connection_test",
    };
    const args = {
      provider: "openai-compatible",
      model: "probe",
      apiVariant: "responses",
      endpointId: "selected",
      auditContext,
    };
    function setup(open = true) {
      const gate = vi
        .spyOn(mastraGate, "openMastraAgentTurnGate")
        .mockReturnValueOnce(open)
        .mockReturnValue(!open);
      const load = vi.spyOn(mastraLoader, "loadMastraConnectionTest");
      if (open) load.mockReturnValue(generateConnectionTest);
      const settings = {
        provider: "ollama",
        model: "default",
        openaiCompatibleEndpoints: [{ id: "selected" }],
      };
      const legacy = vi.fn(async () => "legacy");
      const send = vi.fn(async () =>
        JSON.stringify({ blocks: [], stopReason: "end_turn" }),
      );
      const key = vi.fn(() => "fixture");
      registerIpcRouter(
        {
          getAiSettings: async () => JSON.stringify(settings),
          testAiConnection: legacy,
          sendChatMessage: send,
        } as unknown as NapiBackendLike,
        {},
        { resolveApiKeyForRequest: key },
      );
      const invoke = (data: unknown, command = "test_ai_connection") =>
        invokeHandler()({ sender: { id: 42 } }, command, data);
      return { invoke, send, legacy, key, settings, gate, load };
    }

    it("門が閉なら Mastra を読み込まず固定の接続テストを使う", async () => {
      const pin = vi
        .spyOn(mastraEnv, "applyMastraEnvPin")
        .mockImplementation(() => {
          throw new Error("unexpected env pin");
        });
      const { invoke, send, legacy, settings, gate, load } = setup(false);
      for (let i = 0; i < 2; i++) {
        expect(await invoke(args)).toEqual({ ok: true, value: "legacy" });
      }
      expect(gate).toHaveBeenCalledOnce();
      expect(legacy).toHaveBeenCalledTimes(2);
      expect(legacy).toHaveBeenCalledWith(args, settings, "fixture");
      expect(send).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(pin).not.toHaveBeenCalled();
    });

    it("門が開なら読み込みに失敗しても固定の接続テストへ戻らない", async () => {
      const { invoke, legacy, send, gate, load } = setup();
      load.mockImplementationOnce(() => {
        throw new Error("missing model");
      });
      expect(await invoke(args)).toMatchObject({ ok: false });
      expect(send).not.toHaveBeenCalled();
      expect(await invoke(args)).toEqual({
        ok: true,
        value: "Connection successful",
      });
      expect(load).toHaveBeenCalledWith(true);
      expect(gate).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(legacy).not.toHaveBeenCalled();
    });

    it.each([
      ["openai", 1024],
      ["sakana", 1024],
      ["openai-compatible", 32],
      ["anthropic", 32],
      ["ollama", 32],
      ["openrouter", 32],
      ["ai-novelist", 32],
    ] as const)("%s は Mastra の固定文だけを送る", async (provider, limit) => {
      const { invoke, send, legacy, key, settings } = setup();
      const route = { ...args, provider };
      const result = await invoke({
        ...route,
        messages: [{ role: "user", content: "renderer" }],
        system: "renderer",
        tools: [{ name: "renderer" }],
        systemCacheSegments: ["renderer"],
        systemVolatileTail: "renderer",
        requestMaxOutputTokens: 999,
      });
      expect(legacy).not.toHaveBeenCalled();
      expect(key).toHaveBeenCalledWith(settings, provider, "selected");
      expect(send).toHaveBeenCalledExactlyOnceWith(
        {
          ...route,
          messages: [
            { role: "user", content: "Reply with exactly: Connection OK" },
          ],
          requestMaxOutputTokens: limit,
        },
        settings,
        "fixture",
      );
      expect(result).toEqual({ ok: true, value: "Connection successful" });
    });

    it("Mastra の model に user 一件だけを渡す", async () => {
      const adapter = await import("./mastra/agentLanguageModel.js");
      const original = adapter.createMastraModel;
      const create = vi.spyOn(adapter, "createMastraModel");
      const generate = vi.fn();
      try {
        create.mockImplementationOnce((call, stats) => {
          const model = original(call, stats);
          generate.mockImplementation(model.doGenerate);
          return { ...model, doGenerate: generate };
        });
        const { invoke } = setup();
        await invoke({ ...args, prompt: "renderer", tools: ["renderer"] });
        expect(generate).toHaveBeenCalledExactlyOnceWith({
          prompt: [
            {
              role: "user",
              content: [
                { type: "text", text: "Reply with exactly: Connection OK" },
              ],
            },
          ],
          maxOutputTokens: 32,
        });
      } finally {
        create.mockRestore();
      }
    });

    it("接続テストと通常の単発送信で監査の経路を混用しない", async () => {
      const { invoke, send, legacy } = setup();
      expect(
        await invoke({
          ...args,
          auditContext: { ...auditContext, pathId: "chat" },
        }),
      ).toMatchObject({ ok: false });
      expect(
        await invoke(
          { ...args, messages: [{ role: "user", content: "renderer" }] },
          "send_chat_message",
        ),
      ).toMatchObject({ ok: false });
      expect(send).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
    });

    it("応答の本文と Native の失敗をそのまま返し、旧経路を呼ばない", async () => {
      const { invoke, send, legacy } = setup();
      send
        .mockResolvedValueOnce(
          JSON.stringify({
            blocks: [{ type: "text", content: "Connection OK" }],
            stopReason: "end_turn",
          }),
        )
        .mockRejectedValueOnce(new Error("Responses API error: busy"));
      expect(await invoke(args)).toEqual({ ok: true, value: "Connection OK" });
      expect(await invoke(args)).toMatchObject({
        ok: false,
        error: expect.stringContaining("Responses API error: busy"),
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(legacy).not.toHaveBeenCalled();
    });
  });

  it("keeps every legacy AI family at dispatch zero, including route variants", async () => {
    const nativeTransportCalls: string[] = [];
    const nativeTransport = (method: string, result = "{}") =>
      vi.fn(async () => {
        nativeTransportCalls.push(method);
        return result;
      });
    const nativeCalls = {
      initializeProfileEgress: async () =>
        JSON.stringify({
          profileId: "profile-1",
          callerEpoch: 2,
          restricted: true,
          handlesInvalidated: true,
          inFlightStopped: true,
          sqlPolicy: nativeSqlPolicyV3(),
        }),
      registerProfileEgressCaller: vi.fn(),
      invalidateProfileEgressCallers: vi.fn(),
      sendChatMessage: nativeTransport("sendChatMessage"),
      sendChatMessageStream: nativeTransport("sendChatMessageStream"),
      sendInlineAiStream: nativeTransport("sendInlineAiStream"),
      sendAgentMessage: nativeTransport("sendAgentMessage"),
      listAiModels: nativeTransport("listAiModels"),
      testAiConnection: nativeTransport("testAiConnection"),
      startPostEffectRun: nativeTransport("startPostEffectRun"),
      startPostEffectRunMulti: nativeTransport("startPostEffectRunMulti"),
      narrativeExtractionGetRunReviewBundle: nativeTransport(
        "narrativeExtractionGetRunReviewBundle",
      ),
      narrativeExtractionClaimTask: nativeTransport(
        "narrativeExtractionClaimTask",
        JSON.stringify({
          claimed: true,
          task: { inputJson: "D2A_TASK_PLAINTEXT_SENTINEL" },
        }),
      ),
      saveGlobalSettings: nativeTransport("saveGlobalSettings"),
    };
    const childDispatches: string[] = [];
    const vivliostyleBuild = vi.fn(async () => "run-id");
    const vivliostylePreviewStart = vi.fn(async () => null);
    const vivliostyleDetect = vi.fn(async () => null);
    const cliManager = createCliAiManager(() => undefined, {
      runner: {
        run: async () => {
          childDispatches.push("run");
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
        start: () => {
          childDispatches.push("start");
          throw new Error("unexpected CLI child dispatch");
        },
      } as never,
      detectBinary: async () => null,
    });
    const profileEgress = await createProfileEgressGate(
      nativeCalls as unknown as NapiBackendLike,
    );
    registerIpcRouter(
      nativeCalls as unknown as NapiBackendLike,
      {
        ...cliManager.handlers,
        vivliostyle_build: vivliostyleBuild,
        vivliostyle_preview_start: vivliostylePreviewStart,
        vivliostyle_detect: vivliostyleDetect,
      },
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const legacyRoutes: Array<[string, Record<string, unknown>]> = [
      ["send_chat_message", { messages: ["old"], apiVariant: "loopback" }],
      [
        "send_chat_message_stream",
        { messages: ["old"], endpointId: "proxy", retry: true },
      ],
      ["send_inline_ai_stream", { messages: ["old"], apiVariant: "redirect" }],
      ["send_agent_message", { messages: ["old"], sessionId: "other" }],
      ["list_ai_models", { provider: "ollama", endpointId: "proxy" }],
      ["test_ai_connection", { provider: "ollama", endpointId: "redirect" }],
      ["start_post_effect_run", { retry: true, sessionId: "old" }],
      ["start_post_effect_run_multi", { retry: true, workspaceId: "other" }],
      ["send_cli_chat_stream", { sessionId: undefined }],
      ["detect_cli_binary", { cli: "codex" }],
      ["test_cli_connection", { endpointId: "proxy" }],
      ["list_cli_models", { retry: true }],
      ["codex_app_start_turn", { sessionId: "old", workspaceId: "other" }],
      ["codex_app_respond_to_request", { requestId: "old" }],
      ["codex_app_get_status", { sessionId: undefined }],
      ["codex_app_list_models", { workspaceId: "other", retry: true }],
      ["codex_app_test_connection", { redirect: true }],
      [
        "vivliostyle_build",
        { files: [{ path: "sentinel.md", content: "sentinel" }] },
      ],
      ["vivliostyle_preview_start", { url: "https://sentinel.invalid" }],
      ["vivliostyle_detect", {}],
      [
        "narrative_extraction_claim_task",
        {
          payload: { runId: "run-1", projectId: "project-1" },
          workspaceBinding: { authorityId: "authority-1" },
        },
      ],
    ];
    // own-data-read commands are no longer rejected by the D2a gate once the
    // opening is on: they get past it and fail later on the mock's arguments
    // (never with D2A_EGRESS_DENIED).
    const ownDataReadRoutes: Array<[string, Record<string, unknown>]> = [
      ["narrative_extraction_get_run_review_bundle", { messages: ["old"] }],
      ["project_snapshot_restore_context", { workspaceId: "other" }],
      ["lint_ignore_list", { projectId: "other" }],
      ["lint_ignore_list_scene", { projectId: "other", sessionId: "old" }],
      ["lint_term_dictionary_list", { projectId: "other" }],
    ];

    for (const [command, args] of legacyRoutes) {
      const envelope = await invokeHandler()(
        { sender: { id: 42 } },
        command,
        args,
      );
      expect(envelope.ok, command).toBe(false);
      if (!envelope.ok) {
        expect(envelope.error, command).toMatch(
          new RegExp(`^${D2A_EGRESS_DENIED_MARKER}`),
        );
      }
    }
    for (const call of [
      nativeCalls.sendChatMessage,
      nativeCalls.sendChatMessageStream,
      nativeCalls.sendInlineAiStream,
      nativeCalls.sendAgentMessage,
      nativeCalls.listAiModels,
      nativeCalls.testAiConnection,
      nativeCalls.startPostEffectRun,
      nativeCalls.startPostEffectRunMulti,
      nativeCalls.narrativeExtractionClaimTask,
    ]) {
      expect(call).not.toHaveBeenCalled();
    }
    expect(nativeTransportCalls).toEqual([]);
    expect(childDispatches).toEqual([]);
    expect(vivliostyleBuild).not.toHaveBeenCalled();
    expect(vivliostylePreviewStart).not.toHaveBeenCalled();
    expect(vivliostyleDetect).not.toHaveBeenCalled();

    for (const [command, args] of ownDataReadRoutes) {
      const envelope = await invokeHandler()(
        { sender: { id: 42 } },
        command,
        args,
      );
      if (!envelope.ok) {
        expect(envelope.error, command).not.toMatch(
          new RegExp(`^${D2A_EGRESS_DENIED_MARKER}`),
        );
      }
    }
    // The review-bundle read never reached the AI/dispatch transport.
    expect(nativeTransportCalls).toEqual([]);

    const save = await invokeHandler()(
      { sender: { id: 42 } },
      "save_global_settings",
      { settings: { theme: "dark" } },
    );
    expect(save.ok).toBe(true);
    expect(nativeTransportCalls).toEqual(["saveGlobalSettings"]);
    cliManager.disposeAll();
  });

  it("uses the Native-backed D2a gate for protected SQL and typed capture outcomes", async () => {
    const status = {
      profileId: "profile-capture-test",
      callerEpoch: 7,
      restricted: true,
      handlesInvalidated: true,
      inFlightStopped: true,
      sqlPolicy: nativeSqlPolicyV3(),
    };
    const responses: string[] = [];
    const captureCurrentChatInput = vi.fn(async () => responses.shift()!);
    const cancelCurrentChatInput = vi.fn(async (request) =>
      JSON.stringify({
        status: "cancelled",
        submissionId: request.submissionId,
        messageId: request.messageId,
      }),
    );
    const dbExecute = vi.fn(async (..._args: unknown[]) =>
      JSON.stringify({ rows: [] }),
    );
    const sendChatMessageStream = vi.fn();
    const backend = {
      initializeProfileEgress: vi.fn(async () => JSON.stringify(status)),
      registerProfileEgressCaller: vi.fn(),
      invalidateProfileEgressCallers: vi.fn(),
      captureCurrentChatInput,
      cancelCurrentChatInput,
      dbExecute,
      sendChatMessageStream,
    };
    const profileEgress = await createProfileEgressGate(
      backend as unknown as NapiBackendLike,
    );
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );
    const event = { sender: { id: 42, isDestroyed: () => false } };
    const submission = (submissionId: string) => ({
      submissionId,
      messageId: `message-${submissionId}`,
      chatSessionId: "session-1",
      sceneId: "scene-1",
      content: "local Human input",
      createdAt: "2026-09-29T10:00:00.000Z",
    });
    const acceptedSubmission = submission("accepted-1");
    responses.push(
      JSON.stringify({
        status: "accepted",
        projectId: "project-1",
        chatSessionId: acceptedSubmission.chatSessionId,
        sceneId: acceptedSubmission.sceneId,
        messageId: acceptedSubmission.messageId,
      }),
    );
    const accepted = await invokeHandler()(
      event,
      "capture_current_chat_input",
      { submission: acceptedSubmission },
    );

    const mismatchedSubmission = submission("mismatch-1");
    responses.push(
      JSON.stringify({
        status: "accepted",
        projectId: "project-1",
        chatSessionId: "wrong-session",
        sceneId: mismatchedSubmission.sceneId,
        messageId: mismatchedSubmission.messageId,
      }),
    );
    const mismatch = await invokeHandler()(
      event,
      "capture_current_chat_input",
      { submission: mismatchedSubmission },
    );

    const legacySubmission = submission("legacy-1");
    responses.push(JSON.stringify({ status: "unrestricted" }));
    const legacy = await invokeHandler()(event, "capture_current_chat_input", {
      submission: legacySubmission,
    });
    const protectedRead = await invokeHandler()(event, "db_execute", {
      sql: "SELECT id FROM chat_sessions WHERE id = ?",
      params: ["session-1"],
      method: "get",
    });
    const legacyStream = await invokeHandler()(
      event,
      "send_chat_message_stream",
      {},
    );

    expect(profileEgress.restricted).toBe(true);
    expect(accepted).toEqual({
      ok: true,
      value: {
        status: "accepted",
        projectId: "project-1",
        chatSessionId: acceptedSubmission.chatSessionId,
        sceneId: acceptedSubmission.sceneId,
        messageId: acceptedSubmission.messageId,
      },
    });
    expect(mismatch).toMatchObject({
      ok: false,
      error: expect.stringContaining("IPC_CAPTURE_RESULT_BINDING_MISMATCH"),
    });
    expect(cancelCurrentChatInput).toHaveBeenCalledWith(
      {
        submissionId: mismatchedSubmission.submissionId,
        messageId: mismatchedSubmission.messageId,
        chatSessionId: mismatchedSubmission.chatSessionId,
        sceneId: mismatchedSubmission.sceneId,
      },
      expect.any(String),
    );
    expect(legacy).toEqual({ ok: true, value: { status: "legacy-only" } });
    // A read of the author's own chat is an own-data-read and passes the gate;
    // Native receives Main's read-only classification as the 5th argument.
    expect(protectedRead).toEqual({ ok: true, value: { rows: [] } });
    expect(dbExecute).toHaveBeenCalledTimes(1);
    expect(dbExecute.mock.calls[0]?.[4]).toBe(true);
    // Ledger DML and a closed-table read stay plaintext-publication.
    for (const sql of [
      "DELETE FROM chat_sessions WHERE id = ?",
      "SELECT id FROM narrative_proposals WHERE id = ?",
    ]) {
      expect(
        await invokeHandler()(event, "db_execute", {
          sql,
          params: ["session-1"],
          method: "run",
        }),
        sql,
      ).toMatchObject({
        ok: false,
        error: expect.stringMatching(
          new RegExp(`^${D2A_EGRESS_DENIED_MARKER} plaintext-publication`),
        ),
      });
    }
    expect(legacyStream).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        new RegExp(`^${D2A_EGRESS_DENIED_MARKER} old-external-ai`),
      ),
    });
    expect(captureCurrentChatInput).toHaveBeenCalledTimes(3);
    expect(dbExecute).toHaveBeenCalledTimes(1);
    expect(sendChatMessageStream).not.toHaveBeenCalled();
  });

  it("binds capture to the actual event sender and strips renderer caller claims", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: "/workspace-1",
      sessionId: "main-session-1",
    };
    const submission = {
      submissionId: "submission-1",
      messageId: "message-1",
      chatSessionId: "chat-session-1",
      sceneId: "scene-1",
      content: "local text",
      createdAt: "2026-09-28T10:00:00.000Z",
    };
    const captureCurrentChatInput = vi.fn(async () =>
      JSON.stringify({
        status: "accepted",
        projectId: "project-1",
        chatSessionId: submission.chatSessionId,
        sceneId: submission.sceneId,
        messageId: submission.messageId,
      }),
    );
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      { captureCurrentChatInput } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42, isDestroyed: () => false } },
      "capture_current_chat_input",
      { submission, callerIdentity: { ...identity, senderId: 999 } },
    );

    expect(envelope.ok).toBe(true);
    expect(profileEgress.issueCallerIdentity).toHaveBeenCalledWith(42);
    expect(profileEgress.assertInvoke).toHaveBeenCalledWith(
      "capture_current_chat_input",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(captureCurrentChatInput).toHaveBeenCalledWith(
      submission,
      JSON.stringify(identity),
    );
  });

  it("binds retirement to the actual main caller and forwards only the session selector", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: "/workspace-1",
      sessionId: "main-session-1",
    };
    const retireCurrentChatInput = vi.fn(async () =>
      JSON.stringify({ status: "retired", chatSessionId: "chat-session-1" }),
    );
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      { retireCurrentChatInput } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42, isDestroyed: () => false } },
      "retire_current_chat_input",
      { chatSessionId: "chat-session-1", callerIdentity: { senderId: 999 } },
    );

    expect(envelope.ok).toBe(true);
    expect(profileEgress.issueCallerIdentity).toHaveBeenCalledWith(42);
    expect(profileEgress.assertInvoke).toHaveBeenCalledWith(
      "retire_current_chat_input",
      expect.objectContaining({ callerIdentity: identity }),
    );
    expect(retireCurrentChatInput).toHaveBeenCalledWith(
      { chatSessionId: "chat-session-1" },
      JSON.stringify(identity),
    );
  });

  it("forwards only Native-confirmed unrestricted results and ignores renderer mode claims", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "main-session-1",
    };
    const captureCurrentChatInput = vi.fn(async () =>
      JSON.stringify({ status: "unrestricted" }),
    );
    const retireCurrentChatInput = vi.fn(async () =>
      JSON.stringify({ status: "unrestricted" }),
    );
    const profileEgress = {
      restricted: false,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      {
        captureCurrentChatInput,
        retireCurrentChatInput,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );
    const sender = { sender: { id: 42, isDestroyed: () => false } };
    const submission = {
      submissionId: "submission-1",
      messageId: "message-1",
      chatSessionId: "chat-session-1",
      sceneId: "scene-1",
      content: "local text",
      createdAt: "2026-09-28T10:00:00.000Z",
    };

    const capture = await invokeHandler()(
      sender,
      "capture_current_chat_input",
      { submission },
    );
    const retirement = await invokeHandler()(
      sender,
      "retire_current_chat_input",
      { chatSessionId: submission.chatSessionId },
    );
    const forged = await invokeHandler()(sender, "capture_current_chat_input", {
      submission,
      unrestricted: true,
    });

    expect(capture).toEqual({ ok: true, value: { status: "legacy-only" } });
    expect(retirement).toEqual({ ok: true, value: { status: "legacy-only" } });
    expect(forged.ok).toBe(false);
    expect(captureCurrentChatInput).toHaveBeenCalledOnce();
    expect(retireCurrentChatInput).toHaveBeenCalledOnce();
    expect(captureCurrentChatInput).toHaveBeenCalledWith(
      submission,
      JSON.stringify(identity),
    );
    expect(profileEgress.issueCallerIdentity).toHaveBeenCalledTimes(3);
  });

  it("does not terminalize a legacy-only result after sender loss", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "main-session-1",
    };
    let destroyed = false;
    const captureCurrentChatInput = vi.fn(async () => {
      destroyed = true;
      return JSON.stringify({ status: "unrestricted" });
    });
    const cancelCurrentChatInput = vi.fn();
    registerIpcRouter(
      {
        captureCurrentChatInput,
        cancelCurrentChatInput,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      {
        restricted: false,
        unavailable: false,
        issueCallerIdentity: vi.fn(() => identity),
        assertInvoke: vi.fn(),
        assertPlaintextPublication: vi.fn(),
        allowsBackendEvent: vi.fn(() => true),
        assertExternalUrl: vi.fn(),
        registerMainEgressParticipant: vi.fn(),
      },
    );

    const envelope = await invokeHandler()(
      { sender: { id: 42, isDestroyed: () => destroyed } },
      "capture_current_chat_input",
      {
        submission: {
          submissionId: "submission-1",
          messageId: "message-1",
          chatSessionId: "chat-session-1",
          sceneId: "scene-1",
          content: "local text",
          createdAt: "2026-09-28T10:00:00.000Z",
        },
      },
    );

    expect(envelope).toEqual({ ok: true, value: { status: "legacy-only" } });
    expect(cancelCurrentChatInput).not.toHaveBeenCalled();
  });

  it("keeps the actual send gate closed if restriction activates after an unrestricted Native result", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "main-session-1",
    };
    let restricted = false;
    const sendChatMessage = vi.fn();
    const captureCurrentChatInput = vi.fn(async () => {
      restricted = true;
      return JSON.stringify({ status: "unrestricted" });
    });
    const profileEgress = {
      get restricted() {
        return restricted;
      },
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi.fn((command: string) => {
        if (restricted && command === "send_chat_message") {
          throw new Error("D2A_EGRESS_DENIED: old-external-ai");
        }
      }),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      {
        captureCurrentChatInput,
        sendChatMessage,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );
    const event = { sender: { id: 42, isDestroyed: () => false } };
    const capture = await invokeHandler()(event, "capture_current_chat_input", {
      submission: {
        submissionId: "submission-1",
        messageId: "message-1",
        chatSessionId: "chat-session-1",
        sceneId: "scene-1",
        content: "local text",
        createdAt: "2026-09-28T10:00:00.000Z",
      },
    });
    const send = await invokeHandler()(event, "send_chat_message", {});

    expect(capture).toEqual({ ok: true, value: { status: "legacy-only" } });
    expect(send).toMatchObject({
      ok: false,
      error: "D2A_EGRESS_DENIED: old-external-ai",
    });
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(profileEgress.assertInvoke).toHaveBeenCalledTimes(2);
  });

  it("rejects a destroyed sender before Native starts", async () => {
    const captureCurrentChatInput = vi.fn();
    registerIpcRouter({
      captureCurrentChatInput,
    } as unknown as NapiBackendLike);
    const envelope = await invokeHandler()(
      { sender: { id: 42, isDestroyed: () => true } },
      "capture_current_chat_input",
      { submission: {} },
    );

    expect(envelope).toEqual({
      ok: false,
      error: "IPC_CAPTURE_SENDER_DESTROYED: no capture was started",
    });
    expect(captureCurrentChatInput).not.toHaveBeenCalled();
  });

  it("does not acknowledge sender loss, workspace revocation, or Native timeout", async () => {
    const identity = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: "/workspace-1",
      sessionId: "main-session-1",
    };
    const submission = {
      submissionId: "submission-1",
      messageId: "message-1",
      chatSessionId: "chat-session-1",
      sceneId: "scene-1",
      content: "local text",
      createdAt: "2026-09-28T10:00:00.000Z",
    };
    let destroyed = false;
    const captureCurrentChatInput = vi.fn(async () => {
      destroyed = true;
      return JSON.stringify({
        status: "accepted",
        projectId: "project-1",
        chatSessionId: submission.chatSessionId,
        sceneId: submission.sceneId,
        messageId: submission.messageId,
      });
    });
    const cancelCurrentChatInput = vi.fn(async (request) =>
      JSON.stringify({
        status: "cancelled",
        submissionId: request.submissionId,
        messageId: request.messageId,
      }),
    );
    const profileEgress = {
      restricted: true,
      unavailable: false,
      issueCallerIdentity: vi.fn(() => identity),
      assertInvoke: vi
        .fn()
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => {
          throw new Error("caller workspace changed");
        }),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: vi.fn(() => true),
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    registerIpcRouter(
      {
        captureCurrentChatInput,
        cancelCurrentChatInput,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );
    const sender = { id: 42, isDestroyed: () => destroyed };
    const revoked = await invokeHandler()(
      { sender },
      "capture_current_chat_input",
      { submission },
    );
    expect(revoked).toMatchObject({
      ok: false,
      error: expect.stringContaining("IPC_CAPTURE_OUTCOME_UNKNOWN"),
    });
    expect(cancelCurrentChatInput).toHaveBeenCalledWith(
      {
        submissionId: submission.submissionId,
        messageId: submission.messageId,
        chatSessionId: submission.chatSessionId,
        sceneId: submission.sceneId,
      },
      JSON.stringify(identity),
    );

    let authorizationChecks = 0;
    const workspaceCapture = vi.fn(async () =>
      JSON.stringify({
        status: "accepted",
        projectId: "project-1",
        chatSessionId: submission.chatSessionId,
        sceneId: submission.sceneId,
        messageId: submission.messageId,
      }),
    );
    registerIpcRouter(
      {
        captureCurrentChatInput: workspaceCapture,
        cancelCurrentChatInput,
      } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      {
        ...profileEgress,
        issueCallerIdentity: vi.fn(() => identity),
        assertInvoke: vi.fn(() => {
          authorizationChecks += 1;
          if (authorizationChecks === 2) throw new Error("workspace changed");
        }),
      },
    );
    const workspaceSwitch = await invokeHandler()(
      { sender: { id: 42, isDestroyed: () => false } },
      "capture_current_chat_input",
      { submission },
    );
    expect(workspaceSwitch).toMatchObject({
      ok: false,
      error: expect.stringContaining("IPC_CAPTURE_OUTCOME_UNKNOWN"),
    });
    expect(workspaceCapture).toHaveBeenCalledOnce();
    expect(cancelCurrentChatInput).toHaveBeenCalledTimes(2);

    const timedOut = vi.fn(async () => {
      throw new Error("NIR1_CAPTURE_TRANSACTION_TIMEOUT");
    });
    registerIpcRouter(
      { captureCurrentChatInput: timedOut } as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      {
        ...profileEgress,
        issueCallerIdentity: vi.fn(() => identity),
        assertInvoke: vi.fn(),
      },
    );
    const timeoutResult = await invokeHandler()(
      { sender: { id: 42, isDestroyed: () => false } },
      "capture_current_chat_input",
      { submission },
    );
    expect(timeoutResult).toMatchObject({
      ok: false,
      error: "NIR1_CAPTURE_TRANSACTION_TIMEOUT",
    });
    expect(timedOut).toHaveBeenCalledOnce();
  });

  it("passes a main owner to Native and prevents a second WebContents from copying it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const relatedScenesBegin = vi.fn(
      async (request: Record<string, unknown>) => {
        calls.push(request);
        return '{"status":"raw-ready"}';
      },
    );
    registerIpcRouter({ relatedScenesBegin } as unknown as NapiBackendLike);
    const createSender = () => ({
      id: 99,
      isDestroyed: () => false,
      once: vi.fn(),
    });
    const first = createSender();
    const payload = {
      expectedWorkspacePath: "/workspace",
      projectId: "p",
      currentSceneId: "s2",
      query: "tail",
      ownerKey: "forged",
    };
    expect(
      (
        await invokeHandler()(
          { sender: first },
          "related_scenes_begin",
          payload,
        )
      ).ok,
    ).toBe(true);
    const owner = calls[0]?.ownerKey;
    expect(owner).not.toBe("forged");
    expect(typeof owner).toBe("string");
    expect(
      (
        await invokeHandler()(
          { sender: createSender() },
          "related_scenes_begin",
          { ...payload, ownerKey: owner },
        )
      ).ok,
    ).toBe(true);
    expect(calls[1]?.ownerKey).not.toBe(owner);
  });

  it("re-evaluates Related Scenes after an applied proposal is reapproved", async () => {
    vi.useFakeTimers();
    try {
      const relatedScenesBegin = vi.fn(async () =>
        JSON.stringify({
          ir: { status: "pending", operationTicket: "ticket-1" },
        }),
      );
      const relatedScenesReconcile = vi
        .fn()
        .mockResolvedValue('{"activeOperations":1}');
      const reapprove = vi
        .fn()
        .mockResolvedValue(
          '{"approved":[],"skipped":[],"failed":[],"stopped":false}',
        );
      registerIpcRouter({
        relatedScenesBegin,
        relatedScenesReconcile,
        narrativeExtractionReapproveAppliedProposals: reapprove,
      } as unknown as NapiBackendLike);
      const sender = { id: 97, isDestroyed: () => false, once: vi.fn() };

      const begin = await invokeHandler()({ sender }, "related_scenes_begin", {
        expectedWorkspacePath: "/workspace",
        projectId: "p1",
        currentSceneId: "s1",
        query: "scene",
      });
      expect(begin.ok).toBe(true);
      const result = await invokeHandler()(
        { sender },
        "narrative_extraction_reapprove_applied_proposals",
        {
          payload: {
            projectId: "p1",
            targets: [{ proposalId: "p1", revisionId: "v1" }],
          },
        },
      );
      expect(result.ok).toBe(true);

      await vi.advanceTimersByTimeAsync(0);
      expect(relatedScenesReconcile).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds related_scenes_graph_continue to the same Main owner as begin, whatever the renderer sends", async () => {
    const begins: Array<Record<string, unknown>> = [];
    const graph: unknown[][] = [];
    const relatedScenesBegin = vi.fn(
      async (request: Record<string, unknown>) => {
        begins.push(request);
        return '{"status":"raw-ready"}';
      },
    );
    const relatedScenesGraphContinue = vi.fn(async (...args: unknown[]) => {
      graph.push(args);
      return '{"status":"unavailable","reason":"cancelled"}';
    });
    registerIpcRouter({
      relatedScenesBegin,
      relatedScenesGraphContinue,
    } as unknown as NapiBackendLike);
    const sender = { id: 98, isDestroyed: () => false, once: vi.fn() };
    const other = { id: 98, isDestroyed: () => false, once: vi.fn() };
    await invokeHandler()({ sender }, "related_scenes_begin", {
      expectedWorkspacePath: "/workspace",
      projectId: "p",
      currentSceneId: "s2",
      query: "tail",
    });
    const owner = begins[0]?.ownerKey;
    expect(typeof owner).toBe("string");
    expect(
      (
        await invokeHandler()({ sender }, "related_scenes_graph_continue", {
          ownerKey: "forged",
          operationTicket: "t",
          rawSceneIds: ["s1"],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await invokeHandler()({ sender }, "related_scenes_graph_continue", {
          operationTicket: "t",
          settle: "unused",
        })
      ).ok,
    ).toBe(true);
    expect(graph[0]?.[0]).toBe(owner);
    expect(graph[1]?.[0]).toBe(owner);
    // another WebContents with the same numeric id gets its own owner and can
    // never address this operation, even by copying the owner key
    await invokeHandler()({ sender: other }, "related_scenes_graph_continue", {
      ownerKey: owner,
      operationTicket: "t",
      settle: "used",
    });
    expect(graph[2]?.[0]).not.toBe(owner);
  });
});

describe("DA-2 profile activation commands and stream terminals (DR-DA2-9, -16, -18)", () => {
  const identity = {
    profileId: "profile-1",
    callerId: "main-caller-1",
    callerEpoch: 2,
    senderId: 42,
    workspaceId: null,
    sessionId: "session-1",
  };
  const fakeGate = (overrides: Record<string, unknown> = {}) => ({
    restricted: true,
    unavailable: true,
    issueCallerIdentity: vi.fn(() => identity),
    // A failed caller registration: every non-stop command is refused here.
    assertInvoke: vi.fn(() => {
      throw new Error(
        "D2A_EGRESS_DENIED: unclassified: caller registration failed",
      );
    }),
    assertPlaintextPublication: vi.fn(),
    allowsBackendEvent: vi.fn(() => false),
    assertExternalUrl: vi.fn(),
    registerMainEgressParticipant: vi.fn(),
    statusView: vi.fn(() => ({
      state: "unavailable",
      reason: "barrier-timeout",
    })),
    ...overrides,
  });

  it("answers the state before the invoke check, also while unavailable or after a failed registration, without Native", async () => {
    const backend = { dbExecute: vi.fn() } as unknown as NapiBackendLike;
    const profileEgress = fakeGate();
    registerIpcRouter(
      backend,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress as never,
    );
    const envelope = await invokeHandler()(
      { sender: { id: 42 } },
      "get_profile_egress_status",
      { anything: "ignored" },
    );
    expect(envelope).toEqual({
      ok: true,
      value: { state: "unavailable", reason: "barrier-timeout" },
    });
    expect(profileEgress.assertInvoke).not.toHaveBeenCalled();
    expect(JSON.stringify(envelope)).not.toContain("profile-1");
  });

  it("hands the request to Main's controller with the sender, its window and the issued identity; nothing reaches Native", async () => {
    const backend = {
      dbExecute: vi.fn(),
      profileActivationPreview: vi.fn(),
    } as unknown as NapiBackendLike;
    const profileEgress = fakeGate({ unavailable: false, restricted: false });
    const request = vi.fn(async () => ({ status: "not-activated" as const }));
    registerIpcRouter(
      backend,
      {},
      undefined,
      undefined,
      { active: false },
      profileEgress as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { request },
    );
    const sender = { id: 42 };
    const envelope = await invokeHandler()(
      { sender },
      "request_profile_activation",
      { grantId: "renderer-forged", previewId: "renderer-forged" },
    );
    expect(envelope).toEqual({ ok: true, value: { status: "not-activated" } });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      sender,
      win: null,
      callerIdentity: identity,
    });
    expect(profileEgress.assertInvoke).not.toHaveBeenCalled();
    expect(
      (
        backend as unknown as {
          profileActivationPreview: ReturnType<typeof vi.fn>;
        }
      ).profileActivationPreview,
    ).not.toHaveBeenCalled();
  });

  it("without a controller the request is unavailable", async () => {
    registerIpcRouter(
      {} as unknown as NapiBackendLike,
      {},
      undefined,
      undefined,
      { active: false },
      fakeGate() as never,
    );
    await expect(
      invokeHandler()({ sender: { id: 42 } }, "request_profile_activation", {}),
    ).resolves.toEqual({ ok: true, value: { status: "unavailable" } });
  });

  it("records an admitted stream until its invoke settles", async () => {
    let finish!: () => void;
    const sendChatMessageStream = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const release = vi.fn();
    const track = vi.fn(
      (_senderId: number, _command: string, _args: unknown) => release,
    );
    registerIpcRouter(
      { sendChatMessageStream } as unknown as NapiBackendLike,
      {},
      {
        resolveApiKeyForRequest: () => "k",
        getApiKeyForRequest: () => "k",
      } as never,
      undefined,
      { active: false },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { track, terminateAll: vi.fn() },
    );
    const pending = invokeHandler()(
      { sender: { id: 42 } },
      "send_chat_message_stream",
      { streamId: "s-1" },
    );
    await vi.waitFor(() => expect(track).toHaveBeenCalledOnce());
    expect(track.mock.calls[0]?.[0]).toBe(42);
    expect(track.mock.calls[0]?.[1]).toBe("send_chat_message_stream");
    expect(release).not.toHaveBeenCalled();
    finish?.();
    await pending;
    expect(release).toHaveBeenCalledOnce();
  });

  it("does not return a legacy AI result completed after stage 2 (Negative (15))", async () => {
    const initialStatus = {
      profileId: "profile-1",
      callerEpoch: 4,
      restricted: false,
      handlesInvalidated: false,
      inFlightStopped: true,
      sqlPolicy: nativeSqlPolicyV3(),
    };
    let resolveReply!: (value: unknown) => void;
    // A legacy AI route served by Main (old-external-ai): its result settles
    // after stage 2.
    const detectCliBinary = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveReply = resolve;
        }),
    );
    let releaseCommit!: (value: string) => void;
    const backend = {
      initializeProfileEgress: vi.fn(async () => JSON.stringify(initialStatus)),
      registerProfileEgressCaller: vi.fn(),
      invalidateProfileEgressCallers: vi.fn(),
      profileActivationCommit: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            releaseCommit = resolve;
          }),
      ),
    };
    const profileEgress = await createProfileEgressGate(
      backend as unknown as NapiBackendLike,
    );
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      { detect_cli_binary: detectCliBinary } as never,
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );
    const pending = invokeHandler()(
      { sender: { id: 42 } },
      "detect_cli_binary",
      { cli: "codex" },
    );
    await vi.waitFor(() => expect(detectCliBinary).toHaveBeenCalledOnce());
    const activation = activateGateForTest(profileEgress);
    resolveReply({ path: "/D2A_PLAINTEXT_SENTINEL/codex" });
    const envelope = await pending;
    expect(envelope.ok).toBe(false);
    if (!envelope.ok) {
      expect(envelope.error).toMatch(/^D2A_EGRESS_DENIED: old-external-ai/u);
      expect(envelope.error).not.toContain("D2A_PLAINTEXT_SENTINEL");
    }
    await vi.waitFor(() =>
      expect(backend.profileActivationCommit).toHaveBeenCalledOnce(),
    );
    releaseCommit(
      JSON.stringify({
        ...initialStatus,
        callerEpoch: 5,
        restricted: true,
        handlesInvalidated: true,
      }),
    );
    await expect(activation).resolves.toEqual({ state: "restricted" });
  });
});

describe("get_model_capability_snapshot（PR-C2、読み取り専用の typed IPC）を実際の router で通す", () => {
  beforeEach(() => {
    mocks.handlers.clear();
  });

  async function setup(options: { restrict: boolean }) {
    const { createModelCapabilityRuntime } =
      await import("./modelCapabilityRuntime.js");
    const support = await import("./modelCapability.testSupport.js");
    const temp = support.makeTempDir();
    const initialStatus = {
      profileId: "profile-1",
      callerEpoch: 4,
      restricted: false,
      handlesInvalidated: false,
      inFlightStopped: true,
      sqlPolicy: nativeSqlPolicyV3(),
    };
    let releaseCommit!: (value: string) => void;
    const backend = {
      initializeProfileEgress: vi.fn(async () => JSON.stringify(initialStatus)),
      registerProfileEgressCaller: vi.fn(),
      invalidateProfileEgressCallers: vi.fn(),
      profileActivationCommit: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            releaseCommit = resolve;
          }),
      ),
    };
    const profileEgress = await createProfileEgressGate(
      backend as unknown as NapiBackendLike,
    );
    const runtime = createModelCapabilityRuntime({
      isPackaged: false,
      userDataDir: temp.dir,
      bundledPath: support.writeBundled(
        temp.dir,
        support.snapshotText(
          support.makeModels(3),
          support.BUNDLED_GENERATED_AT,
        ),
      ),
      backend: null,
      profile: profileEgress,
      fetchImpl: vi.fn(async () => {
        throw new Error("no network in this test");
      }),
      now: () => support.TEST_NOW,
      log: () => undefined,
    });
    registerIpcRouter(
      backend as unknown as NapiBackendLike,
      runtime.handlers as never,
      undefined,
      undefined,
      { active: false },
      profileEgress,
    );
    if (options.restrict) {
      const activation = activateGateForTest(profileEgress);
      await vi.waitFor(() =>
        expect(backend.profileActivationCommit).toHaveBeenCalledOnce(),
      );
      releaseCommit(
        JSON.stringify({
          ...initialStatus,
          callerEpoch: 5,
          restricted: true,
          handlesInvalidated: true,
        }),
      );
      await expect(activation).resolves.toEqual({ state: "restricted" });
    }
    return { temp, profileEgress };
  }

  it("renderer が引数なしで呼んでも成功し、採用済みの写しを返す（Main は列挙できる field を足さない）", async () => {
    const { temp } = await setup({ restrict: false });
    try {
      for (const args of [undefined, {}]) {
        const envelope = await invokeHandler()(
          { sender: { id: 7 } },
          "get_model_capability_snapshot",
          args,
        );
        expect(envelope.ok).toBe(true);
        if (envelope.ok) {
          expect(envelope.value).toMatchObject({
            origin: "bundled",
            source: "grimodex",
          });
        }
      }
    } finally {
      temp.cleanup();
    }
  });

  it("restricted の profile でも読める（Q2。internal の route）", async () => {
    const { temp, profileEgress } = await setup({ restrict: true });
    try {
      expect(profileEgress.restricted).toBe(true);
      const envelope = await invokeHandler()(
        { sender: { id: 7 } },
        "get_model_capability_snapshot",
        {},
      );
      expect(envelope.ok).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it("renderer が値を載せたら拒否する（取得先・path は renderer から変えられない）", async () => {
    const { temp } = await setup({ restrict: false });
    try {
      const envelope = await invokeHandler()(
        { sender: { id: 7 } },
        "get_model_capability_snapshot",
        { url: "https://evil.example/x.json" },
      );
      expect(envelope.ok).toBe(false);
    } finally {
      temp.cleanup();
    }
  });
});

describe("開けない D4 提案の破棄: Human 専用の呼び口", () => {
  const command = "narrative_extraction_discard_unreadable_d4_proposal";
  const args = { projectId: "project-a", proposalId: "proposal-a" };

  it("direct args を保持し、AI tool の command / allowlist に含めない", () => {
    expect(bindRendererAuthorityForIpc(command, args)).toEqual(args);
    expect(
      Object.values(AGENT_TOOL_COMMANDS).map((item) => item.command),
    ).not.toContain(command);
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).not.toContain(command);
  });

  it.each([
    { projectId: "project-a", proposalId: "" },
    { projectId: 1, proposalId: "proposal-a" },
  ])("main は不正な ID を Native 前に拒む: %j", async (invalid) => {
    const discard = vi.fn(async () => "{}");
    registerIpcRouter({
      narrativeExtractionDiscardUnreadableD4Proposal: discard,
    } as unknown as NapiBackendLike);
    await expect(
      invokeHandler()({ sender: { id: 911 } }, command, invalid),
    ).resolves.toMatchObject({ ok: false });
    expect(discard).not.toHaveBeenCalled();
  });
});

describe("作者の前後関係", () => {
  const create = "narrative_author_order_create";
  const cancel = "narrative_author_order_cancel";
  const list = "narrative_author_order_list";
  const fields = {
    before: { kind: "scene", sceneId: "s" },
    after: { kind: "event", eventId: "e" },
    seen: {
      before: {
        version: 0,
        storyTimeOrder: null,
        chronicleStartTime: 42,
        chronicleStartMinute: null,
        chronicleStartGranularity: "day",
        chronicleEndTime: null,
        chronicleEndMinute: null,
        chronicleEndGranularity: "none",
        chroniclePrecision: "exact",
        queryIdentity: null,
      },
      after: 1,
    },
  };
  const write = (command: string, input: object) =>
    bindRendererAuthorityForIpc(command, {
      payload: {
        origin: "human",
        projectId: "p",
        requestId: "request",
        sessionId: "session",
        ...input,
      },
    });

  it.each([create, cancel, list])("%s は Mastra の道具から呼べない", (cmd) => {
    expect(MASTRA_AGENT_TOOL_ALLOWLIST).not.toContain(cmd);
    expect(
      Object.values(AGENT_TOOL_COMMANDS).map((tool) => tool.command),
    ).not.toContain(cmd);
  });

  it.each([create, cancel])("%s は作者による操作だけを通す", async (cmd) => {
    const input =
      cmd === create
        ? fields
        : { orderId: "id", rowVersion: 0, seen: fields.seen };
    const method = vi.fn(async () => "{}");
    const backend = {
      narrativeAuthorOrderCreate: method,
      narrativeAuthorOrderCancel: method,
    } as unknown as NapiBackendLike;
    const run = (data: object) =>
      NAPI_COMMANDS[cmd].run(backend, write(cmd, data), {} as never);
    await run(input);
    expect(method).toHaveBeenCalledWith(
      expect.objectContaining({ ...input, authorityRoute: "human-direct" }),
    );
    for (const origin of ["ai-apply", "import", "undo", "restore", undefined]) {
      await expect(
        run({ ...input, origin, authorityRoute: "human-direct" }),
      ).rejects.toThrow();
    }
    for (const seen of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
      await expect(
        run({
          ...input,
          seen: { ...fields.seen, after: seen },
        }),
      ).rejects.toThrow();
      if (cmd === cancel)
        await expect(run({ ...input, rowVersion: seen })).rejects.toThrow();
    }
    for (const before of [
      { ...fields.seen.before, version: -1 },
      { ...fields.seen.before, chronicleStartTime: undefined },
      { ...fields.seen.before, chronicleEndMinute: 1.5 },
      { ...fields.seen.before, queryIdentity: { timeline: "x" } },
      { ...fields.seen.before, title: "extra" },
    ]) {
      await expect(
        run({ ...input, seen: { ...fields.seen, before } }),
      ).rejects.toThrow();
    }
    if (cmd === create)
      await expect(
        run({ ...input, seen: { before: 0, after: 1 } }),
      ).rejects.toThrow();
    await expect(run({ ...input, semanticKey: "forged" })).rejects.toThrow();
    expect(method).toHaveBeenCalledTimes(1);
  });

  it("一覧の省略指定は Main で真偽値に限り、未知の欄を拒む", async () => {
    const method = vi.fn(async () => "[]");
    registerIpcRouter({
      narrativeAuthorOrderList: method,
    } as unknown as NapiBackendLike);
    const run = (args: object) =>
      invokeHandler()({ sender: { id: 911 } }, list, {
        projectId: "p",
        ...args,
      });
    for (const args of [
      { skipBrokenRows: "false" },
      { skipBrokenRows: null },
      { extra: true },
    ]) {
      await expect(run(args)).resolves.toMatchObject({ ok: false });
    }
    expect(method).not.toHaveBeenCalled();
    await expect(run({ skipBrokenRows: true })).resolves.toMatchObject({
      ok: true,
    });
    expect(method).toHaveBeenCalledExactlyOnceWith("p", true);
  });

  it("場面と出来事の識別子、一覧の作品、Native の有無を検証する", async () => {
    const method = vi.fn(async () => "[]");
    const backend = {
      narrativeAuthorOrderList: method,
      narrativeAuthorOrderCreate: method,
    } as unknown as NapiBackendLike;
    for (const before of [
      { kind: "scene", eventId: "s" },
      { kind: "folder", sceneId: "s" },
      { ...fields.before, extra: true },
    ]) {
      await expect(
        NAPI_COMMANDS[create].run(
          backend,
          write(create, { ...fields, before }),
          {} as never,
        ),
      ).rejects.toThrow();
    }
    await expect(
      NAPI_COMMANDS[list].run(backend, { projectId: "" }, {} as never),
    ).rejects.toThrow();
    await expect(
      NAPI_COMMANDS[list].run(backend, { projectId: "p" }, {} as never),
    ).resolves.toEqual([]);
    expect(method).toHaveBeenCalledExactlyOnceWith("p");
    await expect(
      NAPI_COMMANDS[list].run(
        {} as NapiBackendLike,
        { projectId: "p" },
        {} as never,
      ),
    ).rejects.toThrow(/native method/);
  });
});

describe("structure health decision: human-direct route only (A1)", () => {
  const command = "narrative_structure_health_decide";
  const fields = {
    projectId: "project-a",
    findingId: "0".repeat(64),
    expectedVersion: 3,
    expectedLineage: "lineage-a",
    decision: "confirm",
  };

  it("binds only origin human to human-direct and refuses every other origin", () => {
    const human = bindRendererAuthorityForIpc(
      command,
      { payload: { ...fields, origin: "human" } },
      719,
    ).payload as Record<string, unknown>;
    expect(human.authorityRoute).toBe("human-direct");
    expect(human.origin).toBe("human");

    for (const origin of [
      "ai-apply",
      "import",
      "undo",
      "redo",
      "restore",
      "migration",
      "",
      undefined,
    ]) {
      const refused = bindRendererAuthorityForIpc(
        command,
        { payload: { ...fields, origin } },
        719,
      ).payload as Record<string, unknown>;
      expect(refused.authorityRoute, `origin ${String(origin)}`).toBe("");
    }
  });

  it("does not take a route the renderer names for itself", () => {
    const forged = bindRendererAuthorityForIpc(
      command,
      {
        payload: {
          ...fields,
          origin: "ai-apply",
          authorityRoute: "human-direct",
        },
      },
      719,
    ).payload as Record<string, unknown>;
    expect(forged.authorityRoute).toBe("");
  });

  it("is in no AI tool command and no AI tool allowlist", () => {
    const agentCommands = Object.values(AGENT_TOOL_COMMANDS).map(
      (definition) => definition.command,
    );
    expect(agentCommands).not.toContain(command);
    const allowlist: readonly string[] = MASTRA_AGENT_TOOL_ALLOWLIST;
    expect(allowlist).not.toContain(command);
    expect(allowlist.some((name) => name.includes("structure_health"))).toBe(
      false,
    );
    for (const toolName of allowlist) {
      const mapped = AGENT_TOOL_COMMANDS[toolName]?.command;
      expect(mapped, toolName).not.toBe(command);
    }
  });
});

describe("structure health decision: what Native receives after Main binds (A4·A6)", () => {
  it("hands Native only the six decision fields, not the keys Main binds", async () => {
    const command = "narrative_structure_health_decide";
    const decide = vi.fn(async () => JSON.stringify({ outcome: "stale" }));
    const backend = {
      narrativeStructureHealthDecide: decide,
    } as unknown as NapiBackendLike;
    const bound = bindRendererAuthorityForIpc(
      command,
      {
        payload: {
          origin: "human",
          projectId: "project-a",
          findingId: "a".repeat(64),
          expectedVersion: 3,
          expectedLineage: "lineage-a",
          decision: "snooze",
          untilMs: 1_000_000,
        },
      },
      719,
    );
    // Main adds keys such as the authority route and the journal id: the binding is not a copy.
    expect(Object.keys(bound.payload as object).length).toBeGreaterThan(7);

    await expect(
      NAPI_COMMANDS.narrative_structure_health_decide.run(
        backend,
        bound,
        {} as never,
      ),
    ).resolves.toEqual({ outcome: "stale" });
    expect(decide).toHaveBeenCalledWith({
      projectId: "project-a",
      findingId: "a".repeat(64),
      expectedVersion: 3,
      expectedLineage: "lineage-a",
      decision: "snooze",
      untilMs: 1_000_000,
    });
  });
});

describe("Mastra の委譲（Stop の確認）", () => {
  let agentModel: typeof import("./mastra/agentModel.testSupport.js");
  let turnOwner: typeof import("./mastraTurnOwner.js");
  let tokenizer: typeof import("../shared/mastraRead/tokenizer.testSupport.js");
  let wire: typeof import("../shared/mastraAgentTurnWire.js");
  let guard: Awaited<
    ReturnType<
      typeof import("./mastra/agentModel.testSupport.js").loadMastraForTest
    >
  >["guard"];

  beforeAll(async () => {
    agentModel = await import("./mastra/agentModel.testSupport.js");
    turnOwner = await import("./mastraTurnOwner.js");
    tokenizer = await import("../shared/mastraRead/tokenizer.testSupport.js");
    wire = await import("../shared/mastraAgentTurnWire.js");
    ({ guard } = await agentModel.loadMastraForTest());
  }, 30_000);
  afterAll(() => {
    guard.restore();
    expect(guard.external()).toEqual([]);
  });

  const turnId = "00000000-0000-4000-8000-00000000000a";
  const projectId = "test-project";
  const treeRow = { tempId: "tmp:s", nodeType: "scene", title: "test" };
  const tree = {
    id: "tree-1",
    name: "apply_ai_tree_plan" as const,
    input: {
      kind: "scaffold",
      ops: [{ op: "create", ...treeRow, parentRef: null }],
    },
  };

  const body = {
    id: "body-1",
    name: "propose_scene_body" as const,
    input: { sceneId: "scene", text: "本文", mode: "append" },
  };
  const bodyFields = {
    sceneId: body.input.sceneId,
    proposedContent: body.input.text,
    mode: body.input.mode,
  };

  type Question =
    import("../shared/mastraAgentTurnWire.js").MastraAgentTurnQuestionPayload;

  function delegatedAuthority(question: Question) {
    const { toolCallId, authorization } = question;
    const { executionId, chatMessageId, mainOwnedProvenanceId, capability } =
      authorization!;
    return {
      projectId,
      requestId: agentAuthorityRequestId({
        toolName: question.toolName,
        projectId,
        executionId,
        toolCallId,
      }),
      origin: "ai-apply",
      toolCallId,
      executionId,
      chatMessageId,
      mainOwnedProvenanceId,
      agentAuthorityCapability: capability,
    };
  }

  function treePayload(question: Question) {
    return {
      ...question.args,
      ...delegatedAuthority(question),
      creates: [
        {
          ...treeRow,
          id: "s",
          parentId: null,
          sortOrder: "a0",
          synopsis: null,
        },
      ],
      updates: [],
    };
  }

  function delegatedFixture(
    tool:
      | typeof tree
      | typeof body
      | { id: string; name: "create_event"; input: Record<string, unknown> },
  ) {
    const callerIdentity = {
      profileId: "profile",
      callerId: "caller",
      callerEpoch: 1,
      senderId: 7,
      workspaceId: "/fixture",
      sessionId: "session",
    };
    const context = {
      sender: Object.assign(new EventEmitter(), {
        id: 7,
        isDestroyed: (): boolean => false,
      }),
      win: Object.assign(new EventEmitter(), {
        id: 70,
        webContents: {},
        isDestroyed: (): boolean => false,
      }),
      callerIdentity,
    };
    let sends = 0;
    const delivery = deferred<Question>();
    const policyRow = (knowledgeWrite: boolean) =>
      JSON.stringify({
        __grimodexDbResultKind: "read",
        rows: [
          {
            ai_policy: JSON.stringify({
              preset: "full",
              toggles: {
                chat: true,
                bodyWrite: true,
                structureWrite: true,
                knowledgeWrite,
                analysis: true,
              },
            }),
          },
        ],
      });
    const backend = {
      aiAuditAppendBatch: async () => "{}",
      getAiSettings: async () => '{"provider":"anthropic"}',
      dbExecute: async () => policyRow(true),
      abortChatStream: async () => true,
      sendAgentMessage: async () => {
        const call = sends++ === 0 ? tool : undefined;
        return JSON.stringify(
          call
            ? {
                blocks: [{ type: "tool_use", ...call }],
                stopReason: "tool_use",
              }
            : {
                blocks: [{ type: "text", content: "done" }],
                stopReason: "end_turn",
              },
        );
      },
    } as unknown as NapiBackendLike;
    const issueWriteCapabilities = vi.fn<
      NonNullable<
        Parameters<
          typeof turnOwner.createMastraTurnOwner
        >[0]["issueWriteCapabilities"]
      >
    >((sender, args, response, backend, identity, defer) =>
      issueAgentAuthorityCapabilitiesForSender(
        sender,
        { ...args },
        response,
        backend,
        identity as Parameters<
          typeof issueAgentAuthorityCapabilitiesForSender
        >[4],
        defer,
        { issuer: "mastra" },
      ),
    );
    const profile = {
      restricted: false,
      unavailable: false,
      activating: false,
      isIssuedCallerIdentity: (identity: unknown) =>
        identity === callerIdentity,
    };
    const bindWriteCapability = vi.fn(consumeAndBindAgentAuthorityCapability);
    const owner = turnOwner.createMastraTurnOwner({
      approval: approvalFixture().approval,
      open: true,
      backend,
      appVersion: "test",
      tokenizer: tokenizer.createPerCodePointTokenizer(),
      secrets: { resolveApiKeyForRequest: () => "dummy" },
      profile,
      loadRuntime: () => import("./mastra/agentRuntime.js"),
      issueWriteCapabilities,
      agentAuthorityRequestId,
      bindWriteCapability,
      sendWriteCompleted: vi.fn(() => true),
      sendQuestion: (_, question) => {
        delivery.resolve(question);
        return true;
      },
    });
    function start() {
      return owner.start(context, {
        turnId,
        projectId,
        projectLoaded: true,
        chatSessionId: "chat",
        writerSessionId: "writer",
        currentSceneId: "scene",
        chatMessageId: "message",
        userMessageId: "user",
        messages: [
          { role: "system", content: "system" },
          { role: "user", content: "start" },
        ],
        route: {
          provider: "anthropic",
          model: "fixture",
          endpointId: null,
          apiVariant: null,
          expectedOllamaEndpoint: null,
          thinking: null,
          effort: null,
          reasoningEnabled: null,
          reasoningEffort: null,
          webSearch: null,
        },
        systemCacheSegments: null,
        systemVolatileTail: null,
        fullyInjectedIds: [],
        tools: [tool.name],
        loop: {
          tokenBudget: 10000,
          maxToolCalls: 10,
          maxUserQuestions: 8,
          contextWindow: 32000,
          requestMaxOutputTokens: 4096,
          language: "ja",
          fallbackSystem: "system",
          controlMessages: {
            callLimitMessage: "calls",
            tokenBudgetMessage: "tokens",
            userQuestionLimitMessage: "questions",
          },
        },
      });
    }
    async function run() {
      const result = await start();
      expect(wire.parseMastraAgentTurnStartResult(result)?.status).toBe(
        "completed",
      );
      if (result.status !== "completed" || !result.loopResult)
        throw new Error("missing loop result");
      return result.loopResult;
    }
    function stop() {
      const result = owner.cancel(context, { turnId });
      return result.status === "ok" && result.found;
    }
    registerIpcRouter(
      backend,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      owner,
    );
    return {
      backend,
      policyRow,
      run,
      stop,
      context,
      owner,
      question: delivery.promise,
    };
  }

  async function delegatedTree() {
    const h = delegatedFixture(tree);
    const writer = vi.fn(async () => JSON.stringify({ versions: [] }));
    h.backend.aiTreePlanApply = writer;
    registerIpcRouter(
      h.backend,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      h.owner,
    );
    const started = h.run();
    onTestFinished(async () => {
      if (h.stop()) await started;
    });
    const question = await Promise.race([
      h.question,
      started.then(() => {
        throw new Error("委譲の前に回が終了しました");
      }),
    ]);
    const payload = {
      ...treePayload(question),
      eventUid: "event",
      originalTransactionId: null,
      undoJournalId: null,
      sessionId: "writer",
      redo: false,
      updatedAt: "2026-12-04T00:00:00.000Z",
    };
    const apply = () =>
      invokeHandler()({ sender: h.context.sender }, "ai_tree_plan_apply", {
        payload: structuredClone(payload),
      });
    const read = vi.spyOn(h.backend, "dbExecute");
    return { ...h, started, question, apply, read, writer };
  }

  it.each(["workspace の切替", "送信元の終了"])(
    "方針を待つ間に%sで委譲が中断されたら書き込まない",
    async (reason) => {
      const h = await delegatedTree();
      const policy = deferred<string>();
      h.read.mockReturnValueOnce(policy.promise);
      const pending = h.apply();
      try {
        expect(h.read).toHaveBeenCalledOnce();
        expect(h.writer).not.toHaveBeenCalled();
        if (reason === "workspace の切替") {
          const aborted = expect(h.started).rejects.toThrow("workspace-switch");
          const lease = await h.owner.quiesceForWorkspaceSwitch();
          await lease.resume(true);
          await aborted;
        } else {
          const aborted = expect(h.started).rejects.toThrow("sender-gone");
          h.context.sender.emit("destroyed");
          await aborted;
        }
      } finally {
        policy.resolve(h.policyRow(true));
      }
      expect(await pending).toMatchObject({ ok: false });
      expect(h.writer).not.toHaveBeenCalled();
    },
  );

  it("委譲の結果を受けて終了した回の許可では書き込まない", async () => {
    const h = await delegatedTree();
    const { requestId, toolCallId } = h.question;
    const answer = await h.owner.answer(h.context, {
      requestId,
      result: {
        toolCallId,
        name: tree.name,
        content: null,
        summary: "validation failed",
        error: "validation failed",
        tokensUsed: 0,
      },
    });
    expect(answer.status).toBe("accepted");
    expect((await h.started).stoppedReason).toBe("completed");
    expect(await h.apply()).toMatchObject({ ok: false });
    expect(h.writer).not.toHaveBeenCalled();
  });

  it("同じ許可で同時に委譲しても一度だけ書き込む", async () => {
    const h = await delegatedTree();
    const policy = deferred<string>();
    h.read.mockReturnValue(policy.promise);
    const both = Promise.all([h.apply(), h.apply()]);
    try {
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.writer).not.toHaveBeenCalled();
    } finally {
      policy.resolve(h.policyRow(true));
    }
    expect((await both).map((response) => response.ok).sort()).toEqual([
      false,
      true,
    ]);
    expect(h.writer).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "有効な回では一度だけ書き込む（書込み後の回答の方針確認に失敗: %s）",
    async (fail) => {
      const h = await delegatedTree();
      expect(await h.apply()).toMatchObject({ ok: true });
      expect(h.writer).toHaveBeenCalledOnce();
      if (fail) h.read.mockRejectedValueOnce(new Error("policy unavailable"));
      const { requestId, toolCallId } = h.question;
      const answer = await h.owner.answer(h.context, {
        requestId,
        result: {
          toolCallId,
          name: tree.name,
          content: { createdIds: ["s"], movedIds: [], renamedIds: [] },
          undoId: "undo-tree",
          summary: "applied",
          tokensUsed: 1,
        },
      });
      expect(answer.status).toBe("accepted");
      const loop = await h.started;
      expect(loop.stoppedReason).toBe(fail ? "aborted" : "completed");
      expect(loop.toolCallRecords).toHaveLength(fail ? 0 : 1);
      expect(await h.apply()).toMatchObject({ ok: false });
      expect(h.writer).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    "propose_scene_body の委譲は有効な turn だけで書き込む（Stop: %s）",
    async (stop) => {
      const h = delegatedFixture(body);
      const send = vi.spyOn(h.backend, "sendAgentMessage");
      const writer = vi.fn(async () => "{}");
      h.backend.agentProposeSceneBody = writer;
      const started = h.run();
      try {
        const question = await h.question;
        expect(question.args).toEqual(body.input);
        expect(send.mock.calls[0]?.[0]).toMatchObject({
          auditContext: { pathId: "chat_agent_main" },
        });
        const payload = {
          ...delegatedAuthority(question),
          ...bodyFields,
        };
        if (stop) expect(h.stop()).toBe(true);
        const response = await invokeHandler()(
          { sender: h.context.sender },
          "agent_propose_scene_body",
          { payload },
        );
        expect(writer).toHaveBeenCalledTimes(stop ? 0 : 1);
        if (!stop) {
          expect(writer).toHaveBeenCalledWith(
            expect.objectContaining({
              ...bodyFields,
              authorityRoute: "interactive-agent-command",
              stagingId: expect.any(String),
            }),
          );
        }
        expect(response).toMatchObject(
          stop
            ? { ok: false, error: "AGENT_TOOL_POLICY_DENIED" }
            : { ok: true },
        );
      } finally {
        h.stop();
        await started;
      }
    },
  );

  it.each([
    { input: { title: "未定" }, precision: "unknown" },
    { input: { title: "未定", startGranularity: null }, precision: "unknown" },
    { input: { title: "到着", startTime: 0 }, precision: "exact" },
    { input: { title: "未定", precision: "approx" }, precision: "approx" },
  ])(
    "Mastra 経由と IPC 照合後のどちらでも、create_event の確度 $precision が保存処理に渡る（$input）",
    async ({ input, precision }) => {
      const grant = await issueAgentCapability("create_event", input, 7);
      const h = delegatedFixture({
        id: "event-1",
        name: "create_event",
        input,
      });
      const writer = vi.fn(async () =>
        JSON.stringify({ entityId: "event", undoJournalId: "undo" }),
      );
      h.backend.agentEventCreate = writer;

      // 従来は renderer が既定を補い、Mastra はモデル入力を直接受け取る。
      const payload = agentCapabilityPayload(grant, {
        precision: defaultEventCreatePrecision(input),
        ...input,
        eventId: grant.expectedEntityId,
        sessionId: "writer",
      });
      const response = await invokeHandler()(
        { sender: h.context.sender },
        "agent_event_create",
        { payload },
      );
      expect(response).toMatchObject({ ok: true });
      expect(writer).toHaveBeenCalledOnce();
      await h.run();
      const expected = { ...input, precision };
      expect(writer.mock.calls).toMatchObject([[expected], [expected]]);
    },
  );

  it("Mastra の owner がいても従来の許可で propose_scene_body を書き込める", async () => {
    const grant = await issueAgentCapability(body.name, body.input, 7);
    const h = delegatedFixture(body);
    const writer = vi.fn(async () => "{}");
    h.backend.agentProposeSceneBody = writer;
    const response = await invokeHandler()(
      { sender: h.context.sender },
      "agent_propose_scene_body",
      { payload: agentCapabilityPayload(grant, bodyFields) },
    );
    expect(response).toMatchObject({ ok: true });
    expect(writer).toHaveBeenCalledOnce();
  });

  it("apply_ai_tree_plan の委譲は画面の回答待ちに Stop してから呼ぶと失効した許可を拒む", async () => {
    const h = await delegatedTree();
    expect(h.stop()).toBe(true);
    const response = await h.apply();
    await h.started;
    expect(h.writer).not.toHaveBeenCalled();
    // Stop で許可が消え、方針の再読込みなしに consumeAgentAuthorityCapability が拒み、bindRendererAuthorityForIpc が経路を空にする。
    expect(h.read).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      ok: false,
      error:
        "invalid args `authorityRoute` for command `ai_tree_plan_apply`: expected a non-empty string",
    });
  });

  it("apply_ai_tree_plan の委譲は方針の確認中に Stop されたら失効した許可を拒む", async () => {
    const h = await delegatedTree();
    const policy = deferred<string>();
    h.read.mockReturnValueOnce(policy.promise);
    const pending = h.apply();
    try {
      expect(h.read).toHaveBeenCalledOnce();
      expect(h.stop()).toBe(true);
      policy.resolve(h.policyRow(true));
      const response = await pending;
      expect(h.writer).toHaveBeenCalledTimes(0);
      // Stop で承認交換の許可が取り消され、方針の読取り後に経路を束縛できない。
      expect(response).toMatchObject({
        ok: false,
        error:
          "invalid args `authorityRoute` for command `ai_tree_plan_apply`: expected a non-empty string",
      });
    } finally {
      policy.resolve("{}");
      h.stop();
      await h.started;
    }
  });

  it.each([true, false])(
    "apply_ai_tree_plan の委譲は有効な turn だけで書き込む（Stop: %s）",
    async (stop) => {
      const h = delegatedFixture(tree);
      const writer = vi.fn(async () => JSON.stringify({ versions: [] }));
      h.backend.aiTreePlanApply = writer;
      const started = h.run();
      const payload = {
        ...treePayload(await h.question),
        eventUid: "event",
        originalTransactionId: null,
        undoJournalId: null,
        sessionId: "writer",
        redo: false,
        updatedAt: "2026-12-04T00:00:00.000Z",
      };
      const policy = deferred<string>();
      const read = vi.fn(() => policy.promise);
      h.backend.dbExecute = read;
      try {
        const result = invokeHandler()(
          { sender: h.context.sender },
          "ai_tree_plan_apply",
          { payload },
        );
        expect(read).toHaveBeenCalledOnce();
        if (stop) expect(h.stop()).toBe(true);
        policy.resolve(h.policyRow(true));
        const response = await result;
        expect(writer).toHaveBeenCalledTimes(stop ? 0 : 1);
        expect(response).toMatchObject(
          stop
            ? { ok: false, error: expect.stringContaining("authorityRoute") }
            : { ok: true },
        );
      } finally {
        policy.resolve("{}");
        h.stop();
        await started;
      }
    },
  );
});
