import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as contract from "../shared/ipcContract.js";
import { registerEventBus } from "./events.js";
import {
  agentAuthorityRequestId,
  agentAuthorityStagingIdFor,
  issueAgentAuthorityCapabilitiesForSender,
  registerIpcRouter,
} from "./ipc.js";
import type { AgentWireResponse } from "./mastra/agentWire.js";
import { createProfileEgressGate } from "./profileEgress.js";

type Handler = (
  event: unknown,
  command: string,
  args: Record<string, unknown>,
) => Promise<contract.Envelope>;

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  uuid: vi.fn<() => string>(),
}));
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomUUID: mocks.uuid.mockImplementation(() => crypto.randomUUID()),
  };
});
vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0-test", getPath: () => os.tmpdir() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  dialog: {},
  shell: {},
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      mocks.handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

const addon = path.join(
  __dirname,
  "../native/grimodex-node/grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => contract.NapiBackendLike & {
    shutdownWorkspaceLifecycle(): Promise<string>;
    sessionWorkMain(payload: unknown): Promise<string>;
  };
};

afterEach(() => {
  vi.restoreAllMocks();
  mocks.handlers.clear();
});

function senderRoute(id: number) {
  const handler = mocks.handlers.get(contract.IPC.invoke)!;
  const event = {
    sender: { id, isDestroyed: () => false, once: () => undefined },
  };
  return (command: string, args: Record<string, unknown>) =>
    handler(event, command, args);
}

function ok<T>(envelope: contract.Envelope): T {
  if (!envelope.ok) throw new Error(envelope.error);
  return envelope.value as T;
}

it("returns an empty authority route when the sender session is unavailable", async () => {
  registerIpcRouter(null);
  const dispatch = vi.spyOn(contract, "dispatchInvoke");
  // 初回の sender には同期でセッションを発行するため、この発行だけ空にする。
  mocks.uuid.mockReturnValueOnce("");
  await senderRoute(74)("snippet_create", {
    payload: { origin: "human", authoritySessionId: "from-renderer" },
  });
  expect(dispatch.mock.calls[0][1].payload).toMatchObject({
    authorityRoute: "",
  });
});

