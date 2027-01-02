import {
  execFile,
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentApprovalBeginResult } from "../shared/agentApprovalWire.js";
import type { AgentRunErrorCode } from "../shared/agentRunTypes.js";
import { summaryPlain } from "../shared/summaryDocument.js";
import {
  AGENT_APPROVAL_FIXED_TEXT_LOCALES,
  AGENT_RUN_FIXED_TEXT_LOCALES,
} from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_CHECKPOINT_COMMAND } from "../shared/agentRunCheckpointWire.js";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
} from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  isAgentRunResumeResponse,
} from "../shared/agentRunResumeWire.js";
import { IPC, type CommandArgs, type Envelope } from "../shared/ipcContract.js";
import {
  bindCanonicalAuthorityContext,
  NAPI_COMMANDS,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import {
  HOLD_EVENT_STICKIES,
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_START_COMMAND,
  type MastraAgentTurnStartRequest,
} from "../shared/mastraAgentTurnWire.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import { deferred } from "../test-fixtures/deferred.js";
import {
  AGENT_APPROVAL_CAPABILITY_TTL_MS,
  createAgentApprovalExchange,
  type AgentApprovalPendingInfo,
} from "./agentApprovalExchange.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { createAgentApprovalTargetReader } from "./agentApprovalTargetReader.js";
import { createAgentEventDeleteGate } from "./agentApprovalEventDeleteGate.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import type { Reader, RunView } from "./agentRunInterrupted.js";
import { parseAgentRunLedger } from "./agentRunLedgerRead.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type {
  AgentRunApprovalPort,
  AgentRunLedgerEntry,
} from "./agentRunRecorderPort.js";
import {
  buildAdoptedBatchCheckpoint,
  markAdoptedCheckpointAwaiting,
} from "./agentRunResumeAdopted.js";
import { readBatchResumeCandidate } from "./agentRunResumeBatchCandidate.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import {
  agentAuthorityRequestId,
  bindRendererAuthorityForIpc,
  consumeAndBindAgentAuthorityCapability,
  isAgentToolPolicyAllowed,
  issueAgentAuthorityCapabilitiesForSender,
  prepareAgentAuthorityCapability,
  recordLegacyAgentResponse,
  registerIpcRouter,
} from "./ipc.js";
import type {
  AgentAuditRequest,
  AgentWireResponse,
} from "./mastra/agentWire.js";
import { approvalFixture as mastraApprovalFixture } from "./mastraApproval.testSupport.js";
import { createMainReadDb } from "./mastraRead/db.js";
import { createMastraTurnOwner } from "./mastraTurnOwner.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const ipc = vi.hoisted(() => ({
  getWindow: vi.fn(),
  fromWebContents: vi.fn(() => null as unknown),
  handle:
    vi.fn<
      (
        channel: string,
        handler: (
          event: { sender: unknown },
          command: unknown,
          args: unknown,
        ) => Promise<Envelope>,
      ) => void
    >(),
}));

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: ipc.fromWebContents },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
/** AI が詳細を読んだ後にする出来事と、その版。 */
const readEvents = vi.hoisted(() => new Map<string, number>());
vi.mock("../shared/agentEventReads.js", async (original) =>
  (await import("./agentEventReads.testSupport.js")).startWithReadEvents(
    original,
    readEvents,
  ),
);
vi.mock("./windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows.js")>()),
  getWindow: ipc.getWindow,
}));

type NativeBackendInstance = NapiBackendLike & {
  agentEventDeleteCheckMain(payload: unknown): Promise<string>;
} & Parameters<typeof createAgentRunRecorder>[0]["backend"] &
  Required<
    Pick<
      NapiBackendLike,
      | "openWorkspace"
      | "dbExecute"
      | "seedSampleWorkspace"
      | "shutdownWorkspaceLifecycle"
    >
  >;

// path は部品から組み立てる。scripts/ci-change-scope.test.mjs は相対の import を
// すべて解決できることを求め、CI のその段には .node がまだ無い。
const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackendInstance;
};

let root: string | undefined;
let backend: NativeBackendInstance | undefined;

afterEach(async () => {
  try {
    await backend?.shutdownWorkspaceLifecycle();
  } finally {
    ipc.fromWebContents.mockReset();
    if (root) await rm(root, { recursive: true, force: true });
    backend = undefined;
    root = undefined;
  }
});

const fixtureDigest = "a".repeat(64);
const fixtureAiPolicy =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';

async function openFixture({
  route = "legacy",
  projectId: fixtureProjectId,
  readPersistence = false,
  toolInputDigest = () => fixtureDigest,
  w0,
  binding,
  approvalRuns,
  mastraMemoryEnabled,
}: {
  approvalRuns?: Parameters<typeof createAgentRunRecorder>[0]["approvalRuns"];
  route?: TurnFixture["route"];
  /** 回の開始時の記憶設定。mastra の回で記憶が無効なら、承認の対象の引数を台帳に残さない（legacy は記憶に関係なく残す）。 */
  mastraMemoryEnabled?: boolean;
  projectId?: string;
  readPersistence?: boolean;
  toolInputDigest?: typeof agentToolInputDigest;
  w0?: TurnFixture["w0"];
  binding?: Pick<TurnFixture, "providerId" | "modelId" | "endpointHash">;
} = {}) {
  root = await mkdtemp(path.join(os.tmpdir(), "grimodex-agentrun-"));
  const appData = path.join(root, "app-data");
  await mkdir(appData);
  const native = new Backend(appData);
  backend = native;
  const { path: workspacePath, projectId: sampleProjectId } = JSON.parse(
    await native.seedSampleWorkspace("ja", fixtureAiPolicy),
  ) as { path: string; projectId: string };
  const openResult = await native.openWorkspace(workspacePath);
  const projectId = fixtureProjectId ?? sampleProjectId;
  if (fixtureProjectId) {
    const createdAt = new Date().toISOString();
    const writeContext = {
      projectId,
      sessionId: "a2-fixture",
      origin: "human",
    };
    await native.projectCreate!({
      ...writeContext,
      requestId: "a2-project-create",
      eventUid: "a2-project-create",
      title: "承認試験用の作品",
      createdAt,
      updatedAt: createdAt,
    });
    await native.projectPatch!({
      ...writeContext,
      requestId: "a2-project-policy",
      eventUid: "a2-project-policy",
      baseUpdatedAt: createdAt,
      updatedAt: new Date().toISOString(),
      patch: { aiPolicy: fixtureAiPolicy },
    });
  }
  const turn = {
    senderId: 7,
    projectId,
    chatSessionId: "chat",
    operationId: "turn",
    route,
    mastraMemoryEnabled,
    userMessageId: "user-message",
    assistantMessageId: "assistant-message",
    providerId: "fixture-provider",
    modelId: "fixture-model",
    endpointHash: "fixture-endpoint-hash",
    ...binding,
  } as const;
  const recorder = createAgentRunRecorder({
    backend: native,
    isEnabled: () => true,
    toolInputDigest,
    newRunId: randomUUID,
    approvalRuns,
    readTurnPersistence: readPersistence
      ? async ({
          projectId,
          chatSessionId,
          userMessageId,
          assistantMessageId,
        }) => {
          const { rows } = JSON.parse(
            await native.dbExecute(
              `SELECT m.role FROM chat_messages m
                JOIN chat_sessions s ON s.id = m.session_id
               WHERE s.project_id = ? AND s.id = ?
                 AND ((m.id = ? AND m.role = 'user')
                   OR (m.id = ? AND m.role = 'assistant'
                       AND (m.content <> '' OR m.metadata IS NOT NULL)))`,
              [projectId, chatSessionId, userMessageId, assistantMessageId],
              "all",
            ),
          ) as { rows: { role: string }[] };
          return {
            userMessageComplete: rows.some(({ role }) => role === "user"),
            assistantMessageComplete: rows.some(
              ({ role }) => role === "assistant",
            ),
          };
        }
      : undefined,
  });
  async function startRun(input: TurnFixture) {
    await native.dbExecute(
      "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      [input.chatSessionId, input.projectId, "Chat"],
      "run",
    );
    const started = await recorder.start(input);
    if (started.kind !== "recorded") throw new Error("expected a recorded Run");
    return { turn: input, runId: started.runId };
  }

  const { runId } = await startRun(
    w0 ? { ...turn, w0, userMessage: "依頼" } : turn,
  );
  const status = async (): Promise<unknown> =>
    JSON.parse(await native.agentRunGetStatus({ runId }));
  return {
    native,
    appData,
    openResult,
    workspacePath,
    recorder,
    turn,
    digest: fixtureDigest,
    runId,
    status,
    startAnotherRun: (label: string) =>
      startRun({ ...turn, chatSessionId: `chat-${label}`, operationId: label }),
  };
}

type TurnFixture = Parameters<
  ReturnType<typeof createAgentRunRecorder>["start"]
>[0];
type OpenApproval = Parameters<AgentRunApprovalPort["openApproval"]>[0];
type Fixture = Awaited<ReturnType<typeof openFixture>>;

async function recordToolCall(
  { recorder, turn }: { recorder: Fixture["recorder"]; turn: TurnFixture },
  {
    executionId,
    toolCallId,
    toolName,
  }: Pick<OpenApproval, "executionId" | "toolCallId" | "toolName">,
  modelInput: Record<string, unknown> = {},
) {
  expect(
    await recorder.recordResponse({
      ...turn,
      executionId,
      chatMessageId: turn.assistantMessageId,
      model: turn.modelId,
      toolUses: [{ id: toolCallId, name: toolName, input: modelInput }],
    }),
  ).toBe("recorded");
}

async function approvalFixture(
  record = true,
  options?: Parameters<typeof openFixture>[0],
) {
  const fixture = await openFixture(options);
  const { runId, digest, turn } = fixture;
  const entry: AgentRunLedgerEntry = {
    executionId: "execution",
    toolCallId: "tool-call",
    name: "update_fixture",
    argsDigest: digest,
    canonicalArgs: {},
    chatMessageId: turn.assistantMessageId,
    mainOwnedProvenanceId: "",
    model: turn.modelId,
    capabilityState: "not_issued",
    executionState: "pending",
  };
  const approval: OpenApproval = {
    runId,
    expectedVersion: 0,
    interactionId: "approval",
    executionId: entry.executionId,
    toolCallId: entry.toolCallId,
    toolName: entry.name,
    argsDigest: entry.argsDigest,
    request: "Apply the proposed change?",
    targetBasis: null,
  };
  if (record) await recordToolCall(fixture, approval);
  const pending = {
    runId,
    expectedVersion: 1,
    interactionId: approval.interactionId,
    interactionVersion: 0,
  };
  return { ...fixture, entry, approval, pending };
}

async function expectCode(promise: Promise<unknown>, code: AgentRunErrorCode) {
  await expect(promise).rejects.toHaveProperty("message", code);
}

async function readInteraction(
  native: NativeBackendInstance,
  interactionId: string,
) {
  const { rows } = JSON.parse(
    await native.dbExecute(
      "SELECT status, request, resolution FROM agent_run_interactions WHERE interaction_id = ?",
      [interactionId],
      "all",
    ),
  ) as {
    rows: { status: string; request: string; resolution: string | null }[];
  };
  return rows[0];
}

async function readLedger(native: NativeBackendInstance, runId: string) {
  const { rows } = JSON.parse(
    await native.dbExecute(
      "SELECT tool_call_ledger FROM agent_runs WHERE run_id = ?",
      [runId],
      "all",
    ),
  ) as { rows: { tool_call_ledger: string }[] };
  return JSON.parse(rows[0].tool_call_ledger) as AgentRunLedgerEntry[];
}

async function checkReopenedDeletion(
  { native, appData, workspacePath, turn, runId }: Fixture,
  eventId: string,
  committed: boolean,
  memoryEnabled: boolean,
) {
  expect(JSON.parse(await native.shutdownWorkspaceLifecycle()).status).toBe(
    "closed",
  );
  backend = undefined;
  // execFile resolves only after the reopened Native backend closes, the
  // child exits successfully and its output streams have ended.
  const probe = path.resolve(
    __dirname,
    "../test-fixtures/inspect-reopened-event-deletion.cjs",
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      probe,
      ADDON,
      appData,
      workspacePath,
      turn.chatSessionId,
      eventId,
      "delete_event",
    ],
    { timeout: 30_000, killSignal: "SIGKILL" },
  );
  const {
    run: unfinished,
    ledger,
    receipts,
    counts,
  } = JSON.parse(stdout) as {
    run: { runId: string; projectId: string; resumable: boolean };
    ledger: AgentRunLedgerEntry[];
    receipts: {
      requestId: string;
      receipt: string;
      changePayload: string | null;
    }[];
    counts: { remaining: number; writes: number };
  };
  expect(unfinished).toMatchObject({
    runId,
    projectId: turn.projectId,
    resumable: false,
  });
  expect(ledger).toHaveLength(1);
  const [call] = ledger;
  if (!call) throw new Error("missing tool call after reopening");
  expect(call).toMatchObject({
    name: "delete_event",
    // 記憶が無効な回の台帳は引数を残さない。決着は引数ではなく requestId と受領の記録で決める。
    canonicalArgs: memoryEnabled ? { eventId } : null,
    executionState: "pending",
    mainOwnedProvenanceId: expect.stringMatching(/\S/),
  });
  // Rebuild the request ID from the reopened ledger. The one-shot grant,
  // writer response and payload from the old Backend are not recovery inputs.
  const requestId = agentAuthorityRequestId({
    toolName: call.name,
    projectId: unfinished.projectId,
    executionId: call.executionId,
    toolCallId: call.toolCallId,
  });
  const matching = receipts.filter((row) => row.requestId === requestId);
  if (committed) {
    expect(matching).toHaveLength(1);
    const proof = matching[0]!;
    expect(JSON.parse(proof.receipt)).toMatchObject({
      entityId: eventId,
      undoJournalId: requestId,
    });
    expect(JSON.parse(proof.changePayload ?? "null")).toMatchObject({
      authorityEvidence: {
        validated: true,
        provenance: {
          requestId,
          mainOwnedProvenanceId: call.mainOwnedProvenanceId,
          toolCallId: call.toolCallId,
          executionId: call.executionId,
        },
      },
    });
  } else {
    expect(matching).toEqual([]);
  }
  expect(counts).toEqual(
    committed ? { remaining: 0, writes: 1 } : { remaining: 1, writes: 0 },
  );
}

async function checkReopenedWrite(
  { native, appData, workspacePath, turn, runId }: Fixture,
  toolName: "remove_event_relation" | "apply_ai_tree_plan",
  targetId: string,
  committed: boolean,
) {
  expect(JSON.parse(await native.shutdownWorkspaceLifecycle()).status).toBe(
    "closed",
  );
  backend = undefined;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      path.resolve(
        __dirname,
        "../test-fixtures/inspect-reopened-event-deletion.cjs",
      ),
      ADDON,
      appData,
      workspacePath,
      turn.chatSessionId,
      targetId,
      toolName,
    ],
    { timeout: 30_000, killSignal: "SIGKILL" },
  );
  const { run, ledger, receipts, counts } = JSON.parse(stdout) as {
    run: { runId: string; projectId: string; resumable: boolean };
    ledger: AgentRunLedgerEntry[];
    receipts: { requestId: string; changePayload: string | null }[];
    counts: { remaining: number; writes: number };
  };
  expect(run).toMatchObject({
    runId,
    projectId: turn.projectId,
    resumable: false,
  });
  expect(ledger).toHaveLength(1);
  const [call] = ledger;
  if (!call) throw new Error("missing tool call after reopening");
  expect(call).toMatchObject({
    name: toolName,
    canonicalArgs: null,
    executionState: "pending",
    mainOwnedProvenanceId: expect.stringMatching(/\S/),
  });
  // 開き直した台帳から requestId を作り直し、受領の記録で決着を確かめる。
  const requestId = agentAuthorityRequestId({
    toolName: call.name,
    projectId: run.projectId,
    executionId: call.executionId,
    toolCallId: call.toolCallId,
  });
  const matching = receipts.filter((row) => row.requestId === requestId);
  if (committed) {
    expect(matching).toHaveLength(1);
    expect(JSON.parse(matching[0]!.changePayload ?? "null")).toMatchObject({
      authorityEvidence: {
        validated: true,
        provenance: {
          requestId,
          mainOwnedProvenanceId: call.mainOwnedProvenanceId,
          toolCallId: call.toolCallId,
          executionId: call.executionId,
        },
      },
    });
  } else {
    expect(matching).toEqual([]);
  }
  expect(counts).toEqual(
    committed ? { remaining: 0, writes: 1 } : { remaining: 1, writes: 0 },
  );
}

