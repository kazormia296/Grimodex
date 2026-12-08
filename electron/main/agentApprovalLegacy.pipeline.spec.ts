import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_CHANGED_EVENT,
  AGENT_APPROVAL_GET_COMMAND,
  parseAgentApprovalBeginResult,
  parseAgentApprovalChangedEvent,
} from "../shared/agentApprovalChannel.js";
import type { AgentApprovalGrant } from "../shared/agentApprovalWire.js";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
} from "../shared/agentRunLifecycleWire.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { createLegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";
import {
  createAgentApprovalRuns,
  type AgentApprovalRunsChange,
} from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { sendMainEventToWindow } from "./events.js";
import {
  AGENT_TOOL_COMMANDS,
  agentAuthorityRequestId,
  registerIpcRouter,
} from "./ipc.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { createMainWindow } from "./windows.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

const electron = vi.hoisted(() => ({
  userData: "",
  handle:
    vi.fn<
      (
        channel: string,
        handler: (
          event: { sender: unknown },
          command: string,
          args: unknown,
        ) => Promise<Envelope>,
      ) => void
    >(),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const windows = new Set<BrowserWindow>();
  class BrowserWindow extends EventEmitter {
    static fromWebContents(sender: unknown) {
      return (
        this.getAllWindows().find((win) => win.webContents === sender) ?? null
      );
    }
    static getAllWindows() {
      return [...windows];
    }

    readonly webContents = Object.assign(new EventEmitter(), {
      id: 7,
      isDestroyed: () => this.isDestroyed(),
      send: vi.fn<(channel: string, event: string, payload: unknown) => void>(),
    });

    constructor() {
      super();
      windows.add(this);
    }
    isDestroyed() {
      return !windows.has(this);
    }
    async loadURL() {}
    destroy() {
      windows.delete(this);
      this.webContents.emit("destroyed");
      this.emit("closed");
      this.webContents.removeAllListeners();
      this.removeAllListeners();
    }
  }
  return {
    app: { isPackaged: true, getPath: () => electron.userData, on: vi.fn() },
    BrowserWindow,
    dialog: {},
    ipcMain: { handle: electron.handle, on: vi.fn() },
    Menu: { setApplicationMenu: vi.fn() },
    screen: { getAllDisplays: () => [] },
  };
});

type NativeBackend = NapiBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      "openWorkspace" | "seedSampleWorkspace" | "shutdownWorkspaceLifecycle"
    >
  >;

// The CI import scan runs before the addon exists.
const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackend;
};

const aiPolicy = JSON.stringify({
  preset: "full",
  toggles: {
    chat: true,
    bodyWrite: true,
    analysis: true,
    structureWrite: true,
    knowledgeWrite: true,
  },
});
const settings = { provider: "openrouter", model: "anthropic/claude-sonnet-5" };
const chatSessionId = "approval-chat";
const proposedTitle = "北門の鍵";
const originalTitle = "北門の手掛かり";
const updatedTitle = "作者が直した伏線";
type Tool =
  | { name: "create_foreshadow"; input: { title: string } }
  | {
      name: "update_foreshadow";
      input: { id: string; baseVersion: number; notes: string };
    };
const createTool: Tool = {
  name: "create_foreshadow",
  input: { title: proposedTitle },
};
const updateTool = (id: string): Tool => ({
  name: "update_foreshadow",
  input: { id, baseVersion: 0, notes: proposedTitle },
});
const waitMs = 5_000;
const recorded = { ok: true, value: { status: "recorded" } };

function valueOf(result: Envelope) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