it("routes proposal, apply and revert through main and replays the Native receipt", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-session-tasks-"));
  const native = new Backend(path.join(root, "app-data"));
  try {
    const gate = await createProfileEgressGate(native);
    registerEventBus(native, undefined, gate);
    registerIpcRouter(native, {}, undefined, undefined, undefined, gate);
    const sender = 73;
    const route = senderRoute(sender);
    const { projectId, path: workspace } = ok<{
      projectId: string;
      path: string;
    }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    ok(await route("open_workspace", { path: workspace }));
    const {
      rows: [scene],
    } = ok<{
      rows: { id: string; version: number; content: string; chat: string }[];
    }>(
      await route("db_execute", {
        sql: `SELECT n.id, n.version, n.content, c.id AS chat
            FROM tree_nodes n JOIN chat_sessions c ON n.project_id = c.project_id
            WHERE n.project_id = ? AND n.node_type = 'scene' ORDER BY n.id, c.id LIMIT 1`,
        params: [projectId],
        method: "all",
      }),
    );
    const sceneId = scene.id;
    const scope = { projectId, chatSessionId: scene.chat };
    const taskId = "task";
    const work = async (op: string, args = {}) =>
      JSON.parse(await native.sessionWorkMain({ ...scope, op, ...args }));
    expect(
      await work("update_plan_agent", {
        update: {
          kind: "add_tasks",
          planId: "plan",
          tasks: [{ taskId, title: "T", expectsWrite: false }],
        },
      }),
    ).toBeNull();
    const executionId = "execution";
    const chatMessageId = "assistant";
    const toolCallId = "proposal";
    const toolName = "propose_scene_body";
    const input = { sceneId, text: "試験本文", mode: "append" };
    const reply = (await issueAgentAuthorityCapabilitiesForSender(
      sender,
      {
        chatMessageId,
        auditContext: { projectId, executionId, pathId: "chat_agent_main" },
      },
      { blocks: [{ type: "tool_use", id: toolCallId, name: toolName, input }] },
      native,
    )) as AgentWireResponse;
    const grant = reply.agentAuthorityCapabilities![toolCallId];
    const requestId = agentAuthorityRequestId({
      toolName,
      projectId,
      executionId,
      toolCallId,
    });
    // D47: the staging id is issued by main with the capability. The renderer value
    // below is ignored, and the binding overwrites it with the main-issued id.
    const stagingId = agentAuthorityStagingIdFor(grant.capability!, {
      senderId: sender,
      projectId,
      toolCallId,
      executionId,
    });
    if (stagingId === null) {
      throw new Error("the proposal capability carries no staging id");
    }
    const payload = {
      projectId,
      sceneId,
      requestId,
      executionId,
      chatMessageId,
      toolCallId,
      stagingId: "stage-from-renderer",
      authoritySessionId: "from-renderer",
      eventUid: `${requestId}:event`,
      origin: "ai-apply",
      sessionId: "writer",
      proposedContent: input.text,
      mode: input.mode,
      sourceSurface: "in-app-agent",
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      agentAuthorityCapability: grant.capability,
    };
    const dispatch = vi.spyOn(contract, "dispatchInvoke");
    const command = "agent_propose_scene_body";
    mocks.uuid.mockReturnValueOnce("sender-session");
    const first = ok(await route(command, { payload }));
    expect(first).toEqual({ stagingId, sceneId, status: "proposed" });
    const bound = dispatch.mock.calls[0][1].payload;
    expect(bound).toMatchObject({
      authoritySessionId: "sender-session",
      authorityRoute: "interactive-agent-command",
    });
    // 同じ capability は IPC で再消費できないので、再送だけ確定済みの引数で Native を呼ぶ。
    expect(await route(command, { payload })).toMatchObject({
      ok: false,
      error: "invalid payload: missing field `caller`",
    });
    expect(JSON.parse(await native.agentProposeSceneBody(bound))).toEqual(
      first,
    );

    expect(
      await work("record_task_link", {
        taskId,
        refId: stagingId,
        kind: "tool_call",
        effect: "stage",
        outcome: "proposed",
      }),
    ).toBe("recorded");
    const status = { taskId, expectedTaskVersion: 0, status: "review" };
    expect(await work("set_task_status_agent", status)).toBeNull();
    const body = {
      projectId,
      sceneId,
      requestId: "apply",
      eventUid: "apply-event",
      sessionId: payload.sessionId,
      origin: "human",
      baseVersion: scene.version,
      updatedAt: new Date().toISOString(),
      contentJson: JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: input.text }] },
        ],
      }),
      charCount: input.text.length,
      docContentSize: input.text.length + 2,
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
      includeSidecars: false,
    };
    const applied = ok<{ contentVersion: number }>(
      await route("agent_apply_prose_stage", { payload: { stagingId, body } }),
    );
    expect(applied.contentVersion).toBe(scene.version + 1);
    const reverted = ok<{ contentVersion: number }>(
      await route("agent_revert_prose_stage", {
        payload: {
          stagingId,
          body: {
            ...body,
            requestId: "revert",
            eventUid: "revert-event",
            baseVersion: applied.contentVersion,
            contentJson: scene.content,
          },
        },
      }),
    );
    expect(reverted.contentVersion).toBe(applied.contentVersion + 1);
    expect(await work("read_plan")).toMatchObject({
      planId: "plan",
      tasks: [
        {
          taskId,
          status: "review",
          version: 3,
          doneBy: null,
          statusReason: "提案の反映が取り消された",
        },
      ],
    });
    for (const field of ["actor", "doneBy"]) {
      await expect(
        work("set_task_status_agent", {
          ...status,
          status: "done",
          [field]: "author",
        }),
      ).rejects.toThrow(/^invalid-input$/u);
    }
  } finally {
    await native.shutdownWorkspaceLifecycle();
    rmSync(root, { recursive: true, force: true });
  }
});