async function saveTurnMessages(
  native: NativeBackendInstance,
  turn: TurnFixture,
) {
  for (const [id, role] of [
    [turn.userMessageId, "user"],
    [turn.assistantMessageId, "assistant"],
  ]) {
    await native.dbExecute(
      "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
      [id, turn.chatSessionId, role, "Fixture message"],
      "run",
    );
  }
}

/** 画面の AI が概要つきの項目を作る。許可の発行から create まで、実際の Main の経路を通す。 */
async function createCodexEntryThroughMain(
  { native, turn, openResult, workspacePath }: Fixture,
  { name, summary }: { name: string; summary: string },
) {
  const { projectId, senderId, assistantMessageId: chatMessageId } = turn;
  const profile = await createProfileEgressGate(native);
  profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
  const sender = { id: senderId, isDestroyed: () => false };
  const identity = profile.issueCallerIdentity(senderId);
  registerIpcRouter(native, {}, undefined, undefined, undefined, profile);
  const registration = ipc.handle.mock.calls.findLast(
    ([channel]) => channel === IPC.invoke,
  );
  if (!registration) throw new Error("Missing IPC handler");
  const [, route] = registration;
  await saveTurnMessages(native, turn);

  const executionId = "execution-summary-create";
  const toolCallId = "call-summary-create";
  const response = (await issueAgentAuthorityCapabilitiesForSender(
    senderId,
    {
      chatMessageId,
      model: "gpt-test",
      auditContext: { projectId, executionId, pathId: "chat_agent_main" },
    },
    {
      blocks: [
        {
          type: "tool_use",
          id: toolCallId,
          name: "create_codex_entry",
          input: { type: "character", name, summary },
        },
      ],
    },
    native,
    identity,
  )) as AgentWireResponse;
  const grant = response.agentAuthorityCapabilities?.[toolCallId];
  if (!grant?.expectedEntityId) {
    throw new Error("Missing Codex create capability");
  }
  const requestId = agentAuthorityRequestId({
    toolName: "create_codex_entry",
    projectId,
    executionId,
    toolCallId,
  });
  const result = await route({ sender }, "agent_codex_create", {
    payload: {
      projectId,
      requestId,
      eventUid: `${requestId}:event`,
      origin: "ai-apply",
      sessionId: "writer-session",
      toolCallId,
      executionId,
      chatMessageId,
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      agentAuthorityCapability: grant.capability,
      surface: null,
      entryId: grant.expectedEntityId,
      typeSlug: "character",
      name,
      summary,
      content: null,
      canonicalPayload: { type: "character", name, parentId: null },
    },
  });
  expect(result).toMatchObject({ ok: true });
  return {
    entryId: grant.expectedEntityId,
    /** renderer の bridge と同じ形で Main の handler を呼ぶ。 */
    invoke: (command: string, args?: Record<string, unknown>) =>
      route({ sender }, command, args ?? {}),
  };
}

type KnowledgeRow = {
  ai: number;
  total: number;
  modelBreakdown: Record<string, number>;
};

/**
 * 統計画面が使う renderer の module。specifier を literal にしないのは、
 * `tsc -p electron/tsconfig.json` に renderer の tree を読ませないため。
 */
interface AttributionModules {
  "@/features/attribution/projectStats": {
    loadKnowledgeAttributionStats(
      projectId: string,
    ): Promise<Record<string, KnowledgeRow>>;
  };
  "@/features/attribution/knowledgeSummaryRead": {
    loadKnowledgeSummaryAdjust(projectId: string): Promise<unknown>;
  };
  "@/features/attribution/knowledgeSummaryStats": {
    mergeKnowledgeSummaryStats(
      base: Record<string, KnowledgeRow>,
      adjust: unknown,
    ): Record<string, KnowledgeRow>;
  };
}

function renderer<K extends keyof AttributionModules>(
  specifier: K,
): Promise<AttributionModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<AttributionModules[K]>;
}

type McpClientModule = {
  launchProductJourneyMcpClient(options: {
    binaryPath: string;
    workspacePath: string;
    projectId: string;
    argsPrefix: string[];
    spawnProcess: (
      command: string,
      args: string[],
      options: SpawnOptions,
    ) => ChildProcess;
  }): Promise<{
    callTool(name: string): Promise<{ content: { text: string }[] }>;
    close(): Promise<void>;
  }>;
};

describe("agent_run_notify against the real Native addon", () => {
  it.each([
    {
      word: "completed",
      status: "completed",
      terminalReason: "completed",
      interruptReason: null,
    },
    {
      word: "project_switch",
      status: "interrupted",
      terminalReason: null,
      interruptReason: "workspace_switched",
    },
  ] as const)(
    "main 経由で legacy Run を開始し、$word を処理する",
    async (expected) => {
      const { native, recorder, turn, openResult, workspacePath } =
        await openFixture();
      const profile = await createProfileEgressGate(native);
      profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
      const sender = { id: turn.senderId, isDestroyed: () => false };
      ipc.getWindow.mockReturnValue({
        id: 1,
        isDestroyed: () => false,
        webContents: sender,
      });
      registerIpcRouter(
        native,
        {},
        undefined,
        undefined,
        undefined,
        profile,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          enabled: true,
          recorder,
          lifecycle: {
            recorder,
            workspaceMatches: (expectedPath) => workspacePath === expectedPath,
            resolveStartBinding: async () => ({
              providerId: turn.providerId,
              modelId: turn.modelId,
              endpointHash: turn.endpointHash,
            }),
          },
        },
      );
      const registration = ipc.handle.mock.calls.findLast(
        ([name]) => name === IPC.invoke,
      );
      if (!registration) throw new Error("grim:invoke was not registered");
      const [, invoke] = registration;
      const run = {
        ...turn,
        chatSessionId: "notify-chat",
        operationId: "notify-operation",
        userMessageId: "notify-user",
        assistantMessageId: "notify-assistant",
      };
      await native.dbExecute(
        "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
        [run.chatSessionId, run.projectId, "Notify Chat"],
        "run",
      );
      const scope = {
        projectId: run.projectId,
        operationId: run.operationId,
        expectedWorkspacePath: workspacePath,
      };
      const notify = async (request: AgentRunNotifyRequest) => {
        expect(
          await invoke({ sender }, AGENT_RUN_NOTIFY_COMMAND, request),
        ).toEqual({
          ok: true,
          value: { status: "recorded" },
        });
      };
      const start = {
        ...scope,
        event: "start",
        chatSessionId: run.chatSessionId,
        userMessageId: run.userMessageId,
        assistantMessageId: run.assistantMessageId,
        userMessage: "Fixture message",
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
      } satisfies AgentRunNotifyRequest;
      expect(
        await invoke(
          { sender: { ...sender, id: sender.id + 1 } },
          AGENT_RUN_NOTIFY_COMMAND,
          start,
        ),
      ).toEqual({
        ok: true,
        value: { status: "refused" },
      });
      expect(
        await invoke({ sender }, AGENT_RUN_NOTIFY_COMMAND, {
          ...start,
          callerIdentity: {},
        }),
      ).toEqual({
        ok: true,
        value: { status: "invalid" },
      });
      await notify(start);
      expect(ipc.getWindow).toHaveBeenCalledWith("main");
      expect(
        await invoke({ sender }, AGENT_RUN_NOTIFY_COMMAND, {
          ...scope,
          projectId: "other-project",
          event: "closed",
          word: "provider_error",
        }),
      ).toEqual({
        ok: true,
        value: { status: "unrecorded" },
      });
      if (expected.word === "completed") {
        const finalizing = {
          ...scope,
          event: "finalizing",
          word: expected.word,
          assistantMessageId: run.assistantMessageId,
        } as const;
        await notify(finalizing);
        await notify(finalizing);
        await saveTurnMessages(native, run);
        await notify({ ...scope, event: "finalized" });
      } else {
        // 途中経過も実 main の router を通し、認可と区分を経て Native の行に書く。
        await expect(
          recorder.recordResponse({
            ...run,
            executionId: "notify-execution",
            chatMessageId: run.assistantMessageId,
            model: run.modelId,
            toolUses: [
              { id: "read", name: "get_scene", input: { sceneId: "scene" } },
            ],
          }),
        ).resolves.toBe("recorded");
        const result = {
          toolUseId: "read",
          content: "Fixture result",
          isError: false,
          summary: "1 scene",
          tokensUsed: 2,
        };
        const checkpoint = {
          ...scope,
          cut: { kind: "tool_result", ...result },
        };
        expect(
          await invoke(
            { sender: { ...sender, id: sender.id + 1 } },
            AGENT_RUN_CHECKPOINT_COMMAND,
            checkpoint,
          ),
        ).toEqual({ ok: true, value: { status: "refused" } });
        expect(
          await invoke({ sender }, AGENT_RUN_CHECKPOINT_COMMAND, checkpoint),
        ).toEqual({ ok: true, value: { status: "recorded" } });
        const stored = JSON.parse(
          await native.dbExecute(
            "SELECT checkpoint FROM agent_runs WHERE project_id = ? AND chat_session_id = ? AND turn_id = ?",
            [run.projectId, run.chatSessionId, run.operationId],
            "all",
          ),
        ) as { rows: { checkpoint: string }[] };
        expect(JSON.parse(stored.rows[0].checkpoint)).toMatchObject({
          conversation: [
            { executionId: "notify-execution", results: [result] },
          ],
        });
        await notify({ ...scope, event: "closed", word: expected.word });
        // The real recorder rejects finalizing an interrupted Run, so the route returns unrecorded.
        expect(
          await invoke({ sender }, AGENT_RUN_NOTIFY_COMMAND, {
            ...scope,
            event: "finalizing",
            word: "completed",
            assistantMessageId: run.assistantMessageId,
          }),
        ).toEqual({
          ok: true,
          value: { status: "unrecorded" },
        });
      }

      const { rows } = JSON.parse(
        await native.dbExecute(
          "SELECT status, terminal_reason, interrupt_reason FROM agent_runs WHERE project_id = ? AND chat_session_id = ? AND turn_id = ?",
          [run.projectId, run.chatSessionId, run.operationId],
          "all",
        ),
      ) as { rows: unknown[] };
      expect(rows).toEqual([
        {
          status: expected.status,
          terminal_reason: expected.terminalReason,
          interrupt_reason: expected.interruptReason,
        },
      ]);
    },
  );
});