async function openFixture() {
  const root = mkdtempSync(
    path.join(await realpath(os.tmpdir()), "grimodex-legacy-approval-"),
  );
  const resources: {
    backend?: NativeBackend;
    window?: ReturnType<typeof createMainWindow>;
    recording?: ReturnType<typeof createProductAgentRunRecording>;
    pendingBegin?: Promise<Envelope>;
  } = {};
  onTestFinished(async () => {
    try {
      resources.window?.destroy();
      await resources.recording?.shutdown();
      if (resources.pendingBegin) {
        expect(await raceDeadline(resources.pendingBegin, waitMs)).not.toBe(
          TIMED_OUT,
        );
      }
    } finally {
      electron.handle.mockClear();
      try {
        await resources.backend?.shutdownWorkspaceLifecycle();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  const appData = path.join(root, "app-data");
  await mkdir(appData);
  electron.userData = appData;
  const backend = (resources.backend = new Backend(appData));
  const { path: workspacePath, projectId } = JSON.parse(
    await backend.seedSampleWorkspace("ja", aiPolicy),
  ) as { path: string; projectId: string };
  const profile = await createProfileEgressGate(backend);
  profile.observeWorkspaceOpenResult?.(
    await backend.openWorkspace(workspacePath),
    workspacePath,
  );
  expect(profile.readTrustedWorkspaceBinding()?.workspaceId).toBe(
    workspacePath,
  );

  let providerReply = "";
  backend.sendAgentMessage = async () => providerReply;
  const win = (resources.window = createMainWindow());
  const sender = win.webContents;
  const changed = vi.mocked(sender.send);
  const sink: { current?: (change: AgentApprovalRunsChange) => void } = {};
  const runs = createAgentApprovalRuns({
    onChanged: (change) => sink.current?.(change),
  });
  const waits = createAgentApprovalWaits();
  sink.current = createAgentApprovalChangedHandler({
    runs,
    waits,
    send: sendMainEventToWindow,
  });
  const recording = (resources.recording = createProductAgentRunRecording({
    backend,
    profile,
    approvalRuns: runs,
    heartbeatIntervalMs: 0,
  }));
  const { legacyRunRecording, approvalRecorder } = recording;
  if (!legacyRunRecording.enabled || !approvalRecorder)
    throw new Error("Run recording unavailable");

  registerIpcRouter(
    backend,
    {},
    {
      resolveApiKeyForRequest: () => "fixture-key",
      getApiKeyForRequest: () => null,
    },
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
      ...legacyRunRecording,
      approvalHold: createLegacyAgentApprovalHold({
        backend,
        profile,
        recorder: approvalRecorder,
        runs,
        waits,
      }),
    },
    undefined,
    undefined,
    createAgentApprovalIpcWiring({ runs, waits, legacyApprovalEnabled: true }),
  );
  const handler = electron.handle.mock.calls.find(
    ([channel]) => channel === IPC.invoke,
  )?.[1];
  if (!handler) throw new Error("IPC invoke was not registered");
  const invoke = (command: string, args: unknown) =>
    handler({ sender }, command, args);
  await backend.dbExecute(
    "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    [chatSessionId, projectId, "Approval"],
    "run",
  );

  const notify = (request: AgentRunNotifyRequest) =>
    invoke(AGENT_RUN_NOTIFY_COMMAND, request);

  async function startTurn(tool: Tool = createTool) {
    const operationId = randomUUID();
    const userMessageId = `${operationId}-user`;
    const userMessage = "伏線を書いて。";
    const assistantMessageId = `${operationId}-assistant`;
    const executionId = `${operationId}-execution`;
    const toolCallId = `${operationId}-tool`;
    const scope = {
      projectId,
      operationId,
      expectedWorkspacePath: workspacePath,
    };
    const reply = { blocks: [{ type: "tool_use", id: toolCallId, ...tool }] };
    providerReply = JSON.stringify(reply);
    changed.mockClear();
    await expect(
      notify({
        ...scope,
        event: "start",
        chatSessionId,
        userMessageId,
        assistantMessageId,
        userMessage,
        ...settings,
        w0: {
          userCreatedAt: "2026-12-07T03:00:00.000Z",
          assistantCreatedAt: "2026-12-07T03:00:00.001Z",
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
      }),
    ).resolves.toEqual(recorded);
    // Exact reply equality checks that the protected call carries no old grant.
    await expect(
      invoke("send_agent_message", {
        messages: [],
        tools: [],
        chatMessageId: assistantMessageId,
        auditContext: {
          ...scope,
          executionId,
          parentExecutionId: null,
          pathId: "chat_agent_main",
        },
      }),
    ).resolves.toEqual({ ok: true, value: reply });

    const call = { executionId, toolCallId };
    async function openApproval() {
      const begin = invoke(AGENT_APPROVAL_BEGIN_COMMAND, call);
      resources.pendingBegin = begin;
      let settled: Envelope | undefined;
      void begin.then((result) => {
        settled = result;
      });
      const interaction = await vi.waitFor(
        () => {
          const event = changed.mock.calls.find(
            ([channel, name]) =>
              channel === IPC.event && name === AGENT_APPROVAL_CHANGED_EVENT,
          );
          if (!event && settled) return { settled };
          const target = parseAgentApprovalChangedEvent(event?.[2]);
          expect(target).not.toBeNull();
          return { target };
        },
        { timeout: waitMs },
      );
      if (!interaction.target) {
        throw new Error(
          `begin settled before opening a card: ${JSON.stringify(interaction.settled)}`,
        );
      }
      const target = interaction.target;
      expect(target.projectId).toBe(projectId);
      const get = () => invoke(AGENT_APPROVAL_GET_COMMAND, target);
      const answer = (decision: "approved" | "rejected") =>
        invoke(AGENT_APPROVAL_ANSWER_COMMAND, { ...target, decision });
      const card = valueOf(await get());
      expect(card).toMatchObject({
        kind: "awaiting",
        interactionId: target.interactionId,
        chatMessageId: assistantMessageId,
        ...call,
        card: {
          layout: "fields",
          toolName: tool.name,
          target:
            tool.name === "update_foreshadow"
              ? { id: tool.input.id, label: originalTitle }
              : null,
          fields: [
            {
              field: tool.name === "update_foreshadow" ? "notes" : "title",
              after: {
                kind: "text",
                text:
                  tool.name === "update_foreshadow"
                    ? tool.input.notes
                    : tool.input.title,
              },
            },
          ],
        },
      });
      const result = async () => {
        const envelope = await raceDeadline(begin, waitMs);
        if (envelope === TIMED_OUT) throw new Error("begin did not settle");
        return parseAgentApprovalBeginResult(valueOf(envelope));
      };
      return { target, get, answer, result };
    }

    async function approve() {
      const approval = await openApproval();
      await expect(approval.answer("approved")).resolves.toEqual({
        ok: true,
        value: "accepted",
      });
      const result = await approval.result();
      if (result?.kind !== "approved")
        throw new Error(`approval failed: ${JSON.stringify(result)}`);
      expect(result.interactionId).toBe(approval.target.interactionId);
      expect(result.grant).toMatchObject({
        executionId,
        chatMessageId: assistantMessageId,
        capability: expect.any(String),
        mainOwnedProvenanceId: expect.any(String),
      });
      return result.grant;
    }

    const write = (grant?: AgentApprovalGrant) =>
      invoke(AGENT_TOOL_COMMANDS[tool.name].command, {
        payload: {
          projectId,
          origin: "ai-apply",
          sessionId: "author-session",
          requestId: agentAuthorityRequestId({
            toolName: tool.name,
            projectId,
            executionId,
            toolCallId,
          }),
          ...(tool.name === "update_foreshadow"
            ? {
                foreshadowId: tool.input.id,
                baseVersion: tool.input.baseVersion,
                notes: tool.input.notes,
              }
            : {
                foreshadowId: grant?.expectedEntityId,
                title: tool.input.title,
              }),
          chatMessageId: grant?.chatMessageId ?? assistantMessageId,
          ...call,
          mainOwnedProvenanceId: grant?.mainOwnedProvenanceId,
          agentAuthorityCapability: grant?.capability,
        },
      });
    async function stopAsAuthor() {
      await expect(
        notify({
          ...scope,
          event: "finalizing",
          word: "author_stop",
          assistantMessageId,
        }),
      ).resolves.toEqual(recorded);
      // The tool-only response has no prose. The saved stopped metadata completes its row.
      await backend.dbExecute(
        "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES (?, ?, 'user', ?, NULL), (?, ?, 'assistant', '', ?)",
        [
          userMessageId,
          chatSessionId,
          userMessage,
          assistantMessageId,
          chatSessionId,
          JSON.stringify({ stopped: true }),
        ],
        "run",
      );
      await expect(notify({ ...scope, event: "finalized" })).resolves.toEqual(
        recorded,
      );
    }
    const runState = () =>
      rows<{
        status: string;
        terminal_reason: string | null;
        interrupt_reason: string | null;
      }>(
        "SELECT status, terminal_reason, interrupt_reason FROM agent_runs WHERE project_id = ? AND origin_assistant_message_id = ?",
        [projectId, assistantMessageId],
      );
    const close = (word: "project_switch" | "completed") =>
      expect(notify({ ...scope, event: "closed", word })).resolves.toEqual(
        recorded,
      );

    async function expectCommitted(grant: AgentApprovalGrant) {
      const records = await rows<{ tool_call_ledger: string }>(
        "SELECT tool_call_ledger FROM agent_runs WHERE project_id = ? AND origin_assistant_message_id = ?",
        [projectId, assistantMessageId],
      );
      expect(
        records.map(({ tool_call_ledger }) => JSON.parse(tool_call_ledger)),
      ).toMatchObject([
        [
          {
            ...call,
            name: tool.name,
            mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
            capabilityState: "consumed",
            executionState: "committed",
          },
        ],
      ]);
    }
    const getByCall = () =>
      invoke(AGENT_APPROVAL_GET_COMMAND, { projectId, ...call });
    return {
      openApproval,
      approve,
      write,
      close,
      stopAsAuthor,
      runState,
      expectCommitted,
      getByCall,
    };
  }

  async function rows<T>(sql: string, params: string[]) {
    return (
      JSON.parse(await backend.dbExecute(sql, params, "all")) as { rows: T[] }
    ).rows;
  }
  const foreshadows = () =>
    rows<{ id: string; title: string; notes: string | null; version: number }>(
      "SELECT id, title, notes, version FROM foreshadows WHERE project_id = ?",
      [projectId],
    );
  const sampleForeshadows = await foreshadows();
  async function expectForeshadows(
    ...written: Awaited<ReturnType<typeof foreshadows>>
  ) {
    expect(new Set(await foreshadows())).toEqual(
      new Set([...sampleForeshadows, ...written]),
    );
  }
  const interaction = (interactionId: string) =>
    rows<{ status: string; resolution: string | null }>(
      "SELECT status, resolution FROM agent_run_interactions WHERE interaction_id = ?",
      [interactionId],
    );

  async function createUpdateTarget() {
    const turn = await startTurn({
      name: "create_foreshadow",
      input: { title: originalTitle },
    });
    const grant = await turn.approve();
    if (!grant.expectedEntityId)
      throw new Error("create grant has no foreshadow id");
    valueOf(await turn.write(grant));
    await turn.close("completed");
    return grant.expectedEntityId;
  }

  return {
    invoke,
    projectId,
    startTurn,
    createUpdateTarget,
    expectForeshadows,
    interaction,
    reload: () =>
      sender.emit("did-start-navigation", {
        isMainFrame: true,
        isSameDocument: false,
      }),
    updateAsAuthor: (id: string) =>
      invoke("foreshadow_update", {
        id,
        patch: {
          projectId,
          origin: "human",
          sessionId: "author-session",
          requestId: "author-edit",
          eventUid: "author-edit",
          title: updatedTitle,
          baseVersion: 0,
        },
      }),
  };
}

it("creates a foreshadow from an approval grant and commits the tool ledger", async () => {
  const fixture = await openFixture();
  const turn = await fixture.startTurn();
  const grant = await turn.approve();
  if (!grant.expectedEntityId)
    throw new Error("create grant has no foreshadow id");
  expect(valueOf(await turn.write(grant))).toMatchObject({
    changeEventUid: expect.any(String),
  });
  await fixture.expectForeshadows({
    id: grant.expectedEntityId,
    title: proposedTitle,
    notes: null,
    version: 0,
  });
  await turn.expectCommitted(grant);
});

it("updates the versioned foreshadow from an approval grant and commits the tool ledger", async () => {
  const fixture = await openFixture();
  const id = await fixture.createUpdateTarget();
  const turn = await fixture.startTurn(updateTool(id));
  const grant = await turn.approve();
  expect(valueOf(await turn.write(grant))).toMatchObject({
    changeEventUid: expect.any(String),
  });
  await fixture.expectForeshadows({
    id,
    title: originalTitle,
    notes: proposedTitle,
    version: 1,
  });
  await turn.expectCommitted(grant);
});

it("supersedes approval when the author changes the target after get", async () => {
  const fixture = await openFixture();
  const id = await fixture.createUpdateTarget();
  const turn = await fixture.startTurn(updateTool(id));
  const approval = await turn.openApproval();
  valueOf(await fixture.updateAsAuthor(id));
  await expect(approval.answer("approved")).resolves.toEqual({
    ok: true,
    value: "accepted",
  });
  expect(await approval.result()).toEqual({ kind: "superseded" });
  expect(await fixture.interaction(approval.target.interactionId)).toEqual([
    { status: "superseded", resolution: null },
  ]);
  await expect(turn.write()).resolves.toMatchObject({ ok: false });
  await fixture.expectForeshadows({
    id,
    title: updatedTitle,
    notes: null,
    version: 1,
  });
});

it("returns no grant on rejection and writes no foreshadow", async () => {
  const fixture = await openFixture();
  const turn = await fixture.startTurn();
  const approval = await turn.openApproval();
  await expect(approval.answer("rejected")).resolves.toEqual({
    ok: true,
    value: "accepted",
  });
  expect(await approval.result()).toEqual({ kind: "rejected" });
  await expect(turn.write()).resolves.toMatchObject({ ok: false });
  await fixture.expectForeshadows();
  expect(await fixture.interaction(approval.target.interactionId)).toEqual([
    { status: "resolved", resolution: "rejected" },
  ]);
});

it.each([
  {
    word: "author_stop",
    status: "cancelled",
    terminal_reason: "user_stop",
    interrupt_reason: null,
    interaction: "cancelled",
  },
  {
    word: "project_switch",
    status: "interrupted",
    terminal_reason: null,
    interrupt_reason: "workspace_switched",
    interaction: "pending",
  },
] as const)(
  "closes a pending approval on $word and leaves the run $status",
  async ({ word, status, terminal_reason, interrupt_reason, interaction }) => {
    const fixture = await openFixture();
    const turn = await fixture.startTurn();
    const approval = await turn.openApproval();
    if (word === "author_stop") await turn.stopAsAuthor();
    else await turn.close(word);
    expect(await approval.result()).toEqual({ kind: "aborted" });
    expect(await turn.runState()).toEqual([
      { status, terminal_reason, interrupt_reason },
    ]);
    expect(
      await fixture.interaction(approval.target.interactionId),
    ).toMatchObject([{ status: interaction }]);
    await expect(turn.write()).resolves.toMatchObject({ ok: false });
    await fixture.expectForeshadows();
  },
);

it.each(["Stop", "reload"] as const)(
  "rejects an issued grant after %s and before the write",
  async (event) => {
    const fixture = await openFixture();
    const turn = await fixture.startTurn();
    const grant = await turn.approve();
    if (event === "Stop") await turn.stopAsAuthor();
    else expect(fixture.reload()).toBe(true);
    await expect.soft(turn.write(grant)).resolves.toMatchObject({ ok: false });
    await fixture.expectForeshadows();
  },
);

it("closes lookups and answers for a finished or unknown interaction", async () => {
  const fixture = await openFixture();
  const turn = await fixture.startTurn();
  const approval = await turn.openApproval();
  await expect(approval.answer("rejected")).resolves.toEqual({
    ok: true,
    value: "accepted",
  });
  expect(await approval.result()).toEqual({ kind: "rejected" });
  await turn.close("completed");
  await expect(approval.answer("approved")).resolves.toEqual({
    ok: true,
    value: "unknown",
  });
  await expect(approval.get()).resolves.toEqual({
    ok: true,
    value: {
      kind: "closed",
      interactionId: approval.target.interactionId,
      state: "rejected",
    },
  });
  await expect(turn.getByCall()).resolves.toEqual({
    ok: true,
    value: { kind: "unavailable" },
  });
  const unknown = {
    projectId: fixture.projectId,
    interactionId: "unknown-interaction",
  };
  await expect(
    fixture.invoke(AGENT_APPROVAL_GET_COMMAND, unknown),
  ).resolves.toEqual({ ok: true, value: { kind: "unavailable" } });
  await expect(
    fixture.invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
      ...unknown,
      decision: "approved",
    }),
  ).resolves.toEqual({ ok: true, value: "unknown" });
});
