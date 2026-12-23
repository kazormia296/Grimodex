import { execFileSync } from "node:child_process";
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
  bindCanonicalAuthorityContext,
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
      | "openWorkspace"
      | "seedSampleWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "agentRunGetStatus"
      | "agentRunReadInteractions"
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
interface Tool {
  name:
    | "create_foreshadow"
    | "update_foreshadow"
    | "create_event"
    | "update_event"
    | "delete_event"
    | "set_event_participants";
  input: Record<string, unknown>;
  card: Record<string, unknown>;
  fields(grant?: AgentApprovalGrant): Record<string, unknown>;
}
const createForeshadow = (title: string): Tool => ({
  name: "create_foreshadow",
  input: { title },
  card: {
    layout: "fields",
    toolName: "create_foreshadow",
    target: null,
    fields: [{ field: "title", after: { kind: "text", text: title } }],
  },
  fields: (grant) => ({ foreshadowId: grant?.expectedEntityId, title }),
});
const createTool = createForeshadow(proposedTitle);
const updateTool = (id: string): Tool => ({
  name: "update_foreshadow",
  input: { id, baseVersion: 0, notes: proposedTitle },
  card: {
    layout: "fields",
    toolName: "update_foreshadow",
    target: { id, label: originalTitle },
    fields: [{ field: "notes", after: { kind: "text", text: proposedTitle } }],
  },
  fields: () => ({ foreshadowId: id, baseVersion: 0, notes: proposedTitle }),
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
  const replies: Envelope[] = [];
  const invoke = async (command: string, args: unknown) => {
    const reply = await handler({ sender }, command, args);
    // Only the author's card may show participant names.
    if (command !== AGENT_APPROVAL_GET_COMMAND) replies.push(reply);
    return reply;
  };
  const openConversation = (id: string) =>
    backend.dbExecute(
      "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      [id, projectId, "Approval"],
      "run",
    );
  await openConversation(chatSessionId);

  const notify = (request: AgentRunNotifyRequest) =>
    invoke(AGENT_RUN_NOTIFY_COMMAND, request);

  async function startTurn(tool: Tool = createTool, sessionId = chatSessionId) {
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
    const reply = {
      blocks: [
        {
          type: "tool_use",
          id: toolCallId,
          name: tool.name,
          input: tool.input,
        },
      ],
    };
    providerReply = JSON.stringify(reply);
    changed.mockClear();
    await expect(
      notify({
        ...scope,
        event: "start",
        chatSessionId: sessionId,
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
        card: tool.card,
      });
      const result = async () => {
        const envelope = await raceDeadline(begin, waitMs);
        if (envelope === TIMED_OUT) throw new Error("begin did not settle");
        return parseAgentApprovalBeginResult(valueOf(envelope));
      };
      return { target, get, answer, result };
    }

    type Opened = Awaited<ReturnType<typeof openApproval>>;
    async function approve(opened?: Opened) {
      const approval = opened ?? (await openApproval());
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
          ...tool.fields(grant),
          chatMessageId: grant?.chatMessageId ?? assistantMessageId,
          ...call,
          mainOwnedProvenanceId: grant?.mainOwnedProvenanceId,
          agentAuthorityCapability: grant?.capability,
        },
      });
    const requestStop = () =>
      notify({
        ...scope,
        event: "finalizing",
        word: "author_stop",
        assistantMessageId,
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
          sessionId,
          userMessage,
          assistantMessageId,
          sessionId,
          JSON.stringify({ stopped: true }),
        ],
        "run",
      );
      await expect(notify({ ...scope, event: "finalized" })).resolves.toEqual(
        recorded,
      );
    }
    async function runId() {
      const [run] = await rows<{ run_id: string }>(
        "SELECT run_id FROM agent_runs WHERE project_id = ? AND origin_assistant_message_id = ?",
        [projectId, assistantMessageId],
      );
      return run.run_id;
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
    async function expectInterrupted(interactionId: string, reason: string) {
      expect(await runState()).toEqual([
        {
          status: "interrupted",
          terminal_reason: null,
          interrupt_reason: reason,
        },
      ]);
      expect(await interaction(interactionId)).toEqual([
        { status: "pending", resolution: null },
      ]);
    }
    async function expectClosed(
      approval: Opened,
      state: "suspended" | "unavailable",
    ) {
      const { interactionId } = approval.target;
      await expect(approval.get()).resolves.toEqual({
        ok: true,
        value:
          state === "unavailable"
            ? { kind: state }
            : { kind: "closed", interactionId, state },
      });
      await expect(approval.answer("approved")).resolves.toEqual({
        ok: true,
        value: "unknown",
      });
    }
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
      call,
      openApproval,
      approve,
      write,
      close,
      stopAsAuthor,
      requestStop,
      runId,
      runState,
      expectInterrupted,
      expectClosed,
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
    const turn = await startTurn(createForeshadow(originalTitle));
    const grant = await turn.approve();
    if (!grant.expectedEntityId)
      throw new Error("create grant has no foreshadow id");
    valueOf(await turn.write(grant));
    await turn.close("completed");
    return grant.expectedEntityId;
  }

  async function createCharacter({ id, name }: { id: string; name: string }) {
    const requestId = randomUUID();
    valueOf(
      await invoke("codex_create", {
        payload: {
          projectId,
          sessionId: "author-session",
          requestId,
          eventUid: requestId,
          origin: "human",
          entryId: id,
          typeSlug: "character",
          name,
          surface: "manual",
          authorshipSpans: [],
          canonicalPayload: { type: "character", name, parentId: null },
        },
      }),
    );
  }

  function hideEntry(id: string) {
    // Keep node:sqlite and the Native addon in separate processes.
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("PRAGMA busy_timeout = 10000");
         const { changes } = db.prepare("UPDATE codex_entries SET context_mode = 'hidden' WHERE project_id = ? AND id = ?")
           .run(process.argv[2], process.argv[3]);
         db.close();
         if (changes !== 1) throw new Error("Expected one hidden entry");`,
        path.join(workspacePath, "grimodex.db"),
        projectId,
        id,
      ],
      { stdio: "inherit", timeout: 15_000 },
    );
  }

  async function expectNewConversationCommit() {
    // The interrupted run still owns its conversation.
    const id = randomUUID();
    await openConversation(id);
    const next = await startTurn(createTool, id);
    const grant = await next.approve();
    valueOf(await next.write(grant));
    await next.expectCommitted(grant);
  }

  return {
    backend,
    profile,
    runs,
    recording,
    root,
    workspacePath,
    win,
    rows,
    changed,
    replies,
    invoke,
    projectId,
    openConversation,
    createCharacter,
    hideEntry,
    expectNewConversationCommit,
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

async function startDeletion(edited: boolean) {
  const fixture = await openFixture();
  const { backend, projectId, runs } = fixture;
  const eventId = randomUUID();
  const created = JSON.parse(
    await backend.agentEventCreate({
      ...bindCanonicalAuthorityContext(
        {
          projectId,
          requestId: "create",
          sessionId: "seed-session",
          executionId: "seed-execution",
          mainOwnedProvenanceId: "seed-provenance",
        },
        "interactive-agent-command",
      ),
      eventId,
      title: originalTitle,
      startTime: 0,
    }),
  );
  if (edited) {
    await backend.eventUpdate!({
      ...bindCanonicalAuthorityContext(
        {
          projectId,
          requestId: "edit",
          eventUid: "edit-event",
          sessionId: "author-session",
          origin: "human",
          surface: "manual",
          originalTransactionId: null,
          undoJournalId: null,
        },
        "human-direct",
      ),
      eventId,
      baseVersion: created.version,
      title: updatedTitle,
    });
  }
  const hold = vi.spyOn(runs, "hold");
  const write = vi.spyOn(backend, "agentEventDelete");
  const turn = await fixture.startTurn({
    name: "delete_event",
    input: { eventId },
    fields: () => ({ eventId }),
    card: {
      layout: "delete",
      toolName: "delete_event",
      target: { id: eventId },
    },
  });
  return { fixture, turn, hold, write };
}

async function expectDeletionUnavailable(attempts: number) {
  const { fixture, turn, hold, write } = await startDeletion(true);
  expect(hold).not.toHaveBeenCalled();
  for (let i = 0; i < attempts; i++) {
    const reply = await fixture.invoke(AGENT_APPROVAL_BEGIN_COMMAND, turn.call);
    expect(valueOf(reply)).toEqual({ kind: "refused", reason: "unavailable" });
  }
  expect(
    fixture.changed.mock.calls.some(
      ([, name]) => name === AGENT_APPROVAL_CHANGED_EVENT,
    ),
  ).toBe(false);
  expect(write).not.toHaveBeenCalled();
}

it("人が編集した出来事に保留もカードの通知も作らない", async () => {
  await expectDeletionUnavailable(1);
});

it("消せる出来事に保留を作り、承認の待ちを通知する", async () => {
  const { turn, hold, write } = await startDeletion(false);
  expect(hold).toHaveReturnedWith(true);
  const approval = await turn.openApproval();
  expect(valueOf(await approval.answer("rejected"))).toBe("accepted");
  expect(await approval.result()).toEqual({ kind: "rejected" });
  expect(write).not.toHaveBeenCalled();
});

it("人が編集した出来事への削除は、製品の経路でも断られる", async () => {
  await expectDeletionUnavailable(2);
});

it("creates an event, updates it and sets its participants through approval grants", async () => {
  const fixture = await openFixture();
  const { projectId, rows } = fixture;
  const watch = { id: randomUUID(), name: "北の見張り" };
  const guide = { id: randomUUID(), name: "南の案内人" };
  await fixture.createCharacter(watch);
  await fixture.createCharacter(guide);

  const initial = {
    title: "灯台の合図",
    startTime: 12,
    precision: "exact",
    participantCodexIds: [watch.id],
  };
  const create = await fixture.startTurn({
    name: "create_event",
    input: initial,
    card: {
      layout: "fields",
      toolName: "create_event",
      target: null,
      fields: expect.arrayContaining([
        {
          field: "title",
          before: null,
          after: { kind: "text", text: initial.title },
        },
      ]),
    },
    fields: () => initial,
  });
  const createGrant = await create.approve();
  const eventId = createGrant.expectedEntityId;
  if (!eventId) throw new Error("create grant has no event id");
  expect(valueOf(await create.write(createGrant))).toMatchObject({
    entityId: eventId,
    version: 1,
  });
  expect(
    await rows(
      "SELECT id, start_time FROM events WHERE project_id = ? AND title = ?",
      [projectId, initial.title],
    ),
  ).toEqual([{ id: eventId, start_time: 12 }]);
  const participants = () =>
    rows(
      "SELECT codex_entry_id, role FROM event_participants WHERE event_id = ? ORDER BY codex_entry_id",
      [eventId],
    );
  expect(await participants()).toEqual([
    { codex_entry_id: watch.id, role: null },
  ]);
  await create.expectCommitted(createGrant);
  await create.close("completed");

  const edit = { eventId, title: "岬の合図" };
  const update = await fixture.startTurn({
    name: "update_event",
    input: edit,
    card: {
      layout: "fields",
      toolName: "update_event",
      target: { id: eventId, label: initial.title },
      fields: expect.arrayContaining([
        {
          field: "title",
          before: { kind: "text", text: initial.title },
          after: { kind: "text", text: edit.title },
        },
      ]),
    },
    // Main binds both writes to the approved version, not the caller's stale one.
    fields: () => ({ ...edit, baseVersion: 0 }),
  });
  const updateGrant = await update.approve();
  expect(valueOf(await update.write(updateGrant))).toMatchObject({
    version: 2,
  });
  expect(
    await rows("SELECT title FROM events WHERE project_id = ? AND id = ?", [
      projectId,
      eventId,
    ]),
  ).toEqual([{ title: edit.title }]);
  await update.expectCommitted(updateGrant);
  await update.close("completed");

  fixture.hideEntry(watch.id);
  const replacement = { eventId, codexEntryIds: [guide.id] };
  const retained = { entry: { id: watch.id, label: watch.name }, role: null };
  const set = await fixture.startTurn({
    name: "set_event_participants",
    input: replacement,
    card: {
      layout: "participants",
      toolName: "set_event_participants",
      event: { id: eventId, label: edit.title },
      complete: true,
      before: [retained],
      after: expect.arrayContaining([
        {
          entry: { id: guide.id, label: guide.name },
          role: null,
          retained: false,
        },
        { ...retained, retained: true },
      ]),
    },
    fields: () => ({ ...replacement, baseVersion: 0 }),
  });
  const approval = await set.openApproval();
  async function expectNoParticipantNames() {
    const interactions = await rows(
      "SELECT * FROM agent_run_interactions WHERE chat_session_id = ?",
      [chatSessionId],
    );
    const runs = await rows("SELECT * FROM agent_runs WHERE project_id = ?", [
      projectId,
    ]);
    expect(interactions.length).toBeGreaterThan(0);
    expect(runs.length).toBeGreaterThan(0);
    const saved = JSON.stringify([
      interactions,
      runs,
      fixture.changed.mock.calls,
      fixture.replies,
    ]);
    expect(
      [watch.name, guide.name].filter((name) => saved.includes(name)),
    ).toEqual([]);
  }
  await expectNoParticipantNames();
  const [pending] = await rows<{ request: string }>(
    "SELECT request FROM agent_run_interactions WHERE interaction_id = ?",
    [approval.target.interactionId],
  );
  expect(JSON.parse(pending.request)).toEqual({
    v: 1,
    tool: "set_event_participants",
    count: 1,
    targets: [{ kind: "event", id: eventId }],
  });
  const setGrant = await set.approve(approval);
  expect(valueOf(await set.write(setGrant))).toMatchObject({ version: 3 });
  expect(await participants()).toEqual(
    [watch.id, guide.id]
      .sort()
      .map((id) => ({ codex_entry_id: id, role: null })),
  );
  await set.expectCommitted(setGrant);
  await expectNoParticipantNames();
});

it("settles a pending approval without a grant when recording shuts down", async () => {
  const fixture = await openFixture();
  const turn = await fixture.startTurn();
  const approval = await turn.openApproval();
  expect(await turn.runState()).toEqual([
    {
      status: "waiting_approval",
      terminal_reason: null,
      interrupt_reason: null,
    },
  ]);
  await fixture.recording.shutdown();
  expect(await approval.result()).toEqual({ kind: "aborted" });
  await turn.expectInterrupted(approval.target.interactionId, "app_shutdown");
  await turn.expectClosed(approval, "suspended");
  await expect(turn.write()).resolves.toMatchObject({ ok: false });
  await fixture.expectForeshadows();
});

it.each([
  { event: "reload" },
  { event: "renderer exit" },
  { event: "destroy" },
] as const)(
  "settles a pending approval without a grant on window $event",
  async ({ event }) => {
    const fixture = await openFixture();
    const turn = await fixture.startTurn();
    const approval = await turn.openApproval();
    if (event === "reload") fixture.reload();
    else if (event === "renderer exit")
      fixture.win.webContents.emit("render-process-gone");
    else fixture.win.destroy();
    expect(await approval.result()).toEqual(
      event === "destroy"
        ? { kind: "refused", reason: "unavailable" }
        : { kind: "aborted" },
    );
    await vi.waitFor(
      () =>
        turn.expectInterrupted(approval.target.interactionId, "renderer_lost"),
      { timeout: waitMs },
    );
    await turn.expectClosed(
      approval,
      event === "destroy" ? "unavailable" : "suspended",
    );
    await fixture.expectForeshadows();
    if (event !== "destroy") await fixture.expectNewConversationCommit();
  },
);

it("settles a pending approval without a grant across a workspace switch and reopen", async () => {
  const fixture = await openFixture();
  const turn = await fixture.startTurn();
  const approval = await turn.openApproval();
  const opening = fixture.invoke("open_workspace", {
    path: path.join(fixture.root, "second"),
  });
  expect(await approval.result()).toEqual({ kind: "aborted" });
  expect(await opening).toMatchObject({ ok: true, value: { status: "ready" } });
  await turn.expectClosed(approval, "suspended");
  expect(
    await fixture.invoke("open_workspace", { path: fixture.workspacePath }),
  ).toMatchObject({ ok: true });
  await turn.expectClosed(approval, "suspended");
  await turn.expectInterrupted(
    approval.target.interactionId,
    "workspace_switched",
  );
  await expect(turn.write()).resolves.toMatchObject({ ok: false });
  await fixture.expectForeshadows();
  await fixture.expectNewConversationCommit();
});

it("settles a pending approval without a grant when external sending is restricted", async () => {
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
  const fixture = await openFixture();
  const create = vi.spyOn(fixture.backend, "agentForeshadowCreate");
  await fixture.createUpdateTarget();
  expect(create).toHaveBeenCalledTimes(1);
  const turn = await fixture.startTurn();
  const approval = await turn.openApproval();
  const runId = await turn.runId();
  expect(await activateThroughMain(fixture.backend, fixture.profile)).toEqual({
    status: "activated",
  });
  expect
    .soft(await approval.result())
    .toEqual({ kind: "refused", reason: "unavailable" });
  await turn.expectClosed(approval, "unavailable");
  expect(
    JSON.parse(await fixture.backend.agentRunGetStatus({ runId })),
  ).toMatchObject({
    status: "interrupted",
    terminalReason: null,
    interruptReason: "profile_switched",
  });
  expect(
    JSON.parse(
      await fixture.backend.agentRunReadInteractions({
        projectId: fixture.projectId,
        chatSessionId,
        runId,
      }),
    ),
  ).toMatchObject([
    {
      interactionId: approval.target.interactionId,
      status: "pending",
      resolution: null,
    },
  ]);
  await expect(turn.requestStop()).resolves.toEqual({
    ok: true,
    value: { status: "unrecorded" },
  });
  await expect(turn.write()).resolves.toMatchObject({ ok: false });
  expect(create).toHaveBeenCalledTimes(1);
});