describe("AgentRun recorder against the real Native addon", () => {
  it("writes two Codex updates with the same toolCallId in different executions", async () => {
    const { native, turn, openResult, workspacePath } = await openFixture();
    const { projectId, senderId, assistantMessageId: chatMessageId } = turn;
    const profile = await createProfileEgressGate(native);
    profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
    const sender = { id: senderId, isDestroyed: () => false };
    const identity = profile.issueCallerIdentity(senderId);
    registerIpcRouter(native, {}, undefined, undefined, undefined, profile);
    const registration = ipc.handle.mock.calls.findLast(
      ([name]) => name === IPC.invoke,
    );
    if (!registration) throw new Error("Missing IPC handler");
    // Main の IPC の入口。許可の確認を通して書く往復なので、書き込みの pipeline spec と同じく
    // route と呼ぶ（意味の境界の検査は、製品の層が書き手を直接呼ぶのを止めるためのもの）。
    const [, route] = registration;
    await saveTurnMessages(native, turn);

    // サンプルの欄は人が書いた扱いで AI の更新が拒まれるので、概要が空の項目を使う。
    // 項目の表は通常の SQL では書けず、Native が開く DB は同じ process で開かないので、
    // 別 process で開く helper で入れる。
    const fixture = await openSqliteInChildProcess(
      path.join(workspacePath, "grimodex.db"),
    );
    try {
      await fixture
        .prepare("INSERT INTO codex_entries (id, project_id) VALUES (?, ?)")
        .run("request-id-entry", projectId);
    } finally {
      await fixture.close();
    }
    const {
      rows: [entry],
    } = JSON.parse(
      await native.dbExecute(
        "SELECT id, version FROM codex_entries WHERE project_id = ? AND id = ?",
        [projectId, "request-id-entry"],
        "all",
      ),
    ) as { rows: { id: string; version: number }[] };
    if (!entry) throw new Error("Missing Codex entry for the update");

    const toolName = "update_codex_entry";
    const toolCallId = "call_0";
    const write = async (
      executionId: string,
      summary: string,
      baseVersion: number,
    ) => {
      const response = (await issueAgentAuthorityCapabilitiesForSender(
        senderId,
        {
          chatMessageId,
          auditContext: { projectId, executionId, pathId: "chat_agent_main" },
        },
        {
          blocks: [
            {
              type: "tool_use",
              id: toolCallId,
              name: toolName,
              input: { id: entry.id, summary },
            },
          ],
        },
        native,
        identity,
      )) as AgentWireResponse;
      const grant = response.agentAuthorityCapabilities?.[toolCallId];
      if (!grant) throw new Error("Missing Codex update capability");
      const requestId = agentAuthorityRequestId({
        toolName,
        projectId,
        executionId,
        toolCallId,
      });
      const result = await route({ sender }, "agent_codex_update", {
        payload: {
          projectId,
          requestId,
          eventUid: `${requestId}:event`,
          origin: "ai-apply",
          sessionId: "writer-session",
          entryId: entry.id,
          summary,
          baseVersion,
          canonicalPayload: { fields: ["summary"] },
          toolCallId,
          executionId,
          chatMessageId,
          mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
          agentAuthorityCapability: grant.capability,
        },
      });
      return { result, requestId };
    };

    const first = await write("execution-1", "First update", entry.version);
    expect(first.result).toMatchObject({
      ok: true,
      value: {
        entityId: entry.id,
        version: entry.version + 1,
        undoJournalId: first.requestId,
      },
    });
    const second = await write(
      "execution-2",
      "Second update",
      entry.version + 1,
    );
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.result).toMatchObject({
      ok: true,
      value: {
        entityId: entry.id,
        version: entry.version + 2,
        undoJournalId: second.requestId,
      },
    });
    const conflict = await write(
      "execution-2",
      "Conflicting update",
      entry.version + 1,
    );
    expect(conflict.requestId).toBe(second.requestId);
    expect(conflict.result).toMatchObject({
      ok: false,
      error: expect.stringContaining("IDEMPOTENCY_CONFLICT"),
    });
    const { rows } = JSON.parse(
      await native.dbExecute(
        "SELECT summary, version FROM codex_entries WHERE project_id = ? AND id = ?",
        [projectId, entry.id],
        "all",
      ),
    );
    expect(rows).toMatchObject([{ version: entry.version + 2 }]);
    expect(summaryPlain(rows[0].summary)).toBe("Second update");
  });

  it("実 Native の create は、概要の出典の行を作らず、概要の印に実モデル名を残す", async () => {
    const fixture = await openFixture();
    const { native } = fixture;
    const { entryId } = await createCodexEntryThroughMain(fixture, {
      name: "実Nativeの概要",
      summary: "要約",
    });
    const { rows: spanRows } = JSON.parse(
      await native.dbExecute(
        "SELECT model FROM authorship_spans WHERE codex_entry_id = ?",
        [entryId],
        "all",
      ),
    ) as { rows: unknown[] };
    expect(spanRows).toEqual([]);
    const { rows } = JSON.parse(
      await native.dbExecute(
        "SELECT summary FROM codex_entries WHERE id = ?",
        [entryId],
        "all",
      ),
    ) as { rows: { summary: string }[] };
    const summaryDocument = JSON.parse(rows[0]!.summary) as {
      content?: Array<{
        content?: Array<{
          text?: string;
          marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
        }>;
      }>;
    };
    const mark = summaryDocument.content?.[0]?.content?.[0]?.marks?.find(
      (candidate) => candidate.type === "authorship",
    );
    expect(mark?.attrs).toMatchObject({ source: "ai", model: "gpt-test" });
  });

  it("画面の AI が作った項目の概要は、統計画面の集計で 1 回だけ数える", async () => {
    const fixture = await openFixture({ projectId: "summary-attribution" });
    const { projectId } = fixture.turn;
    const { entryId, invoke } = await createCodexEntryThroughMain(fixture, {
      name: "集計の項目",
      summary: "要約の本文",
    });
    // 画面の読みは、preload の bridge を Main の handler に向けてそのまま動かす。
    (globalThis as Record<string, unknown>).window = {
      grimodex: { invoke },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    };
    onTestFinished(() => {
      delete (globalThis as Record<string, unknown>).window;
    });
    const { loadKnowledgeAttributionStats } = await renderer(
      "@/features/attribution/projectStats",
    );
    const { loadKnowledgeSummaryAdjust } = await renderer(
      "@/features/attribution/knowledgeSummaryRead",
    );
    const { mergeKnowledgeSummaryStats } = await renderer(
      "@/features/attribution/knowledgeSummaryStats",
    );

    const knowledge = mergeKnowledgeSummaryStats(
      await loadKnowledgeAttributionStats(projectId),
      await loadKnowledgeSummaryAdjust(projectId),
    );

    expect(Object.keys(knowledge)).toEqual([`codex:${entryId}`]);
    expect(knowledge[`codex:${entryId}`]).toMatchObject({
      ai: 5,
      total: 5,
      modelBreakdown: { "gpt-test": 5 },
    });
  });

  // MCP の binary を GRIMODEX_MCP_PATH で渡さない環境では飛ばす（CI は渡さない）。
  // MCP の数え方は、CI では grimodex-mcp の共有の表の試験で確かめる。
  it.skipIf(!process.env.GRIMODEX_MCP_PATH)(
    "画面の AI が作った項目の概要は、MCP の全体集計で 1 回だけ数える（GRIMODEX_MCP_PATH が無いと飛ばす）",
    async () => {
      const fixture = await openFixture({ projectId: "summary-attribution" });
      await createCodexEntryThroughMain(fixture, {
        name: "集計の項目",
        summary: "要約の本文",
      });
      const home = path.join(root!, "mcp-home");
      await mkdir(home);
      const specifier = "../scripts/product-journey-mcp-client.mjs";
      const { launchProductJourneyMcpClient } = (await import(
        /* @vite-ignore */ specifier
      )) as McpClientModule;
      const client = await launchProductJourneyMcpClient({
        binaryPath: process.env.GRIMODEX_MCP_PATH!,
        workspacePath: fixture.workspacePath,
        projectId: fixture.turn.projectId,
        argsPrefix: [
          "--readonly",
          "--profile-egress-file",
          path.join(home, "profile-egress.json"),
        ],
        spawnProcess: (command, args, options) =>
          spawn(command, args, {
            ...options,
            env: {
              ...process.env,
              HOME: home,
              XDG_DATA_HOME: home,
              APPDATA: home,
              USERPROFILE: home,
            },
          }),
      });
      try {
        const { content } = await client.callTool("get_attribution_report");
        const report = JSON.parse(content[0]!.text) as {
          total_char_count: number;
          by_source: unknown[];
        };
        expect(report.by_source).toEqual([
          { source: "ai", char_count: 5, span_count: 1 },
        ]);
        expect(report.total_char_count).toBe(5);
      } finally {
        await client.close();
      }
    },
  );

  it("opens and decides a recorded tool call through the real approval exchange", async () => {
    const { native, recorder, turn, runId, status } = await openFixture({
      toolInputDigest: agentToolInputDigest,
    });
    const executionId = "execution";
    const toolCallId = "tool-call";
    const toolName = "update_codex_entry";
    // Padding makes the model digest differ from the recorder's raw-input fallback.
    const modelInput = { id: "entry-1", name: " Revised " };
    const invocation = {
      executionId,
      chatMessageId: turn.assistantMessageId,
      model: turn.modelId,
    };
    expect(
      await recorder.recordResponse({
        ...turn,
        ...invocation,
        toolUses: [{ id: toolCallId, name: toolName, input: modelInput }],
      }),
    ).toBe("recorded");
    const owner = { senderId: turn.senderId, projectId: turn.projectId };
    const run = recorder.resolveRun({ ...owner, executionId });
    if (run.kind !== "recorded") throw new Error("expected ledger binding");

    const interactionId = "approval";
    const target = {
      summary: "Rename the codex entry",
      basis: null,
      baseVersions: [{ id: modelInput.id, version: 1 }],
      expected: null,
    };
    const grant = { mainOwnedProvenanceId: "provenance" };
    let notify!: (info: AgentApprovalPendingInfo) => void;
    const pending = new Promise<AgentApprovalPendingInfo>((resolve) => {
      notify = resolve;
    });
    const controller = new AbortController();
    const exchange = createAgentApprovalExchange({
      port: recorder,
      acquireWait: () => () => undefined,
      inputDigest: agentToolInputDigest,
      isPolicyAllowed: () => true,
      readTarget: () => target,
      prepareCapability: () => ({ grant, activate() {}, revoke() {} }),
      onPending: notify,
      setTimer: () => () => {},
      newId: () => interactionId,
    });
    const request = exchange.request({
      ...owner,
      ...invocation,
      toolCallId,
      toolName,
      modelInput,
      observed: target,
      run,
      signal: controller.signal,
    });
    try {
      expect(await Promise.race([pending, request])).toMatchObject({
        interactionId,
        executionId,
        toolCallId,
        toolName,
      });
      expect(await status()).toMatchObject({
        runId,
        version: 1,
        status: "waiting_approval",
      });
      expect(
        exchange.resolve({ ...owner, interactionId, decision: "approved" }),
      ).toBe("accepted");
      expect(await request).toEqual({ kind: "approved", interactionId, grant });
      expect(await status()).toMatchObject({
        runId,
        version: 2,
        status: "running",
      });
      expect(await readInteraction(native, interactionId)).toMatchObject({
        status: "resolved",
        resolution: "approved",
      });
    } finally {
      controller.abort();
      await request;
    }
  });

  it.each(
    (["remove_event_relation", "apply_ai_tree_plan"] as const).flatMap(
      (toolName) =>
        (["rollback", "after"] as const).map((interruptAt) => ({
          toolName,
          interruptAt,
        })),
    ),
  )(
    "approved $toolName with memory off, settles after reopening (interrupted $interruptAt)",
    async ({ toolName, interruptAt }) => {
      const relation = toolName === "remove_event_relation";
      const fixture = await openFixture({
        route: "mastra",
        projectId: randomUUID(),
        toolInputDigest: agentToolInputDigest,
        mastraMemoryEnabled: false,
      });
      const { native, recorder, turn, openResult, workspacePath, runId } =
        fixture;
      const { projectId, senderId } = turn;
      const seedWrite = (id: string) =>
        bindCanonicalAuthorityContext(
          {
            projectId,
            requestId: `agent-tool:seed-${id}`,
            sessionId: "seed-session",
            executionId: `seed-execution-${id}`,
            mainOwnedProvenanceId: `seed-provenance-${id}`,
          },
          "interactive-agent-command",
        );
      const causeId = "approval-cause";
      const effectId = "approval-effect";
      if (relation) {
        for (const id of [causeId, effectId]) {
          await native.agentEventCreate({
            ...seedWrite(id),
            eventId: id,
            title: id,
            startTime: 0,
          });
        }
        await native.agentEventRelationAdd({
          ...seedWrite("relation"),
          causeEventId: causeId,
          effectEventId: effectId,
        });
      }
      const sceneId = "approval-scene";
      if (!relation) {
        // 人が作った題は AI の構成案で直せないので、AI が作った場面を用意する。
        const scene = { id: sceneId, nodeType: "scene", title: "title" };
        await native.aiTreePlanApply!({
          ...seedWrite("scene"),
          origin: "ai-apply",
          eventUid: "approval-scene-create",
          surface: "in-app-agent",
          kind: "scaffold",
          updatedAt: new Date().toISOString(),
          model: turn.modelId,
          traceId: "approval-scene-create",
          creates: [
            {
              ...scene,
              tempId: "tmp:scene",
              parentId: null,
              sortOrder: "a0",
              synopsis: null,
            },
          ],
          updates: [],
          ops: [
            {
              op: "create",
              tempId: "tmp:scene",
              parentRef: null,
              nodeType: "scene",
              title: "title",
              synopsis: null,
              pos: {},
            },
          ],
          redo: false,
          originalTransactionId: null,
          undoJournalId: null,
        });
      }
      const sceneVersion = async () => {
        const { rows } = JSON.parse(
          await native.dbExecute(
            "SELECT version FROM tree_nodes WHERE id = ?",
            [sceneId],
            "all",
          ),
        ) as { rows: { version: number }[] };
        return rows[0]!.version;
      };
      const baseVersion = relation ? 0 : await sceneVersion();
      const targetId = relation ? causeId : sceneId;
      const modelInput: Record<string, unknown> = relation
        ? { causeEventId: causeId, effectEventId: effectId }
        : {
            kind: "reorganize",
            ops: [{ op: "rename", nodeId: sceneId, title: "approved title" }],
          };

      const profile = await createProfileEgressGate(native);
      profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
      const call = {
        senderId,
        projectId,
        executionId: "write-execution",
        toolCallId: "write-call",
        toolName,
        modelInput,
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
      };
      await recordToolCall(fixture, call, modelInput);
      const run = recorder.resolveRun(call);
      if (run.kind !== "recorded") throw new Error("expected a recorded Run");
      const pending = deferred<AgentApprovalPendingInfo>();
      const exchange = createMainAgentApprovalExchange(
        {
          backend: native,
          profile,
          identity: profile.issueCallerIdentity(senderId),
          sender: { id: senderId, isDestroyed: () => false },
          projectId,
        },
        {
          port: recorder,
          acquireWait: () => () => undefined,
          onPending: pending.resolve,
          setTimer: () => () => {},
          newId: randomUUID,
        },
      );
      const openApproval = await exchange.observeResponse(call);
      if (!openApproval) throw new Error("承認対象を読み取れませんでした");
      const controller = new AbortController();
      const outcome = openApproval(run, controller.signal);
      onTestFinished(async () => {
        controller.abort();
        await outcome;
      });
      const opened = await Promise.race([pending.promise, outcome]);
      if (!("toolName" in opened))
        throw new Error(`承認を開けませんでした (${opened.kind})`);
      expect(
        exchange.resolve({
          senderId,
          projectId,
          interactionId: opened.interactionId,
          decision: "approved",
        }),
      ).toBe("accepted");
      const approval = await outcome;
      if (approval.kind !== "approved")
        throw new Error(`expected approval, got ${approval.kind}`);
      const { grant } = approval;

      const command = relation
        ? "agent_event_relation_remove"
        : "ai_tree_plan_apply";
      const requestId = agentAuthorityRequestId({
        toolName,
        projectId,
        executionId: grant.executionId,
        toolCallId: call.toolCallId,
      });
      const context = {
        projectId,
        requestId,
        sessionId: "writer-session",
        origin: "ai-apply",
        toolCallId: call.toolCallId,
        executionId: grant.executionId,
        chatMessageId: grant.chatMessageId,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        agentAuthorityCapability: grant.capability,
      };
      const payload = relation
        ? {
            ...modelInput,
            ...context,
            eventUid: `${requestId}:event`,
            originalTransactionId: null,
            undoJournalId: null,
          }
        : {
            ...modelInput,
            ...context,
            surface: "in-app-agent",
            model: turn.modelId,
            traceId: requestId,
            redo: false,
            updatedAt: new Date().toISOString(),
            creates: [],
            updates: [
              {
                id: sceneId,
                baseVersion,
                placement: null,
                title: "approved title",
              },
            ],
          };
      const bound = await consumeAndBindAgentAuthorityCapability(
        command,
        payload,
        senderId,
        native,
      );
      if (!bound) throw new Error("expected a Main-bound write");
      const write = () =>
        NAPI_COMMANDS[command]!.run(
          native,
          { payload: bound },
          { backend: native, shell: {} },
        );
      if (interruptAt === "rollback") {
        // 承認の後に対象の版を進め、書き込みを版の不一致で取り消させる。
        if (relation) {
          await native.agentEventUpdate({
            ...seedWrite("bump"),
            eventId: causeId,
            baseVersion: 1,
            title: "bumped",
          });
        } else {
          await native.treeNodePatch!(
            bindCanonicalAuthorityContext(
              {
                projectId,
                requestId: "approval-scene-bump",
                sessionId: "author",
                nodeId: sceneId,
                baseVersion,
                bumpVersion: true,
                patch: { synopsis: "bumped" },
                updatedAt: new Date().toISOString(),
              },
              "human-direct",
            ),
          );
        }
        await expect(write()).rejects.toThrow(/version/i);
      } else {
        await write();
      }
      // 書き込みの返信は記録器へ渡さず、workspace を閉じる。
      expect(await readLedger(native, runId)).toEqual([
        expect.objectContaining({ canonicalArgs: null }),
      ]);
      await checkReopenedWrite(
        fixture,
        toolName,
        targetId,
        interruptAt === "after",
      );
    },
  );

  it.each([
    "allowed",
    "body disabled",
    "invalid policy",
    "target deleted",
    "origin closed",
    "workspace closed",
    "closed before notification",
  ])(
    "rereads the originating project's policy and tree target on approval: %s",
    async (scenario) => {
      const fixture = await openFixture({
        toolInputDigest: agentToolInputDigest,
      });
      const { native, recorder, turn, openResult, workspacePath } = fixture;
      const { senderId, projectId } = turn;
      const profile = await createProfileEgressGate(native);
      profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
      const identity = profile.issueCallerIdentity(senderId);
      const dbExecute = vi.fn(
        (...args: Parameters<NapiBackendLike["dbExecute"]>) =>
          native.dbExecute(...args),
      );
      const { rows } = JSON.parse(
        await native.dbExecute(
          "SELECT id, version FROM tree_nodes WHERE project_id = ? AND node_type='scene' ORDER BY id LIMIT 1",
          [projectId],
          "get",
        ),
      ) as { rows: { id: string; version: number }[] };
      const node = rows[0]!;
      const modelInput = {
        kind: "reorganize",
        ops: [
          {
            op: "create",
            tempId: "tmp:new",
            nodeType: "scene",
            parentRef: null,
            title: "Scene",
            synopsis: "Synopsis",
          },
          { op: "rename", nodeId: node.id, title: "Revised" },
        ],
      };
      const call = {
        senderId,
        projectId,
        executionId: "tree-execution",
        toolCallId: "tree-call",
        toolName: "apply_ai_tree_plan",
        modelInput,
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
      };
      await recordToolCall(fixture, call, modelInput);
      const run = recorder.resolveRun(call);
      if (run.kind !== "recorded") throw new Error("expected a recorded Run");
      let closed = false;
      let notify!: (value: AgentApprovalPendingInfo) => void;
      const pending = new Promise<AgentApprovalPendingInfo>((resolve) => {
        notify = resolve;
      });
      if (scenario === "closed before notification") {
        const originalOpen = recorder.openApproval.bind(recorder);
        vi.spyOn(recorder, "openApproval").mockImplementation(
          async (...args) => {
            const opened = await originalOpen(...args);
            closed = true;
            return opened;
          },
        );
      }
      const exchange = createMainAgentApprovalExchange(
        {
          projectId,
          profile,
          identity,
          sender: { id: senderId, isDestroyed: () => closed },
          backend: { dbExecute },
        },
        {
          port: recorder,
          acquireWait: () => () => undefined,
          onPending: notify,
          newId: () => "tree-approval",
          setTimer: () => () => {},
        },
      );
      expect(
        await exchange.observeResponse({ ...call, projectId: "different" }),
      ).toBeNull();
      expect(
        await exchange.observeResponse({ ...call, senderId: senderId + 1 }),
      ).toBeNull();
      expect(dbExecute).not.toHaveBeenCalled();
      const openApproval = await exchange.observeResponse(call);
      if (!openApproval) throw new Error("expected an observed tree target");
      // Mutating the provider's object after the response must never change
      // the policy axes or the arguments compared against the durable ledger.
      modelInput.ops.splice(0, 1);
      const controller = new AbortController();
      const outcome = openApproval(run, controller.signal);
      try {
        if (scenario === "closed before notification") {
          expect(await Promise.race([pending, outcome])).toEqual({
            kind: "aborted",
          });
          return;
        }
        expect(await Promise.race([pending, outcome])).toMatchObject({
          interactionId: "tree-approval",
        });
        if (scenario === "body disabled" || scenario === "invalid policy") {
          const policy =
            scenario === "invalid policy"
              ? "{}"
              : JSON.stringify({
                  preset: "custom",
                  toggles: {
                    chat: true,
                    bodyWrite: false,
                    analysis: true,
                    structureWrite: true,
                    knowledgeWrite: true,
                  },
                });
          const { rows } = JSON.parse(
            await native.dbExecute(
              "SELECT updated_at FROM projects WHERE id = ?",
              [projectId],
              "get",
            ),
          ) as { rows: { updated_at: string }[] };
          await native.projectPatch!(
            bindCanonicalAuthorityContext(
              {
                projectId,
                requestId: "policy-change",
                sessionId: "author",
                writerSessionId: "author",
                baseUpdatedAt: rows[0]!.updated_at,
                updatedAt: new Date().toISOString(),
                patch: { aiPolicy: policy },
              },
              "human-direct",
            ),
          );
        } else if (scenario === "target deleted") {
          await native.treeNodeDelete(
            bindCanonicalAuthorityContext(
              {
                projectId,
                sessionId: "author",
                requestId: "author-deletes-target",
                nodeId: node.id,
              },
              "human-direct",
            ),
          );
        } else if (scenario === "origin closed") {
          closed = true;
        } else if (scenario === "workspace closed") {
          await native.shutdownWorkspaceLifecycle();
          profile.observeBackendEvent?.(
            "workspace:lifecycle-state",
            JSON.parse(await native.getWorkspaceLifecycleView!()),
          );
          expect(profile.isIssuedCallerIdentity(identity)).toBe(false);
        }
        const ownerLost = closed || scenario === "workspace closed";
        expect(
          exchange.resolve({
            senderId,
            projectId,
            interactionId: "tree-approval",
            decision: scenario === "workspace closed" ? "rejected" : "approved",
          }),
        ).toBe(ownerLost ? "unknown" : "accepted");
        const kind = ownerLost
          ? "aborted"
          : scenario === "allowed"
            ? "approved"
            : "superseded";
        const decision = await outcome;
        expect(decision).toMatchObject({ kind });
        if (decision.kind === "approved") {
          expect(decision.grant).toMatchObject({
            capability: expect.any(String),
            executionId: call.executionId,
          });
        } else {
          expect(decision).not.toHaveProperty("grant");
        }
        const policyReads = dbExecute.mock.calls.filter(([sql]) =>
          sql.includes("SELECT ai_policy"),
        );
        expect(policyReads).toHaveLength(ownerLost ? 1 : 2);
        for (const [, params, , caller] of policyReads) {
          expect(params).toEqual([projectId]);
          expect(caller).toBe(JSON.stringify(identity));
        }
      } finally {
        controller.abort();
        await outcome;
      }
    },
  );

  it.each([
    {
      changeRelation: true,
      memoryEnabled: true,
      outcome: "preserves the event when a child changes",
    },
    {
      changeRelation: false,
      memoryEnabled: true,
      outcome: "deletes once and replays the receipt",
    },
    {
      interruptAt: "before",
      memoryEnabled: true,
      outcome:
        "leaves the event intact when the workspace closes before dispatch",
    },
    {
      interruptAt: "rollback",
      changeRelation: true,
      memoryEnabled: true,
      outcome: "keeps a rolled-back deletion unapplied after reopening",
    },
    {
      interruptAt: "after",
      memoryEnabled: true,
      outcome:
        "retains proof of a committed deletion when the writer result is lost",
    },
    {
      interruptAt: "rollback",
      changeRelation: true,
      memoryEnabled: false,
      outcome:
        "with memory off, keeps a rolled-back deletion unapplied after reopening",
    },
    {
      interruptAt: "after",
      memoryEnabled: false,
      outcome:
        "with memory off, retains proof of a committed deletion when the writer result is lost",
    },
  ])("approved delete_event $outcome", async (testCase) => {
    const { changeRelation, interruptAt, memoryEnabled } = testCase;
    const fixture = await openFixture({
      route: interruptAt ? "mastra" : "legacy",
      toolInputDigest: agentToolInputDigest,
      mastraMemoryEnabled: memoryEnabled,
    });
    const { native, recorder, turn, openResult, workspacePath } = fixture;
    const { projectId, senderId } = turn;
    const eventId = "approval-delete-target";
    const causeId = "approval-delete-cause";
    const effectId = "approval-delete-effect";
    const seedWrite = (id: string) =>
      bindCanonicalAuthorityContext(
        {
          projectId,
          requestId: `agent-tool:seed-${id}`,
          sessionId: "seed-session",
          executionId: `seed-execution-${id}`,
          mainOwnedProvenanceId: `seed-provenance-${id}`,
        },
        "interactive-agent-command",
      );
    for (const id of [eventId, causeId, effectId]) {
      await native.agentEventCreate({
        ...seedWrite(id),
        eventId: id,
        title: id,
        startTime: 0,
      });
    }
    await native.agentEventRelationAdd({
      ...seedWrite("relation"),
      causeEventId: causeId,
      effectEventId: eventId,
    });

    const gate = await createProfileEgressGate(native);
    gate.observeWorkspaceOpenResult?.(openResult, workspacePath);
    const identity = gate.issueCallerIdentity(senderId);
    const readTarget = createAgentApprovalTargetReader({
      readDb: createMainReadDb({ backend: native, identity }),
      eventDeleteGate: createAgentEventDeleteGate({ backend: native }),
    });
    const toolName = "delete_event";
    const modelInput = { eventId };
    const call = {
      toolName,
      toolCallId: "delete-call",
      executionId: "delete-execution",
    };
    await recordToolCall(fixture, call, modelInput);
    const run = recorder.resolveRun({
      senderId,
      projectId,
      executionId: call.executionId,
    });
    if (run.kind !== "recorded")
      throw new Error("expected a recorded tool call");
    const observed = await readTarget({ projectId, toolName, modelInput });
    const children = {
      participants: [],
      sceneLinks: [],
      causeEventIds: [causeId],
      effectEventIds: [],
    };
    expect(observed).toMatchObject({
      baseVersions: [{ id: eventId, version: 1 }],
      expected: { kind: "delete_event", ...children },
    });

    const interactionId = "approve-delete";
    const controller = new AbortController();
    let notify!: (info: AgentApprovalPendingInfo) => void;
    const pending = new Promise<AgentApprovalPendingInfo>((resolve) => {
      notify = resolve;
    });
    const exchange = createAgentApprovalExchange({
      port: recorder,
      acquireWait: () => () => undefined,
      isPolicyAllowed: (request) =>
        isAgentToolPolicyAllowed(
          native,
          request.projectId,
          request.toolName,
          identity,
        ),
      inputDigest: agentToolInputDigest,
      readTarget,
      prepareCapability: (request, approvedTarget) => {
        const canonicalInputDigest = agentToolInputDigest(
          request.toolName,
          request.modelInput,
        );
        if (!canonicalInputDigest) return null;
        const prepared = prepareAgentAuthorityCapability({
          ...request,
          canonicalInputDigest,
          approvedTarget,
          origin: "approval-exchange",
          ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
        });
        if (!prepared) return null;
        return {
          ...prepared,
          activate: (ttlMs: number) => prepared.activate(undefined, ttlMs),
        };
      },
      onPending: notify,
      setTimer: () => () => {},
      newId: () => interactionId,
    });
    const request = exchange.request({
      ...call,
      senderId,
      projectId,
      modelInput,
      observed,
      run,
      model: turn.modelId,
      chatMessageId: turn.assistantMessageId,
      signal: controller.signal,
    });
    try {
      expect(await Promise.race([pending, request])).toMatchObject({
        interactionId,
        toolName,
      });
      expect(
        exchange.resolve({
          senderId,
          projectId,
          interactionId,
          decision: "approved",
        }),
      ).toBe("accepted");
      const approval = await request;
      if (approval.kind !== "approved")
        throw new Error(`expected approval, got ${approval.kind}`);
      if (changeRelation) {
        const command = "event_relation_add";
        const payload = {
          causeEventId: eventId,
          effectEventId: effectId,
          projectId,
          requestId: "editor-add-relation",
          eventUid: "editor-add-relation:event",
          sessionId: "editor-session",
          surface: "manual",
          origin: "human",
          originalTransactionId: null,
          undoJournalId: null,
        };
        await NAPI_COMMANDS[command]!.run(
          native,
          bindRendererAuthorityForIpc(command, { payload }, senderId),
          { backend: native, shell: {} },
        );
      }

      const command = "agent_event_delete";
      const { grant } = approval;
      const requestId = agentAuthorityRequestId({
        toolName,
        projectId,
        executionId: grant.executionId,
        toolCallId: call.toolCallId,
      });
      const payload = {
        ...modelInput,
        projectId,
        requestId,
        sessionId: "writer-session",
        eventUid: `${requestId}:event`,
        origin: "ai-apply",
        originalTransactionId: null,
        undoJournalId: null,
        toolCallId: call.toolCallId,
        executionId: grant.executionId,
        chatMessageId: grant.chatMessageId,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        agentAuthorityCapability: grant.capability,
      };
      const bound = await consumeAndBindAgentAuthorityCapability(
        command,
        payload,
        senderId,
        native,
      );
      expect(bound?.expected).toEqual(children);
      expect(bound?.baseVersion).toBe(1);
      expect(
        await consumeAndBindAgentAuthorityCapability(
          command,
          payload,
          senderId,
          native,
        ),
      ).toBeNull();
      if (!bound) throw new Error("expected a Main-bound deletion");
      const write = (args: typeof bound) =>
        NAPI_COMMANDS[command]!.run(
          native,
          { payload: args },
          { backend: native, shell: {} },
        );
      if (interruptAt) {
        // After a commit the writer reply is deliberately discarded. No
        // tool result reaches the recorder before the old workspace closes.
        if (interruptAt === "after") await write(bound);
        if (interruptAt === "rollback") {
          await expect(write(bound)).rejects.toThrow(
            /version conflict: relations/,
          );
        }
        await checkReopenedDeletion(
          fixture,
          eventId,
          interruptAt === "after",
          memoryEnabled,
        );
        return;
      }
      const state = async () =>
        JSON.parse(
          await native.dbExecute(
            `SELECT (SELECT version FROM events WHERE id = ?1) AS version,
                (SELECT COUNT(*) FROM events WHERE id IN (?2, ?3)) AS neighborCount,
                (SELECT COUNT(*) FROM event_relations WHERE cause_event_id = ?1 OR effect_event_id = ?1) AS relationCount,
                (SELECT COUNT(*) FROM change_events WHERE entity_id = ?1 AND op_type = 'event.delete') AS deleteCount,
                (SELECT COUNT(*) FROM idempotency_requests WHERE domain = 'agent_event_delete' AND request_id = ?4) AS receiptCount`,
            [eventId, causeId, effectId, requestId],
            "all",
          ),
        ).rows[0];
      if (changeRelation) {
        await expect(write(bound)).rejects.toThrow(
          /version conflict: relations/,
        );
        expect(await state()).toEqual({
          version: 1,
          neighborCount: 2,
          relationCount: 2,
          deleteCount: 0,
          receiptCount: 0,
        });
      } else {
        const deleted = await write(bound);
        expect(deleted).toMatchObject({
          entityId: eventId,
          undoJournalId: requestId,
        });
        expect(await write(bound)).toEqual(deleted);
        await expect(
          write({ ...bound, expected: { ...children, causeEventIds: [] } }),
        ).rejects.toThrow(/AGENT_EVENT_DELETE_IDEMPOTENCY_CONFLICT/);
        expect(await state()).toEqual({
          version: null,
          neighborCount: 2,
          relationCount: 0,
          deleteCount: 1,
          receiptCount: 1,
        });
      }
    } finally {
      controller.abort();
      await request;
    }
  });

  it("途中経過の注入・質問・結果・計数を実 Native の同じ checkpoint に書き戻す", async () => {
    const { native, recorder, turn, runId } = await openFixture({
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
        limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    });
    const exposure = [
      {
        entryId: "entry",
        entryVersion: 1,
        appliedPhases: [{ phaseId: "phase", phaseVersion: 2 }],
        released: true,
      },
    ];
    const injection = { items: exposure, unrecorded: false };
    const readCheckpoint = async () => {
      const row = JSON.parse(await native.agentRunReadResumeState!({ runId }));
      return { step: row.checkpointStep, checkpoint: row.checkpoint };
    };
    await expect(
      recorder.recordCheckpointCut(turn, { kind: "injection", ...injection }),
    ).resolves.toBe("recorded");
    expect(await readCheckpoint()).toMatchObject({
      step: 2,
      checkpoint: { conversation: [], injection },
    });
    await expect(
      recorder.recordResponse({
        ...turn,
        executionId: "execution",
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
        toolUses: [
          { id: "ask", name: "ask_user", input: {} },
          { id: "read", name: "get_codex_entry", input: { id: "entry" } },
        ],
      }),
    ).resolves.toBe("recorded");
    const question = {
      toolUseId: "ask",
      spec: {
        questions: [
          {
            question: "質問",
            kind: "text" as const,
            options: [],
            allowFreeText: true,
          },
        ],
      },
    };
    await expect(
      recorder.recordCheckpointCut(turn, {
        kind: "question",
        ...question,
      }),
    ).resolves.toBe("recorded");
    expect(await readCheckpoint()).toMatchObject({
      step: 4,
      checkpoint: { phase: "question", question },
    });
    const results = [
      {
        toolUseId: "ask",
        content: "回答",
        isError: false,
        summary: "1 件",
        tokensUsed: 1,
      },
      {
        toolUseId: "read",
        content: "設定資料の本文",
        isError: false,
        summary: "設定資料",
        tokensUsed: 2,
        basis: [
          {
            sourceKind: "codex_entry" as const,
            sourceId: "entry",
            version: "1",
          },
        ],
        exposure,
      },
    ];
    for (const result of results) {
      await expect(
        recorder.recordCheckpointCut(turn, {
          kind: "tool_result",
          ...result,
        }),
      ).resolves.toBe("recorded");
    }
    const counters = {
      totalCalls: 1,
      userQuestionCalls: 1,
      totalTokens: 3,
      limitMessageInserted: false,
      limitReason: null,
      research: { callCount: 0 },
      uiOperations: { attempts: 0 },
      ir: { calls: 0, chars: 0 },
      tokensIn: 1,
      tokensOut: 2,
      cost: null,
    };
    await expect(
      recorder.recordCheckpointCut(turn, {
        kind: "counters",
        counters,
      }),
    ).resolves.toBe("recorded");
    expect(await readCheckpoint()).toMatchObject({
      step: 7,
      checkpoint: {
        injection,
        phase: "awaiting_response",
        counters,
        question: null,
        conversation: [
          { executionId: "execution", toolUseIds: ["ask", "read"], results },
        ],
      },
    });
  });

  it("応答前の注入があっても再開でき、再開後の記録に古い注入は戻らない", async () => {
    const selection = { provider: "openai", model: "fixture-model" };
    const binding = resolveAgentRunBinding({}, selection);
    if (!binding || binding.reason) throw new Error("接続先を解決できません");
    const w0 = {
      userCreatedAt: "2026-12-03T03:00:00.000Z",
      assistantCreatedAt: "2026-12-03T03:00:00.001Z",
      turn: {
        activeSceneId: null,
        effectiveSceneId: null,
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        commandInstruction: null,
      },
      limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
    };
    const { native, recorder, turn, runId, openResult, workspacePath } =
      await openFixture({ binding, w0 });
    const { lifecycle: snapshot } = JSON.parse(openResult) as {
      lifecycle: WorkspaceRestoreLifecycleSnapshot;
    };
    const profile = await createProfileEgressGate(native);
    profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
    const createSender = (id: number) => ({ id, isDestroyed: () => false });
    let sender = createSender(turn.senderId);
    const win = {
      id: 1,
      isDestroyed: () => false,
      get webContents() {
        return sender;
      },
    };
    ipc.getWindow.mockReturnValue(win);
    ipc.fromWebContents.mockReturnValue(win);
    registerIpcRouter(
      native,
      {},
      { resolveApiKeyForRequest: () => "fixture" },
      undefined,
      undefined,
      profile,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        enabled: true,
        recorder,
        lifecycle: {
          recorder,
          workspaceMatches: (expectedPath) => workspacePath === expectedPath,
          switching: {
            currentBindingToken: () => snapshot.bindingToken,
            readLifecycleSnapshot: async () => snapshot,
          },
          watchSender: (caller) => () => caller === sender,
          resolveStartBinding: async () => binding,
        },
      },
    );
    const registration = ipc.handle.mock.calls.findLast(
      ([name]) => name === IPC.invoke,
    );
    if (!registration) throw new Error("IPC が登録されていません");
    const [, handler] = registration;
    const invoke = (command: string, args: unknown) =>
      handler({ sender }, command, args);
    const scope = {
      projectId: turn.projectId,
      chatSessionId: turn.chatSessionId,
      expectedWorkspacePath: workspacePath,
    };
    const injection = {
      items: [
        {
          entryId: "entry",
          entryVersion: 1,
          appliedPhases: [],
          released: false,
        },
      ],
      unrecorded: false,
    };
    const readState = async () =>
      JSON.parse(await native.agentRunReadResumeState!({ runId }));
    const { chatSessionId, ...notification } = scope;
    await expect(
      invoke(AGENT_RUN_CHECKPOINT_COMMAND, {
        ...notification,
        operationId: turn.operationId,
        cut: { kind: "injection", ...injection },
      }),
    ).resolves.toEqual({ ok: true, value: { status: "recorded" } });
    // 返るのは中断しきれなかった回だけ。成功は直後の状態で確かめる。
    expect(await recorder.interruptSender(sender.id, "renderer_lost")).toEqual(
      [],
    );
    sender = createSender(8);
    expect(await readState()).toMatchObject({
      status: "interrupted",
      checkpointStep: 2,
      checkpoint: { conversation: [], injection },
    });

    const { interruptedStatus, resume } = AGENT_RUN_RESUME_COMMANDS;
    const result = await invoke(interruptedStatus, scope);
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: "found",
        runId,
        runStatus: "interrupted",
        phase: "resumable",
        resumable: true,
      },
    });
    if (
      !result.ok ||
      !isAgentRunResumeResponse(interruptedStatus, result.value) ||
      result.value.status !== "found"
    ) {
      throw new Error("中断した回を読めません");
    }
    const expectedVersion = result.value.version;
    const operationId = "resumed-turn";
    await expect(
      invoke(resume, {
        ...scope,
        ...selection,
        runId,
        expectedVersion,
        operationId,
        requestId: "resume-request",
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        status: "claimed",
        runId,
        version: expectedVersion + 1,
        bundle: { turn: w0.turn },
      },
    });
    await expect(
      invoke(AGENT_RUN_NOTIFY_COMMAND, {
        ...notification,
        operationId,
        event: "resume_ack",
      }),
    ).resolves.toEqual({ ok: true, value: { status: "recorded" } });

    const executionId = "resumed-response";
    await expect(
      recorder.recordResponse({
        ...turn,
        senderId: sender.id,
        operationId,
        executionId,
        chatMessageId: turn.assistantMessageId,
        model: selection.model,
        responseBlocks: [{ type: "text", content: "再開した応答" }],
        toolUses: [],
      }),
    ).resolves.toBe("recorded");
    const after = await readState();
    expect(after).toMatchObject({
      // ACK が採用した checkpoint を step + 1 で永続化し、応答の記録がさらに +1 する。
      checkpointStep: 4,
      checkpoint: { conversation: [{ executionId, text: "再開した応答" }] },
    });
    expect(after.checkpoint).not.toHaveProperty("injection");

    const readRun = async () =>
      JSON.parse(
        await native.dbExecute(
          "SELECT * FROM agent_runs WHERE run_id = ?",
          [runId],
          "all",
        ),
      );
    const beforeUpdate = await readRun();
    expect(beforeUpdate.rows).toHaveLength(1);
    await expect(
      invoke("db_execute", {
        sql: "UPDATE agent_runs SET checkpoint = NULL WHERE run_id = ?",
        params: [runId],
        method: "run",
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("PROTECTED_WRITER_SQL"),
    });
    expect(await readRun()).toEqual(beforeUpdate);
    await expect(
      invoke("db_execute", {
        sql: "DELETE FROM chat_sessions WHERE id = ?",
        params: [chatSessionId],
        method: "run",
      }),
    ).resolves.toEqual({ ok: true, value: { rows: [] } });
    expect((await readRun()).rows).toEqual([]);
  });

  it.each([
    {
      label: "残りの cut を記録",
      writeCuts: true,
      toolName: "update_foreshadow",
      receipt: false,
    },
    {
      label: "cut を書かずに再中断",
      writeCuts: false,
      toolName: "update_foreshadow",
      receipt: false,
    },
    {
      label: "Codex 作成・成功受領保存済み",
      writeCuts: true,
      toolName: "create_codex_entry",
      receipt: true,
    },
    {
      label: "Codex 作成・確定後の結果未着",
      writeCuts: true,
      toolName: "create_codex_entry",
      receipt: false,
    },
    {
      label: "Codex 更新・成功受領保存済み",
      writeCuts: true,
      toolName: "update_codex_entry",
      receipt: true,
    },
    {
      label: "Codex 更新・確定後の結果未着",
      writeCuts: true,
      toolName: "update_codex_entry",
      receipt: false,
    },
  ])(
    "台帳のある回を実 Native で adopt する（$label）",
    async ({ writeCuts, toolName, receipt }) => {
      const {
        native,
        recorder,
        turn,
        runId,
        digest,
        openResult,
        workspacePath,
      } = await openFixture({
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
      });
      const call = { executionId: "execution", toolCallId: "write" };
      const create = toolName === "create_codex_entry";
      const update = toolName === "update_codex_entry";
      const input = create
        ? { name: "N", type: "character" }
        : update
          ? { id: "entry", name: "N" }
          : {};
      const toolUses = [
        { id: call.toolCallId, name: toolName, input },
        { id: "read", name: "get_scene", input: { sceneId: "s" } },
        { id: "search", name: "search_events", input: {} },
      ];
      const record = (result: string, toolUseId: string) => ({
        kind: "tool_result" as const,
        toolUseId,
        content: result,
        summary: result,
        isError: false,
        tokensUsed: 3,
      });
      await expect(
        recorder.recordCheckpointCut(turn, {
          kind: "injection",
          items: [],
          unrecorded: false,
        }),
      ).resolves.toBe("recorded");
      await expect(
        recorder.recordResponse({
          ...turn,
          executionId: call.executionId,
          chatMessageId: turn.assistantMessageId,
          model: turn.modelId,
          toolUses,
        }),
      ).resolves.toBe("recorded");
      await expect(
        recorder.recordCheckpointCut(turn, record("古い本文", "read")),
      ).resolves.toBe("recorded");

      const resolution = recorder.resolveRun({
        ...turn,
        executionId: call.executionId,
      });
      if (resolution.kind !== "recorded") throw new Error("台帳を引けません");
      const interactionId = "approval";
      const approval = await resolution.transact((expectedVersion) =>
        recorder.openApproval({
          ...call,
          runId,
          expectedVersion,
          interactionId,
          toolName,
          argsDigest: digest,
          request: "伏線を更新する",
          targetBasis: null,
        }),
      );
      await resolution.transact((expectedVersion) =>
        recorder.decideApproval({
          runId,
          expectedVersion,
          interactionId,
          interactionVersion: approval.interactionVersion,
          decision: "approved",
        }),
      );
      await recorder.updateToolCall(runId, call, {
        mainOwnedProvenanceId: "provenance",
        capabilityState: "issued",
      });
      await recorder.updateToolCall(runId, call, {
        capabilityState: "consumed",
        executionState: "committed",
      });
      if (receipt) {
        const body = update
          ? { id: "entry" }
          : {
              id: `codex-entry:${agentAuthorityRequestId({ projectId: turn.projectId, toolName, ...call })}`,
              ...input,
            };
        await expect(
          recorder.recordCheckpointCut(turn, {
            ...record(JSON.stringify(body), call.toolCallId),
            summary: update
              ? "Updated codex entry entry"
              : "Created codex entry 'N' (character)",
            exposure: [],
          }),
        ).resolves.toBe("recorded");
      }
      expect(
        await recorder.interruptSender(turn.senderId, "renderer_lost"),
      ).toEqual([]);

      const gate = await createProfileEgressGate(native);
      gate.observeWorkspaceOpenResult?.(openResult, workspacePath);
      // 照合の読みは、製品と同じく main が発行した呼び手の身元で行う。
      const callerIdentity = gate.issueCallerIdentity(turn.senderId);
      // 台帳の書込みは記録だけなので、書いた後にある筈の項目を置く。
      if (create || update) {
        const db = await openSqliteInChildProcess(
          path.join(workspacePath, "grimodex.db"),
        );
        try {
          await db
            .prepare(
              "INSERT INTO codex_entries (id, project_id, type, name, context_mode, version) VALUES (?, ?, 'character', 'N', 'always', 1)",
            )
            .run(
              update
                ? "entry"
                : `codex-entry:${agentAuthorityRequestId({ projectId: turn.projectId, toolName, ...call })}`,
              turn.projectId,
            );
        } finally {
          await db.close();
        }
      }
      const port = recorder.openInterruptedRun();
      const read = async (start: () => Promise<string>): Promise<unknown> =>
        JSON.parse(await start());
      const reader = {
        port,
        context: { callerIdentity },
        check: () => {
          expect(port.isCurrent()).toBe(true);
          return undefined;
        },
        read,
        native: (method, payload) => read(() => port.read(method, payload)),
      } satisfies Pick<Reader, "port" | "check" | "read" | "native"> & {
        context: unknown;
      };
      const request = {
        projectId: turn.projectId,
        chatSessionId: turn.chatSessionId,
        runId,
        fixedTexts: AGENT_RUN_FIXED_TEXT_LOCALES.ja,
      };
      const readCandidate = async () => {
        const row = JSON.parse(
          await port.read("agentRunGetRunView", { runId }),
        ) as RunView & { pending: unknown };
        expect(row).toMatchObject({ status: "interrupted", pending: null });
        return readBatchResumeCandidate(
          reader as Reader,
          request,
          {
            ...row,
            waitingFor: null,
            pendingId: null,
            pendingVersion: null,
          },
          native,
        );
      };
      const readState = async () =>
        JSON.parse(await native.agentRunReadResumeState!({ runId })) as {
          status: string;
          version: number;
          checkpointStep: number;
          checkpoint: AgentRunCheckpointV1;
          checkpointDigest: string;
          ledger: unknown[];
        };
      const before = await readState();
      const ledger = parseAgentRunLedger(before.ledger);
      if (!ledger) throw new Error("台帳を読めません");
      expect(ledger).toHaveLength(toolUses.length);
      expect(ledger).toContainEqual(
        expect.objectContaining({
          toolCallId: "write",
          executionState: "committed",
          ...(update && {
            executionId: call.executionId,
            name: toolName,
            canonicalArgs: input,
            capabilityState: "consumed",
          }),
        }),
      );
      const candidate = await readCandidate();
      if (candidate.kind !== "candidate") throw new Error(candidate.reason);
      const fixedResult = {
        toolUseId: "write",
        content: request.fixedTexts.alreadyExecuted,
        summary: request.fixedTexts.alreadyExecuted,
        isError: false,
        tokensUsed: 0,
      };
      const adopted = buildAdoptedBatchCheckpoint(
        before.checkpoint,
        candidate.batch,
      )!;
      expect(adopted).toEqual(candidate.adopted);
      if (update)
        expect(candidate.adoptedCreateIds).toEqual(
          receipt ? [call.toolCallId] : [],
        );
      const savedFixed = receipt
        ? { ...fixedResult, exposure: [] }
        : fixedResult;
      expect(candidate.batch.turns[0].results).toStrictEqual([fixedResult]);
      expect(adopted.conversation[0].results).toStrictEqual([savedFixed]);
      const resumeTurn = { ...turn, senderId: 8, operationId: "resumed" };
      const claim = {
        runId,
        expectedVersion: before.version,
        requestId: "claim",
      };
      const claimAt = performance.now();
      await expect(
        port.claim(claim, { kind: "allowed" }),
      ).resolves.toMatchObject({
        runId,
        version: before.version + 1,
        status: "running",
      });
      port.adoptResume(
        { ...resumeTurn, ...claim },
        "fingerprint",
        {
          value: markAdoptedCheckpointAwaiting(adopted, before.version + 1),
          adoptedCreateIds: candidate.adoptedCreateIds,
          step: before.checkpointStep,
        },
        claimAt,
        turn,
        ledger,
      );

      if (!writeCuts) {
        expect(
          await recorder.interruptSender(resumeTurn.senderId, "renderer_lost"),
        ).toEqual([]);
        const after = await readState();
        expect(after).toMatchObject({
          status: "interrupted",
          checkpointStep: before.checkpointStep,
          checkpointDigest: before.checkpointDigest,
        });
        expect(after.checkpoint).toEqual(before.checkpoint);
        const reread = await readCandidate();
        if (reread.kind !== "candidate") throw new Error(reread.reason);
        expect(reread.batch).toEqual(candidate.batch);
        expect(reread.batch.turns[0].results).toEqual([fixedResult]);
        return;
      }

      await expect(recorder.acknowledgeResume(resumeTurn, true)).resolves.toBe(
        true,
      );
      let step = before.checkpointStep + 1;
      for (const [toolUseId, content] of [
        ["read", "新しい本文"],
        ["search", "検索結果"],
      ]) {
        await expect(
          recorder.recordCheckpointCut(resumeTurn, record(content, toolUseId)),
        ).resolves.toBe("recorded");
        expect(await readState()).toMatchObject({ checkpointStep: ++step });
      }
      const counters = { ...adopted.counters, totalCalls: 3, totalTokens: 6 };
      await expect(
        recorder.recordCheckpointCut(resumeTurn, {
          kind: "counters",
          counters,
        }),
      ).resolves.toBe("recorded");
      const after = await readState();
      expect(after).toMatchObject({
        checkpointStep: step + 1,
        checkpoint: {
          injection: {
            items: [],
            unrecorded: false,
            awaiting: before.version + 1,
          },
          phase: "awaiting_response",
          counters,
        },
      });
      expect(after.checkpoint.conversation[0].results).toEqual([
        savedFixed,
        {
          toolUseId: "read",
          content: "新しい本文",
          summary: "新しい本文",
          isError: false,
          tokensUsed: 3,
        },
        {
          toolUseId: "search",
          contentOmitted: true,
          summary: "検索結果",
          isError: false,
          tokensUsed: 3,
        },
      ]);
      const savedLedger = parseAgentRunLedger(after.ledger);
      expect(savedLedger).toEqual(ledger);
      expect(judgeBatchResumeRecords(after.checkpoint, savedLedger!)).toEqual({
        ok: false,
        reason: "injection_awaiting",
      });

      if (create || update)
        await expect(
          recorder.recordCheckpointCut(resumeTurn, {
            kind: "injection",
            items: [],
            unrecorded: false,
            generation: before.version + 1,
          }),
        ).resolves.toBe("recorded");
      // 世代の合う注入と元の露出欄の両方がある場合だけ、次の応答から再開できる。
      await expect(
        recorder.recordResponse({
          ...resumeTurn,
          executionId: "execution-after-resume",
          chatMessageId: resumeTurn.assistantMessageId,
          model: resumeTurn.modelId,
          toolUses: [
            { id: "next", name: "get_scene", input: { sceneId: "s" } },
          ],
        }),
      ).resolves.toBe("recorded");
      expect(
        (await readState()).checkpoint.conversation.map(
          ({ executionId }) => executionId,
        ),
      ).toEqual([call.executionId, "execution-after-resume"]);
      expect(
        await recorder.interruptSender(resumeTurn.senderId, "renderer_lost"),
      ).toEqual([]);
      if (receipt) {
        const next = await readCandidate();
        if (next.kind !== "candidate") throw new Error(next.reason);
        expect(next.batch.turns[0].results[0]).toStrictEqual(fixedResult);
        expect(next.adopted.conversation[0].results[0]).toStrictEqual(
          savedFixed,
        );
      } else {
        await expect(readCandidate()).resolves.toEqual({
          kind: "stop",
          reason:
            create || update ? "records_incomplete" : "injection_awaiting",
          markHidden: false,
        });
      }
    },
  );

  it("実 Native では親の応答を台帳とチェックポイントに書き、研究の枝は監査だけに残す", async () => {
    const { native, recorder, turn, runId } = await openFixture({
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
        limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    });
    const call = {
      type: "tool_use",
      id: "read",
      name: "get_scene",
      input: { sceneId: "s" },
    };
    const auditContext = {
      operationId: turn.operationId,
      projectId: turn.projectId,
      executionId: "primary",
      pathId: "chat_agent_main",
    };
    const thinking = { type: "thinking", content: "思考", signature: "署名" };
    const reply = {
      blocks: [{ type: "text", content: "応答" }, thinking, call],
      stopReason: "tool_use",
    };
    expect(
      await recordLegacyAgentResponse(
        recorder,
        turn.senderId,
        { auditContext, chatMessageId: turn.assistantMessageId },
        reply,
        "model",
      ),
    ).toBe(true);
    expect(await readLedger(native, runId)).toEqual([
      expect.objectContaining({
        executionId: "primary",
        toolCallId: "read",
        name: "get_scene",
        canonicalArgs: call.input,
        model: "model",
      }),
    ]);
    const state = JSON.parse(await native.agentRunReadResumeState!({ runId }));
    const parsedLedger = parseAgentRunLedger(state.ledger);
    expect(parsedLedger).toHaveLength(1);
    expect(parsedLedger?.[0]).toMatchObject({
      toolCallId: call.id,
      capabilityState: "not_issued",
      executionState: "pending",
    });
    expect(
      await recordLegacyAgentResponse(
        recorder,
        turn.senderId,
        {
          auditContext: {
            ...auditContext,
            pathId: "agent_research_subagent",
            executionId: "child",
          },
        },
        reply,
        "model",
      ),
    ).toBe(true);
    expect(await readLedger(native, runId)).toHaveLength(1);
    const wire = JSON.parse(
      await native.dbExecute(
        "SELECT audit_execution_ids, checkpoint, checkpoint_step FROM agent_runs WHERE run_id = ?",
        [runId],
        "all",
      ),
    );
    expect(JSON.parse(wire.rows[0].audit_execution_ids)).toEqual([
      "primary",
      "child",
    ]);
    expect(wire.rows[0].checkpoint_step).toBe(2);
    expect(JSON.parse(wire.rows[0].checkpoint)).toMatchObject({
      phase: "batch",
      conversation: [
        {
          executionId: "primary",
          text: "応答",
          thinkingBlocks: [thinking],
          toolUseIds: ["read"],
          results: [],
        },
      ],
    });
  });

  it("records a response, approves its tool, updates the ledger and finalizes", async () => {
    const { native, recorder, turn, digest, runId, status } =
      await openFixture();
    expect(await status()).toMatchObject({
      runId,
      status: "running",
      version: 0,
      ownedByCaller: true,
    });
    const call = { executionId: "execution", toolCallId: "tool-call" };
    const toolName = "update_fixture";
    expect(
      await recorder.recordResponse({
        ...turn,
        executionId: call.executionId,
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
        toolUses: [
          { id: call.toolCallId, name: toolName, input: { title: "Revised" } },
        ],
      }),
    ).toBe("recorded");
    const resolution = recorder.resolveRun({
      ...turn,
      executionId: call.executionId,
    });
    if (resolution.kind !== "recorded")
      throw new Error("expected ledger binding");
    const interactionId = "approval";
    const opened = await resolution.transact((expectedVersion) =>
      recorder.openApproval({
        ...call,
        runId,
        expectedVersion,
        interactionId,
        toolName,
        argsDigest: digest,
        request: "Update the title",
        targetBasis: null,
      }),
    );
    expect(opened).toEqual({
      runId,
      version: 1,
      status: "waiting_approval",
      interactionVersion: 0,
    });
    const pending = await recorder.getPendingApproval(runId);
    expect(pending).toEqual({
      ...call,
      interactionId,
      version: 0,
      toolName,
      argsDigest: digest,
      targetBasis: null,
    });
    const decided = await resolution.transact((expectedVersion) =>
      recorder.decideApproval({
        runId,
        expectedVersion,
        interactionId,
        interactionVersion: opened.interactionVersion,
        decision: "approved",
      }),
    );
    expect(decided).toEqual({ runId, version: 2, status: "running" });
    expect(await readInteraction(native, interactionId)).toMatchObject({
      status: "resolved",
      request: "Update the title",
      resolution: "approved",
    });
    expect(await recorder.getPendingApproval(runId)).toBeNull();
    await recorder.updateToolCall(runId, call, {
      mainOwnedProvenanceId: "provenance",
      capabilityState: "issued",
    });
    await recorder.updateToolCall(runId, call, {
      capabilityState: "consumed",
      executionState: "committed",
    });
    expect(
      await recorder.beginFinalizing(
        turn,
        "completed",
        turn.assistantMessageId,
      ),
    ).toEqual({
      runId,
      version: 3,
      status: "finalizing",
    });
    await saveTurnMessages(native, turn);
    expect(await recorder.finishFinalizing(turn)).toEqual({
      runId,
      version: 4,
      status: "completed",
    });
    expect(await status()).toMatchObject({
      status: "completed",
      terminalReason: "completed",
      version: 4,
    });
    expect(
      recorder.resolveRun({ ...turn, executionId: call.executionId }),
    ).toEqual({ kind: "unrecorded" });
  });

  // 呼び出し側の試験（grimodex-node の main-pipeline-specs）は、出力に「失敗」を表す
  // 英単語があると落ちる。試験名に戻り値の語を埋め込まない。
  it.each([
    { result: "recorded", label: "the non-resumable mark is written" },
    { result: "failed", label: "the non-resumable mark cannot be written" },
  ] as const)(
    "keeps only valid tool call IDs when $label",
    async ({ result }) => {
      const { native, recorder, turn, runId, status } = await openFixture();
      const executionId = "execution";
      const mark = vi.spyOn(native, "agentRunMarkNotResumable");
      if (result === "failed") {
        mark.mockRejectedValueOnce(
          new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
        );
      }
      try {
        expect(
          await recorder.recordResponse({
            ...turn,
            executionId,
            chatMessageId: turn.assistantMessageId,
            model: turn.modelId,
            toolUses: [
              "",
              " \t",
              " padded",
              "padded ",
              "unreadable",
              "tool-call",
            ].map((id) => ({
              id,
              name: "update_fixture",
              input: { title: "Revised" },
              inputUnreadable: id === "unreadable",
            })),
          }),
        ).toBe(result);
        expect(mark).toHaveBeenCalledOnce();
      } finally {
        mark.mockRestore();
      }
      expect(await readLedger(native, runId)).toEqual([
        expect.objectContaining({ toolCallId: "tool-call", executionId }),
      ]);
      const resolution = recorder.resolveRun({ ...turn, executionId });
      if (result === "failed") {
        expect(resolution).toEqual({ kind: "unrecorded" });
        expect(await status()).toMatchObject({
          status: "running",
          resumable: true,
        });
      } else {
        expect(resolution).toMatchObject({ kind: "recorded", runId });
        expect(await status()).toMatchObject({
          resumable: false,
          notResumableReason: "ledger_write_failed",
        });
      }
    },
  );

  it("marks the Run before recording the readable calls of a response with an unreadable one", async () => {
    const { native, recorder, turn, runId, status } = await openFixture();
    const executionId = "execution";
    const mark = vi.spyOn(native, "agentRunMarkNotResumable");
    const append = vi.spyOn(native, "agentRunAppendToolCalls");
    try {
      expect(await status()).toMatchObject({ resumable: true });
      expect(
        await recorder.recordResponse({
          ...turn,
          executionId,
          chatMessageId: turn.assistantMessageId,
          model: turn.modelId,
          toolUses: ["unreadable", "tool-call"].map((id) => ({
            id,
            name: "update_fixture",
            input: { title: "Revised" },
            inputUnreadable: id === "unreadable",
          })),
        }),
      ).toBe("recorded");
      expect(mark).toHaveBeenCalledOnce();
      expect(mark.mock.invocationCallOrder[0]).toBeLessThan(
        append.mock.invocationCallOrder[0]!,
      );
    } finally {
      mark.mockRestore();
      append.mockRestore();
    }
    expect(await readLedger(native, runId)).toEqual([
      expect.objectContaining({ toolCallId: "tool-call", executionId }),
    ]);
    expect(await status()).toMatchObject({
      resumable: false,
      notResumableReason: "ledger_write_failed",
    });
  });

  it("interrupts active and incomplete finalizing Runs before a workspace switch", async () => {
    const { native, recorder, turn, status, startAnotherRun } =
      await openFixture();
    const active = await startAnotherRun("switch");
    await recorder.beginFinalizing(turn, "completed", turn.assistantMessageId);
    expect(await recorder.interruptForSwitch("workspace_switched")).toEqual([]);
    expect(await status()).toMatchObject({
      status: "interrupted",
      interruptReason: "workspace_switched",
      version: 2,
      resumable: true,
    });
    expect(
      JSON.parse(await native.agentRunGetStatus({ runId: active.runId })),
    ).toMatchObject({
      status: "interrupted",
      interruptReason: "workspace_switched",
      version: 1,
    });
  });

  it("recovers a Stop after both messages are saved and the renderer is lost", async () => {
    const { native, recorder, turn, runId, status } = await openFixture({
      readPersistence: true,
    });
    await recorder.beginFinalizing(turn, "user_stop", turn.assistantMessageId);
    for (const [id, role, content] of [
      [turn.userMessageId, "user", "Fixture user message"],
      [turn.assistantMessageId, "assistant", ""],
    ]) {
      await native.dbExecute(
        "INSERT INTO chat_messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
        [id, turn.chatSessionId, role, content],
        "run",
      );
    }
    expect(
      await recorder.interruptSender(turn.senderId, "renderer_lost"),
    ).toEqual([runId]);
    expect(await status()).toMatchObject({ status: "finalizing", version: 1 });

    await native.dbExecute(
      "UPDATE chat_messages SET content = ? WHERE id = ? AND session_id = ?",
      [
        "Fixture assistant message",
        turn.assistantMessageId,
        turn.chatSessionId,
      ],
      "run",
    );
    expect(
      await recorder.interruptSender(turn.senderId, "renderer_lost"),
    ).toEqual([]);
    expect(await status()).toMatchObject({
      status: "cancelled",
      terminalReason: "user_stop",
      version: 2,
    });
  });

  it("profile の制限の有効化の中断（5-4a）は、profile_switched の理由で実 Native に残る", async () => {
    const { native, recorder, turn, status } = await openFixture();
    expect(await recorder.interruptAll("profile_switched")).toEqual([]);
    expect(await status()).toMatchObject({ status: "interrupted" });
    const { rows } = JSON.parse(
      await native.dbExecute(
        "SELECT status, interrupt_reason FROM agent_runs WHERE project_id = ? AND chat_session_id = ? AND turn_id = ?",
        [turn.projectId, turn.chatSessionId, turn.operationId],
        "all",
      ),
    ) as { rows: unknown[] };
    expect(rows).toEqual([
      { status: "interrupted", interrupt_reason: "profile_switched" },
    ]);
  });
});

describe("profileEgress の信頼済み束縛の読み取り口（5-4b-1）", () => {
  it("Ready の間だけ open した path と Native の束縛 token を返し、閉じると null に戻る", async () => {
    const { native, openResult, workspacePath } = await openFixture();
    const profile = await createProfileEgressGate(native);
    expect(profile.readTrustedWorkspaceBinding).toBeTypeOf("function");
    expect(profile.readTrustedWorkspaceBinding?.()).toBeNull();

    profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
    // Open の結果だけが届いた窓（Opened／Ready の通知はまだ）でも、結果の束縛の token を返す。
    const opened = JSON.parse(openResult) as {
      lifecycle: { bindingToken: string };
    };
    expect(profile.readTrustedWorkspaceBinding?.()).toEqual({
      workspaceId: workspacePath,
      bindingToken: opened.lifecycle.bindingToken,
    });
    const view = JSON.parse(await native.getWorkspaceLifecycleView!()) as {
      status: string;
      bindingToken: string;
    };
    profile.observeBackendEvent?.("workspace:lifecycle-state", view);
    expect(view.status).toBe("ready");
    // 切替の coordinator が `before` に取る値と、後で Native から直接読む値は、同じ値域でなければならない。
    expect(profile.readTrustedWorkspaceBinding?.()).toEqual({
      workspaceId: workspacePath,
      bindingToken: view.bindingToken,
    });

    await native.shutdownWorkspaceLifecycle();
    profile.observeBackendEvent?.(
      "workspace:lifecycle-state",
      JSON.parse(await native.getWorkspaceLifecycleView!()),
    );
    expect(profile.readTrustedWorkspaceBinding?.()).toBeNull();
  });
});

const productWriters = {
  stamp_scene_event: ["agent_scene_event_link", "agentSceneEventLink"],
  unstamp_scene_event: ["agent_scene_event_unlink", "agentSceneEventUnlink"],
  add_event_relation: ["agent_event_relation_add", "agentEventRelationAdd"],
  remove_event_relation: [
    "agent_event_relation_remove",
    "agentEventRelationRemove",
  ],
  delete_event: ["agent_event_delete", "agentEventDelete"],
} as const;

const approvalRoundTrips = [
  { toolName: "stamp_scene_event", scenario: "承認" },
  { toolName: "unstamp_scene_event", scenario: "承認" },
  { toolName: "add_event_relation", scenario: "承認" },
  { toolName: "remove_event_relation", scenario: "承認" },
  { toolName: "delete_event", scenario: "承認" },
  { toolName: "add_event_relation", scenario: "通常の grant" },
  { toolName: "add_event_relation", scenario: "承認後の方針変更" },
  {
    toolName: "add_event_relation",
    scenario: "方針の読み取り中に workspace 切替",
  },
] as const;

it.each(
  (["IPC", "Mastra"] as const).flatMap((entry) =>
    approvalRoundTrips.map((testCase) => ({ entry, ...testCase })),
  ),
)(
  "$entry の製品入口で $toolName を実行する（$scenario）",
  async ({ entry, toolName, scenario }) => {
    const fixture = await openFixture({
      route: entry === "Mastra" ? "mastra" : "legacy",
      // 確定した default-project も使えるが、ここでは試験ごとに作品を分ける。
      projectId: randomUUID(),
      toolInputDigest: agentToolInputDigest,
    });
    const { native, recorder, turn, runId, workspacePath, openResult } =
      fixture;
    const { senderId, projectId } = turn;
    const [command, writer] = productWriters[toolName];
    const toolCallId = randomUUID();
    const eventId = "approval-event";
    const effectEventId = "approval-effect";
    const seedWrite = (id: string) =>
      bindCanonicalAuthorityContext(
        {
          projectId,
          requestId: `agent-tool:seed-${id}`,
          sessionId: "seed-session",
          executionId: `seed-execution-${id}`,
          mainOwnedProvenanceId: `seed-provenance-${id}`,
        },
        "interactive-agent-command",
      );
    for (const id of [eventId, effectEventId]) {
      await native.agentEventCreate({
        ...seedWrite(id),
        eventId: id,
        title: id,
        startTime: 0,
      });
    }
    readEvents.set(eventId, 1);
    onTestFinished(() => readEvents.clear());
    const isSceneLink =
      toolName === "stamp_scene_event" || toolName === "unstamp_scene_event";
    const sceneId = "approval-scene";
    if (isSceneLink) {
      await native.treeNodeCreate(
        bindCanonicalAuthorityContext(
          {
            projectId,
            requestId: "a2-scene-create",
            sessionId: "a2-fixture",
            id: sceneId,
            nodeType: "scene",
            title: "承認試験用のシーン",
            sortOrder: "a0",
          },
          "human-direct",
        ),
      );
    }
    const sceneInput = { sceneId, eventId };
    const relationInput = { causeEventId: eventId, effectEventId };
    let linkIncarnation: string | null = null;
    if (toolName === "unstamp_scene_event") {
      await native.agentSceneEventLink({
        ...seedWrite("link"),
        ...sceneInput,
      });
      const { rows: links } = JSON.parse(
        await native.dbExecute(
          "SELECT incarnation_token FROM scene_events WHERE scene_id = ? AND event_id = ?",
          [sceneId, eventId],
          "all",
        ),
      ) as { rows: { incarnation_token: string }[] };
      linkIncarnation = links[0]!.incarnation_token;
    }
    if (toolName === "remove_event_relation") {
      await native.agentEventRelationAdd({
        ...seedWrite("relation"),
        ...relationInput,
      });
    }
    const modelInput = isSceneLink
      ? sceneInput
      : toolName === "delete_event"
        ? { eventId }
        : relationInput;
    const expected = isSceneLink
      ? { linkIncarnation, eventVersion: 1 }
      : toolName === "delete_event"
        ? {
            participants: [],
            sceneLinks: [],
            causeEventIds: [],
            effectEventIds: [],
          }
        : {
            related: toolName === "remove_event_relation",
            causeVersion: 1,
            effectVersion: 1,
          };

    const profile = await createProfileEgressGate(native);
    profile.observeWorkspaceOpenResult?.(openResult, workspacePath);
    const sender = Object.assign(new EventEmitter(), {
      id: senderId,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const win = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      webContents: sender,
    });
    ipc.getWindow.mockReturnValue(win);
    ipc.fromWebContents.mockReturnValue(win);
    const identity = profile.issueCallerIdentity(senderId);
    const mainApproval =
      entry === "Mastra" &&
      (toolName === "remove_event_relation" || toolName === "delete_event")
        ? mastraApprovalFixture()
        : undefined;
    const fromApproval = scenario !== "通常の grant";
    const denied = scenario !== "承認" && fromApproval;
    const response: AgentWireResponse = {
      blocks: [
        {
          type: "tool_use",
          id: toolCallId,
          name: toolName,
          input: modelInput,
        },
      ],
      stopReason: "tool_use",
    };
    let dispatched = false;
    // 方針の読みは呼出しの順で分ける。Mastra の承認では、窓の先頭で開く前の確認（先）と消費時の再読（後）。
    const consumePolicyReads = vi.fn();
    const openPolicyReads = vi.fn();
    let postDispatchReads = 0;
    const dbExecute: NapiBackendLike["dbExecute"] = async (...args) => {
      const result = await native.dbExecute(...args);
      if (
        dispatched &&
        args[0] === "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1"
      ) {
        const isWindowStart =
          mainApproval !== undefined && postDispatchReads === 0;
        if (mainApproval !== undefined) postDispatchReads += 1;
        (isWindowStart ? openPolicyReads : consumePolicyReads)(args[1]);
        if (scenario === "方針の読み取り中に workspace 切替") {
          profile.observeBackendEvent?.("workspace:opened", {
            path: path.join(workspacePath, "switched"),
          });
          expect(profile.isIssuedCallerIdentity(identity)).toBe(false);
        }
      }
      return result;
    };
    const mutation = vi.fn((payload: CommandArgs) => native[writer](payload));
    const writerBackend = new Proxy(native, {
      get(target, key) {
        if (key === writer) return mutation;
        if (key === "dbExecute") return dbExecute;
        if (key === "sendAgentMessage")
          return async () => JSON.stringify(response);
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    let issuedExecutionId: string | undefined;
    const checkApproval = async (
      approval: AgentApprovalBeginResult,
      executionId: string,
    ) => {
      if (approval.kind !== "approved")
        throw new Error(`承認が成立しませんでした (${approval.kind})`);
      expect(await readLedger(native, runId)).toEqual([
        expect.objectContaining({
          executionId,
          toolCallId,
          capabilityState: "issued",
          mainOwnedProvenanceId: approval.grant.mainOwnedProvenanceId,
        }),
      ]);
      return approval.grant;
    };
    const grantFor = async (executionId: string) => {
      issuedExecutionId = executionId;
      const call = {
        senderId,
        projectId,
        executionId,
        toolName,
        toolCallId,
        modelInput,
        chatMessageId: turn.assistantMessageId,
        model: turn.modelId,
      };
      if (!fromApproval) {
        const issued = (await issueAgentAuthorityCapabilitiesForSender(
          senderId,
          {
            ...call,
            auditContext: {
              projectId,
              executionId,
              pathId: "chat_agent_main",
            },
          },
          response,
          native,
          identity,
        )) as AgentWireResponse;
        const grant = issued.agentAuthorityCapabilities?.[toolCallId];
        if (!grant) throw new Error("通常の grant を発行できませんでした");
        return grant;
      }
      await recordToolCall(fixture, call, modelInput);
      const run = recorder.resolveRun(call);
      if (run.kind !== "recorded")
        throw new Error("記録済み Run が見つかりません");
      const pending = deferred<AgentApprovalPendingInfo>();
      const exchange = createMainAgentApprovalExchange(
        { backend: native, profile, identity, sender, projectId },
        {
          port: recorder,
          acquireWait: () => () => undefined,
          onPending: pending.resolve,
          setTimer: () => () => {},
          newId: randomUUID,
        },
      );
      const openApproval = await exchange.observeResponse(call);
      if (!openApproval) throw new Error("承認対象を読み取れませんでした");
      const controller = new AbortController();
      const outcome = openApproval(run, controller.signal);
      onTestFinished(async () => {
        controller.abort();
        await outcome;
      });
      const opened = await Promise.race([pending.promise, outcome]);
      if (!("toolName" in opened))
        throw new Error(`承認を開けませんでした (${opened.kind})`);
      expect(
        exchange.resolve({
          senderId,
          projectId,
          interactionId: opened.interactionId,
          decision: "approved",
        }),
      ).toBe("accepted");
      const grant = await checkApproval(await outcome, executionId);
      if (scenario === "承認後の方針変更") {
        const { rows: projects } = JSON.parse(
          await native.dbExecute(
            "SELECT updated_at FROM projects WHERE id = ?",
            [projectId],
            "all",
          ),
        ) as { rows: { updated_at: string }[] };
        await native.projectPatch!(
          bindCanonicalAuthorityContext(
            {
              projectId,
              requestId: "policy-change",
              sessionId: "author",
              writerSessionId: "author",
              baseUpdatedAt: projects[0]!.updated_at,
              updatedAt: new Date().toISOString(),
              patch: {
                aiPolicy: JSON.stringify({
                  preset: "custom",
                  toggles: {
                    chat: true,
                    bodyWrite: true,
                    analysis: true,
                    structureWrite: true,
                    knowledgeWrite: false,
                  },
                }),
              },
            },
            "human-direct",
          ),
        );
      }
      return grant;
    };

    const forged = { ...modelInput, expected: { forged: true } };
    const requestIdFor = (executionId: string) =>
      agentAuthorityRequestId({ toolName, projectId, executionId, toolCallId });
    const owner =
      entry === "Mastra"
        ? createMastraTurnOwner({
            open: true,
            backend: writerBackend,
            profile,
            tokenizer: createPerCodePointTokenizer(),
            secrets: { resolveApiKeyForRequest: () => "fixture" },
            appVersion: "0.0.0-test",
            sendWriteCompleted: () => true,
            sendQuestion: (_, question) => {
              if (question.toolName !== HOLD_EVENT_STICKIES) return false;
              queueMicrotask(
                () =>
                  void invoke(
                    { sender },
                    MASTRA_AGENT_TURN_ANSWER_COMMAND,
                    screenAnswer(question),
                  ),
              );
              return true;
            },
            approval: mainApproval && { ...mainApproval.approval, recorder },
            issueWriteCapabilities: async (_senderId, args, modelResponse) =>
              mainApproval
                ? modelResponse
                : {
                    ...modelResponse,
                    agentAuthorityCapabilities: {
                      [toolCallId]: await grantFor(
                        args.auditContext!.executionId,
                      ),
                    },
                  },
            agentAuthorityRequestId,
            bindWriteCapability: (...args) => {
              // 交換中の方針確認とは別に、消費時の再読だけを数える。
              dispatched = true;
              return consumeAndBindAgentAuthorityCapability(...args);
            },
            loadRuntime: async () => ({
              createMastraAgentRuntime: () => ({
                async runTurn(input) {
                  const request = {
                    messages: [
                      { role: "system", content: input.instructions },
                      ...input.messages,
                    ],
                    tools: input.toolDefinitions ?? [],
                    ...input.route,
                    systemCacheSegments: input.systemCacheSegments,
                    systemVolatileTail: input.systemVolatileTail,
                  } as AgentAuditRequest;
                  const prepared = input.prepareSend!(request, {
                    sendIndex: 0,
                    previous: null,
                  });
                  await input.assertSendAllowed?.({
                    sendIndex: 0,
                    previous: null,
                  });
                  const handle = await input.audit.begin(prepared);
                  await input.audit.dispatched(handle);
                  if (mainApproval) {
                    // owner が応答を観測する前に実 Run の台帳に呼び出しを載せる。
                    const executionId = handle.auditContext.executionId;
                    await recordToolCall(
                      fixture,
                      { executionId, toolCallId, toolName },
                      modelInput,
                    );
                  }
                  const reply = await input.send(
                    {
                      ...prepared,
                      chatMessageId: handle.chatMessageId!,
                      auditContext: handle.auditContext,
                    },
                    { signal: input.signal },
                  );
                  await input.audit.complete(handle, {
                    response: reply,
                    usage: {
                      inputTokens: null,
                      outputTokens: null,
                      cacheReadTokens: null,
                      cacheWriteTokens: null,
                      cost: null,
                      stopReason: reply.stopReason,
                    },
                  });
                  const binding = input.bindings?.find(
                    (candidate) => candidate.name === toolName,
                  );
                  if (!binding)
                    throw new Error("Mastra の書き込みツールが見つかりません");
                  if (!mainApproval) dispatched = true;
                  const context = { toolCallId, signal: input.signal };
                  const result = await binding.execute(forged, context);
                  let grant = reply.agentAuthorityCapabilities?.[toolCallId];
                  if (mainApproval) {
                    expect(grant).toBeUndefined();
                    expect(mainApproval.begin).toHaveBeenCalledTimes(1);
                    grant = await checkApproval(
                      await mainApproval.begin.mock.results[0]!.value,
                      handle.auditContext.executionId,
                    );
                    issuedExecutionId = grant.executionId;
                  }
                  if (!grant) throw new Error("Missing Mastra write grant");
                  expect(JSON.parse(result.text)).toMatchObject({
                    undoJournalId: requestIdFor(grant.executionId),
                  });
                  await expect(
                    binding.execute(forged, context),
                  ).rejects.toThrow(
                    // 削除した出来事は読んだ記録からも外すので、読みの案内で断る。
                    toolName === "delete_event"
                      ? /get_event_detail/
                      : mainApproval
                        ? AGENT_APPROVAL_FIXED_TEXT_LOCALES.ja.notOpened
                        : /WRITE_CAPABILITY_MISSING/,
                  );
                },
              }),
            }),
          })
        : undefined;
    registerIpcRouter(
      writerBackend,
      {},
      undefined,
      undefined,
      undefined,
      profile,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      owner,
    );
    const registration = ipc.handle.mock.calls.findLast(
      ([name]) => name === IPC.invoke,
    );
    if (!registration) throw new Error("IPC のハンドラーが登録されていません");
    const [, invoke] = registration;
    if (entry === "Mastra") {
      const productJourney = "../scripts/mastra-agent-turn-product-journey.mjs";
      const { startRequest } = (await import(productJourney)) as {
        startRequest: (
          changes: Partial<MastraAgentTurnStartRequest>,
        ) => MastraAgentTurnStartRequest;
      };
      const result = await invoke(
        { sender },
        MASTRA_AGENT_TURN_START_COMMAND,
        startRequest({
          projectId,
          chatSessionId: turn.chatSessionId,
          chatMessageId: turn.assistantMessageId,
          tools: [toolName],
        }),
      );
      expect.soft(result).toMatchObject(
        denied
          ? {
              ok: false,
              error: expect.stringMatching(
                scenario === "承認後の方針変更"
                  ? /WRITE_CAPABILITY_INVALID/
                  : /TURN_ABORTED: workspace-switch/,
              ),
            }
          : { ok: true, value: { status: "completed" } },
      );
    } else {
      const grant = await grantFor("ipc-execution");
      const requestId = requestIdFor(grant.executionId);
      const args = {
        payload: {
          ...forged,
          projectId,
          requestId,
          sessionId: "writer-session",
          eventUid: `${requestId}:event`,
          origin: "ai-apply",
          originalTransactionId: null,
          undoJournalId: null,
          toolCallId,
          executionId: grant.executionId,
          chatMessageId: grant.chatMessageId,
          mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
          agentAuthorityCapability: grant.capability,
        },
      };
      dispatched = true;
      expect
        .soft(await invoke({ sender }, command, args))
        .toMatchObject(
          denied
            ? { ok: false, error: "AGENT_TOOL_POLICY_DENIED" }
            : { ok: true, value: { undoJournalId: requestId } },
        );
      if (!denied)
        expect(await invoke({ sender }, command, args)).toMatchObject({
          ok: false,
        });
    }

    if (!issuedExecutionId)
      throw new Error("Missing executionId for the write grant");
    const requestId = requestIdFor(issuedExecutionId);
    if (toolName === "add_event_relation") {
      const { rows } = JSON.parse(
        await native.dbExecute(
          `SELECT (SELECT COUNT(*) FROM event_relations
                    WHERE project_id = ?1 AND cause_event_id = ?2 AND effect_event_id = ?3) AS relationCount,
                  (SELECT COUNT(*) FROM undo_journal
                    WHERE project_id = ?1 AND id = ?4) AS journalCount`,
          [projectId, eventId, effectEventId, requestId],
          "all",
        ),
      ) as { rows: { relationCount: number; journalCount: number }[] };
      expect(rows).toEqual([
        { relationCount: denied ? 0 : 1, journalCount: denied ? 0 : 1 },
      ]);
    }
    // Mastra の回で削除をもう一度呼ぶと、窓を開く前に読みの案内で断るので、方針は読まない。
    const secondRead =
      fromApproval && !(mainApproval && toolName === "delete_event");
    expect(consumePolicyReads).toHaveBeenCalledTimes(secondRead ? 1 : 0);
    if (secondRead)
      expect(consumePolicyReads).toHaveBeenCalledWith([projectId]);
    // Mastra の承認（表示する窓がある）だけ、承認を開く前に一回の確認の読みがある。
    const windowOpenRead = mainApproval !== undefined && scenario === "承認";
    expect(openPolicyReads).toHaveBeenCalledTimes(windowOpenRead ? 1 : 0);
    if (windowOpenRead)
      expect(openPolicyReads).toHaveBeenCalledWith([projectId]);
    expect(mutation).toHaveBeenCalledTimes(denied ? 0 : 1);
    if (denied) return;
    const [payload] = mutation.mock.calls[0]!;
    expect(payload.requestId).toBe(requestId);
    if (!fromApproval) {
      expect(payload).not.toHaveProperty("expected");
      return;
    }
    expect(payload.expected).toStrictEqual(expected);
    const [issued] = await readLedger(native, runId);
    expect(payload.provenance).toMatchObject({
      requestId,
      executionId: issued!.executionId,
      mainOwnedProvenanceId: issued!.mainOwnedProvenanceId,
    });
    if (toolName === "delete_event") expect(payload.baseVersion).toBe(1);
    // ワンショットの grant は再利用できないため、契約から下の再送には最初に通った値を使う。
    const spec = NAPI_COMMANDS[command]!;
    await expect(
      spec.run(native, { payload }, { backend: native, shell: {} }),
    ).resolves.toEqual(JSON.parse(await mutation.mock.results[0]!.value));
    const { expected: _expected, ...withoutExpected } = payload;
    await expect(
      spec.run(
        native,
        { payload: withoutExpected },
        { backend: native, shell: {} },
      ),
    ).rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
  },
);

describe("AgentRun approval port contract against Native", () => {
  it("returns the next Run version on approval", async () => {
    const { recorder, approval, pending } = await approvalFixture();
    await recorder.openApproval(approval);
    const decided = await recorder.decideApproval({
      ...pending,
      decision: "approved",
    });
    expect(decided.version).toBe(pending.expectedVersion + 1);
  });

  it("stores a null resolution when an approval is superseded", async () => {
    const { native, recorder, runId, approval, pending } =
      await approvalFixture();
    await recorder.openApproval(approval);
    expect(
      await recorder.invalidateApproval({
        ...pending,
        outcome: "superseded",
      }),
    ).toEqual({ runId, version: 2, status: "running" });
    expect(await readInteraction(native, approval.interactionId)).toMatchObject(
      {
        status: "superseded",
        request: approval.request,
        resolution: null,
      },
    );
  });

  it("rejects an approval whose tool call has no ledger row", async () => {
    const { recorder, approval } = await approvalFixture(false);
    await expectCode(
      recorder.openApproval(approval),
      "AGENT_RUN_UNKNOWN_TOOL_CALL_ID",
    );
  });

  it("requires the expected run and interaction versions and statuses", async () => {
    const { recorder, approval, pending } = await approvalFixture();
    await expectCode(
      recorder.openApproval({ ...approval, expectedVersion: 1 }),
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    await recorder.openApproval(approval);
    const decision = { ...pending, decision: "rejected" } as const;
    await expectCode(
      recorder.decideApproval({ ...decision, expectedVersion: 0 }),
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    await expectCode(
      recorder.decideApproval({ ...decision, interactionVersion: 1 }),
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
  });

  it("rejects a second pending interaction, malformed basis, and oversized UTF-8 request", async () => {
    const { recorder, approval } = await approvalFixture();
    for (const targetBasis of [
      [],
      Array.from({ length: 65 }, () => ({
        sourceKind: "entry",
        sourceId: "1",
        version: "v1",
      })),
      Array.from({ length: 64 }, () => ({
        sourceKind: "k".repeat(64),
        sourceId: "i".repeat(256),
        version: "v".repeat(256),
      })),
      [{ sourceKind: "é".repeat(33), sourceId: "1", version: "v1" }],
    ]) {
      await expectCode(
        recorder.openApproval({ ...approval, targetBasis }),
        "AGENT_RUN_TARGET_BASIS_INVALID",
      );
    }
    // These shapes fail Native deserialization before it attaches an AGENT_RUN code.
    for (const targetBasis of [
      [
        {
          sourceKind: "entry",
          sourceId: "1",
          version: "v1",
          contentHash: "hash",
        },
      ],
      [{ sourceKind: "entry", sourceId: "1" }],
    ]) {
      await expect(
        recorder.openApproval({
          ...approval,
          targetBasis: targetBasis as unknown as OpenApproval["targetBasis"],
        }),
      ).rejects.toBeDefined();
    }
    await expectCode(
      recorder.openApproval({ ...approval, request: "é".repeat(32_769) }),
      "AGENT_RUN_REQUEST_TOO_LARGE",
    );
    await recorder.openApproval(approval);
    await expectCode(
      recorder.openApproval({
        ...approval,
        expectedVersion: 1,
        interactionId: "second-approval",
      }),
      "AGENT_RUN_PENDING_INTERACTION_EXISTS",
    );
  });

  it("keeps an approval pending on timeout", async () => {
    const { native, recorder, runId, approval, pending } =
      await approvalFixture();
    await recorder.openApproval(approval);
    expect(
      await recorder.interruptForApprovalTimeout({
        runId,
        expectedVersion: pending.expectedVersion,
      }),
    ).toEqual({ runId, version: 2, status: "interrupted" });
    expect(await readInteraction(native, approval.interactionId)).toMatchObject(
      {
        status: "pending",
        request: approval.request,
      },
    );
    expect(await recorder.getPendingApproval(runId)).toMatchObject({
      interactionId: approval.interactionId,
      version: 0,
    });
  });

  // 停止（cancelled になる）は次の試験。中断は行が残るので、口の理由は interrupted。
  it.each(["closeSender", "closeAll"] as const)(
    "中断で待ちを解いても（%s）、承認の行は pending のまま残る",
    async (release) => {
      const approvalRuns = {
        close: vi.fn(),
        closeSender: vi.fn(),
        closeAll: vi.fn(),
      };
      const { native, recorder, turn, approval } = await approvalFixture(true, {
        approvalRuns,
      });
      await recorder.openApproval(approval);
      const unsettled =
        release === "closeSender"
          ? await recorder.interruptSender(turn.senderId, "renderer_lost")
          : await recorder.interruptForSwitch("workspace_switched");
      expect(unsettled).toEqual([]);
      expect(approvalRuns[release]).toHaveBeenCalled();
      expect(
        await readInteraction(native, approval.interactionId),
      ).toMatchObject({ status: "pending", request: approval.request });
    },
  );

  it("cancels and scrubs a pending approval and ledger when the run stops", async () => {
    const { native, recorder, runId, turn, approval } = await approvalFixture();
    await recorder.openApproval(approval);
    await recorder.beginFinalizing(turn, "user_stop", turn.assistantMessageId);
    await saveTurnMessages(native, turn);
    expect(await recorder.finishFinalizing(turn)).toEqual({
      runId,
      version: 3,
      status: "cancelled",
    });
    expect(await readInteraction(native, approval.interactionId)).toMatchObject(
      {
        status: "cancelled",
        request: "",
      },
    );
    expect(await recorder.getPendingApproval(runId)).toBeNull();
    expect(await readLedger(native, runId)).toEqual([]);
  });

  it("matches ledger rejection rules without incrementing run version", async () => {
    const { recorder, runId, entry, status } = await approvalFixture();
    await expectCode(
      recorder.appendToolCalls(runId, [entry]),
      "AGENT_RUN_DUPLICATE_TOOL_CALL_ID",
    );
    const key = {
      executionId: entry.executionId,
      toolCallId: entry.toolCallId,
    };
    await expectCode(
      recorder.updateToolCall(
        runId,
        { ...key, toolCallId: "missing" },
        {
          capabilityState: "issued",
        },
      ),
      "AGENT_RUN_UNKNOWN_TOOL_CALL_ID",
    );
    await recorder.updateToolCall(runId, key, {
      capabilityState: "issued",
      executionState: "committed",
    });
    await expectCode(
      recorder.updateToolCall(runId, key, {
        capabilityState: "awaiting_approval",
      }),
      "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID",
    );
    await expectCode(
      recorder.updateToolCall(runId, key, { executionState: "failed" }),
      "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID",
    );
    expect(await status()).toMatchObject({
      runId,
      version: 0,
      status: "running",
    });
  });

  it("validates batched ledger keys and blocks appending the pending tool call ID", async () => {
    const { recorder, runId, entry, approval, startAnotherRun } =
      await approvalFixture(false);
    const otherExecution = { ...entry, executionId: "other-execution" };
    await expectCode(
      recorder.appendToolCalls(runId, []),
      "AGENT_RUN_EMPTY_TOOL_CALL_BATCH",
    );
    await expectCode(
      recorder.appendToolCalls(runId, [{ ...entry, toolCallId: "" }]),
      "AGENT_RUN_TOOL_CALL_ID_INVALID",
    );
    await expectCode(
      recorder.appendToolCalls(runId, [entry, otherExecution]),
      "AGENT_RUN_TOOL_CALL_BATCH_EXECUTION_MISMATCH",
    );
    await recorder.appendToolCalls(runId, [entry]);
    await expectCode(
      recorder.appendToolCalls(runId, [entry]),
      "AGENT_RUN_DUPLICATE_TOOL_CALL_ID",
    );
    await recorder.openApproval(approval);
    await expectCode(
      recorder.appendToolCalls(runId, [otherExecution]),
      "AGENT_RUN_PENDING_INTERACTION_EXISTS",
    );
    const second = await startAnotherRun("execution-scoped-keys");
    await recorder.appendToolCalls(second.runId, [
      { ...entry, executionId: "scoped-execution-1" },
    ]);
    await recorder.appendToolCalls(second.runId, [
      { ...entry, executionId: "scoped-execution-2" },
    ]);
  });

  it("rejects ledger appends after interruption but permits updates", async () => {
    const { native, recorder, runId, entry, approval } =
      await approvalFixture();
    await recorder.openApproval(approval);
    await recorder.interruptForApprovalTimeout({ runId, expectedVersion: 1 });
    await expectCode(
      recorder.appendToolCalls(runId, [{ ...entry, toolCallId: "later-call" }]),
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    await recorder.updateToolCall(
      runId,
      { executionId: entry.executionId, toolCallId: entry.toolCallId },
      { executionState: "failed" },
    );
    expect(await readLedger(native, runId)).toEqual([
      expect.objectContaining({
        executionId: entry.executionId,
        toolCallId: entry.toolCallId,
        executionState: "failed",
      }),
    ]);
  });

  it("opens only the latest matching tool call row and exposes its execution ID", async () => {
    const fixture = await approvalFixture();
    const { recorder, runId, approval, pending } = fixture;
    await recorder.openApproval(approval);
    expect(await recorder.getPendingApproval(runId)).toMatchObject({
      executionId: approval.executionId,
      toolCallId: approval.toolCallId,
    });
    await recorder.decideApproval({ ...pending, decision: "rejected" });
    await recordToolCall(fixture, { ...approval, executionId: "execution-2" });
    await expectCode(
      recorder.openApproval({
        ...approval,
        expectedVersion: 2,
        interactionId: "latest-again",
      }),
      "AGENT_RUN_TOOL_CALL_EXECUTION_MISMATCH",
    );
  });

  it("rejects approval when the latest tool name or input digest differs", async () => {
    const { recorder, approval, pending } = await approvalFixture();
    await recorder.openApproval(approval);
    await recorder.decideApproval({ ...pending, decision: "rejected" });
    const next = { ...approval, expectedVersion: 2 };
    await expectCode(
      recorder.openApproval({
        ...next,
        interactionId: "wrong-digest",
        argsDigest: "different",
      }),
      "AGENT_RUN_TOOL_CALL_MISMATCH",
    );
    await expectCode(
      recorder.openApproval({
        ...next,
        interactionId: "wrong-name",
        toolName: "different",
      }),
      "AGENT_RUN_TOOL_CALL_MISMATCH",
    );
  });

  it("allows ledger updates only with a valid composite key", async () => {
    const { recorder, runId, entry } = await approvalFixture();
    await expectCode(
      recorder.updateToolCall(
        runId,
        { executionId: "wrong", toolCallId: entry.toolCallId },
        {
          capabilityState: "issued",
        },
      ),
      "AGENT_RUN_UNKNOWN_TOOL_CALL_ID",
    );
    await expectCode(
      recorder.updateToolCall(
        runId,
        { executionId: "", toolCallId: entry.toolCallId },
        {
          capabilityState: "issued",
        },
      ),
      "AGENT_RUN_EXECUTION_ID_INVALID",
    );
  });

  it("enforces the Native audit execution ID limit", async () => {
    const { recorder, runId, entry } = await approvalFixture(false);
    for (let index = 0; index < 512; index += 1) {
      await recorder.appendToolCalls(runId, [
        {
          ...entry,
          executionId: `execution-${index}`,
          toolCallId: `call-${index}`,
        },
      ]);
    }
    await expectCode(
      recorder.appendToolCalls(runId, [entry]),
      "AGENT_RUN_AUDIT_EXECUTION_IDS_LIMIT",
    );
  });

  it("never reuses an interaction ID after its first use", async () => {
    const { recorder, approval, pending, startAnotherRun } =
      await approvalFixture();
    await recorder.openApproval(approval);
    await recorder.decideApproval({ ...pending, decision: "rejected" });
    const second = await startAnotherRun("second");
    const reused = {
      ...approval,
      runId: second.runId,
      executionId: "execution-2",
    };
    await recordToolCall({ recorder, turn: second.turn }, reused);
    // The global interaction_id primary key rejects this without an AGENT_RUN code.
    await expect(recorder.openApproval(reused)).rejects.toBeDefined();
  });

  it("reports missing and terminal runs using Native error codes", async () => {
    const { recorder, turn, runId, approval, entry } =
      await approvalFixture(false);
    await expectCode(
      recorder.openApproval({ ...approval, runId: "missing" }),
      "AGENT_RUN_NOT_FOUND",
    );
    expect(await recorder.finishWithoutMessages(turn, "user_stop")).toEqual({
      runId,
      version: 1,
      status: "cancelled",
    });
    await expectCode(
      recorder.openApproval({ ...approval, expectedVersion: 1 }),
      "AGENT_RUN_TERMINAL",
    );
    await expectCode(
      recorder.appendToolCalls(runId, [entry]),
      "AGENT_RUN_TERMINAL",
    );
  });
});
