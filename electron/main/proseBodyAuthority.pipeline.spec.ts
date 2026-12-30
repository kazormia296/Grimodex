import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackendInstance;
};
const backends = new Set<NativeBackendInstance>();
const roots: string[] = [];

interface NativeBackendInstance extends NapiBackendLike {
  shutdownWorkspaceLifecycle(): Promise<string>;
}

afterAll(async () => {
  for (const backend of backends) {
    expect(JSON.parse(await backend.shutdownWorkspaceLifecycle()).status).toBe(
      "closed",
    );
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

async function startMain({
  loseWriterReply = false,
  proposedText = "試験本文",
}: { loseWriterReply?: boolean; proposedText?: string } = {}) {
  vi.resetModules();
  mocks.handlers.clear();
  const appRoot = mkdtempSync(path.join(os.tmpdir(), "grimodex-prose-auth-"));
  roots.push(appRoot);
  const appData = path.join(realpathSync(appRoot), "app-data");
  const backend = new NativeBackend(appData);
  backends.add(backend);
  const propose = vi.fn(async (payload: unknown) => {
    const result = await backend.agentProposeSceneBody(payload);
    if (loseWriterReply) throw new Error("fixture: reply lost after commit");
    return result;
  });
  const proxied = new Proxy(backend, {
    get(target, property) {
      if (property === "agentProposeSceneBody") return propose;
      if (property === "getAiSettings") {
        return async () =>
          JSON.stringify({ provider: "openai", model: "gpt-test" });
      }
      if (property === "sendAgentMessage") {
        return async () =>
          JSON.stringify({
            blocks: [
              {
                type: "tool_use",
                id: "propose-call",
                name: "propose_scene_body",
                input: {
                  sceneId: scene.id,
                  text: proposedText,
                  mode: "append",
                },
              },
            ],
            stopReason: "tool_use",
          });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(proxied as never);
  registerEventBus(proxied as never, undefined, gate);
  registerIpcRouter(
    proxied as never,
    {} as never,
    {
      resolveApiKeyForRequest: () => "test-key",
      getApiKeyForRequest: () => null,
    },
    undefined,
    { active: false } as never,
    gate,
  );
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const event = {
    sender: { id: 73, isDestroyed: () => false, once: () => undefined },
  };
  const route = (cmd: string, args?: Record<string, unknown>) =>
    handler(event, cmd, args ?? {});
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  const readRows = async <T>(sql: string, params: unknown[] = []) =>
    ok<{ rows: T[] }>(await route("db_execute", { sql, params, method: "all" }))
      .rows;
  const [scene] = await readRows<{ id: string }>(
    "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
    [seeded.projectId],
  );
  return {
    route,
    seeded,
    scene,
    readRows,
    appData,
    propose,
    proposedText,
    async close() {
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle()).status,
      ).toBe("closed");
      backends.delete(backend);
    },
  };
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

function fail(envelope: Envelope): string {
  expect(envelope.ok).toBe(false);
  return envelope.ok ? "" : envelope.error;
}

async function prepareProposal(
  rig: Awaited<ReturnType<typeof startMain>>,
  executionId: string,
) {
  const { seeded, scene } = rig;
  const capabilityResponse = ok<{
    agentAuthorityCapabilities: Record<
      string,
      {
        capability: string;
        executionId: string;
        mainOwnedProvenanceId: string;
      }
    >;
  }>(
    await rig.route("send_agent_message", {
      messages: [{ role: "user", content: "本文を提案" }],
      tools: [{ name: "propose_scene_body" }],
      provider: "openai",
      chatMessageId: "assistant-propose",
      auditContext: {
        expectedWorkspacePath: seeded.path,
        projectId: seeded.projectId,
        operationId: "propose-operation",
        executionId,
        parentExecutionId: null,
        pathId: "chat_agent_main",
      },
    }),
  );
  const grant = capabilityResponse.agentAuthorityCapabilities["propose-call"];
  const requestId = `agent-tool:${createHash("sha256")
    .update(
      `propose_scene_body\0${seeded.projectId}\0${grant.executionId}\0propose-call`,
    )
    .digest("hex")}`;
  const base = {
    projectId: seeded.projectId,
    requestId,
    eventUid: `${requestId}:event`,
    origin: "ai-apply",
    sessionId: "valid-session",
    sceneId: scene.id,
    proposedContent: rig.proposedText,
    mode: "append",
    sourceSurface: "in-app-agent",
    chatMessageId: "assistant-propose",
    toolCallId: "propose-call",
    executionId: grant.executionId,
    mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
  };
  return { base, grant };
}

describe("prose body renderer authority through the real Native addon", () => {
  it("drops array payloads before Native and persists only a capability-bound object", async () => {
    const rig = await startMain();
    const { seeded, scene, readRows } = rig;
    const counts = () =>
      readRows<{ staged: number; proposed: number }>(
        "SELECT (SELECT count(*) FROM prose_staging WHERE project_id = ?) AS staged, (SELECT count(*) FROM change_events WHERE op_type = 'prose.propose') AS proposed",
        [seeded.projectId],
      );

    const malformed = [
      seeded.projectId,
      "forged-session",
      scene.id,
      "text",
      "append",
      "in-app-agent",
      null,
      null,
    ];
    expect(
      fail(await rig.route("agent_propose_scene_body", { payload: malformed })),
    ).toBeTruthy();
    expect(await counts()).toEqual([{ staged: 0, proposed: 0 }]);

    const { base, grant } = await prepareProposal(rig, "propose-execution");

    expect(
      fail(
        await rig.route("agent_propose_scene_body", {
          payload: base,
        }),
      ),
    ).toBeTruthy();
    expect(await counts()).toEqual([{ staged: 0, proposed: 0 }]);

    const proposed = await rig.route("agent_propose_scene_body", {
      payload: {
        ...base,
        agentAuthorityCapability: grant.capability,
      },
    });
    ok(proposed);
    expect(await counts()).toEqual([{ staged: 1, proposed: 1 }]);
  });

  it("matches lost proposal replies to their staged rows after reopening without another write", async () => {
    const rig = await startMain({ loseWriterReply: true });
    // The provider reuses its call ID in three different executions. Even
    // the deterministic request ID and the scene text are the same.
    const before = await prepareProposal(rig, "before-dispatch");
    const first = await prepareProposal(rig, "first-committed");
    const second = await prepareProposal(rig, "second-committed");
    for (const { base, grant } of [first, second]) {
      const reply = await rig.route("agent_propose_scene_body", {
        payload: { ...base, agentAuthorityCapability: grant.capability },
      });
      expect(fail(reply)).toContain("reply lost after commit");
    }
    expect(rig.propose).toHaveBeenCalledTimes(2);
    await rig.close();

    const probe = path.resolve(
      __dirname,
      "../test-fixtures/inspect-reopened-prose-stages.mjs",
    );
    // Only previously issued Main identities are recovery inputs. Native
    // allocates staging IDs and neither writer returned one to its caller.
    const keys = [before, first, second].map(({ base }) => ({
      requestId: base.requestId,
      mainOwnedProvenanceId: base.mainOwnedProvenanceId,
    }));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        probe,
        ADDON,
        rig.appData,
        rig.seeded.path,
        rig.seeded.projectId,
        JSON.stringify(keys),
      ],
      { timeout: 30_000, killSignal: "SIGKILL" },
    );
    const { counts, matches } = JSON.parse(stdout) as {
      counts: { changes: number; stages: number };
      matches: {
        stageId: string;
        changeEntityId: string;
        payload: string;
        sceneId: string;
        status: string;
        content: string;
      }[][];
    };
    expect(counts).toEqual({ changes: 2, stages: 2 });
    const [uncommitted, ...committed] = matches;
    expect(uncommitted).toEqual([]);
    expect(committed).toHaveLength(2);
    for (const [index, { base }] of [first, second].entries()) {
      expect(committed[index]).toHaveLength(1);
      const [match] = committed[index];
      expect(match.stageId).toEqual(expect.any(String));
      expect(match).toMatchObject({
        changeEntityId: match.stageId,
        sceneId: base.sceneId,
        status: "proposed",
      });
      expect(JSON.parse(match.payload)).toMatchObject({
        stagingId: match.stageId,
        sceneId: base.sceneId,
        authorityEvidence: {
          validated: true,
          provenance: {
            executionId: base.executionId,
            toolCallId: base.toolCallId,
            chatMessageId: base.chatMessageId,
          },
        },
      });
      expect(JSON.parse(match.content)).toMatchObject({
        mode: "append",
        text: base.proposedContent,
      });
    }
    expect(committed[0][0].stageId).not.toBe(committed[1][0].stageId);
  });

  it.each(["ai-apply", "human"] as const)(
    "commits the scene body and acceptance together and refuses a second apply (%s)",
    async (origin) => {
      const rig = await startMain({
        proposedText: '日本語\n\\"'.repeat(10_000),
      });
      expect(rig.proposedText).toHaveLength(60_000);
      const { seeded, scene, readRows } = rig;
      const { base, grant } = await prepareProposal(
        rig,
        "atomic-apply-execution",
      );
      const { stagingId } = ok<{ stagingId: string }>(
        await rig.route("agent_propose_scene_body", {
          payload: { ...base, agentAuthorityCapability: grant.capability },
        }),
      );
      const readSceneAndStage = () =>
        readRows<{
          content: string;
          version: number;
          status: string;
        }>(
          `SELECT n.content, n.version, p.status,
              n.updated_at AS body_updated_at, p.updated_at AS stage_updated_at
         FROM tree_nodes n JOIN prose_staging p ON p.scene_id = n.id
        WHERE n.project_id = ? AND n.id = ? AND p.id = ?`,
          [seeded.projectId, scene.id, stagingId],
        );
      const readEvents = () =>
        readRows(
          "SELECT event_uid, op_type FROM change_events WHERE project_id = ? ORDER BY sequence",
          [seeded.projectId],
        );
      const readWrites = () =>
        readRows<{ feed: number; receipts: number }>(
          `SELECT (SELECT count(*) FROM narrative_change_transactions WHERE project_id = ?) AS feed,
              (SELECT count(*) FROM idempotency_requests WHERE project_id = ?) AS receipts`,
          [seeded.projectId, seeded.projectId],
        );
      const [before] = await readSceneAndStage();
      expect(before.status).toBe("proposed");
      const eventsBefore = await readEvents();
      const [writesBefore] = await readWrites();
      const text = base.proposedContent;
      // The inserted prose keeps its AI authorship mark whoever applies it.
      const marks = [{ type: "authorship", attrs: { source: "ai" } }];
      const contentJson = JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", marks, text }] },
        ],
      });
      expect(before.content).not.toBe(contentJson);
      const body = {
        projectId: seeded.projectId,
        sceneId: scene.id,
        requestId: "atomic-apply-request",
        eventUid: "atomic-apply-event",
        sessionId: base.sessionId,
        origin,
        baseVersion: before.version,
        updatedAt: new Date().toISOString(),
        contentJson,
        charCount: text.length,
        docContentSize: text.length + 2,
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
        includeSidecars: true,
      };
      const command = "agent_apply_prose_stage";
      const saved = ok<{ contentVersion: number }>(
        await rig.route(command, { payload: { stagingId, body } }),
      );
      expect(saved).toMatchObject({
        contentVersion: before.version + 1,
        dbTransactionCount: 1,
      });
      const applied = await readSceneAndStage();
      expect(applied).toMatchObject([
        {
          content: contentJson,
          version: saved.contentVersion,
          status: "accepted",
        },
      ]);
      const events = [
        ...eventsBefore,
        { event_uid: body.eventUid, op_type: "scene-body.save" },
        { event_uid: `${body.eventUid}:prose.accept`, op_type: "prose.accept" },
      ];
      expect(await readEvents()).toEqual(events);
      const writes = [
        { feed: writesBefore.feed + 1, receipts: writesBefore.receipts + 1 },
      ];
      expect(await readWrites()).toEqual(writes);
      expect(
        await readRows(
          "SELECT origin FROM narrative_change_transactions WHERE project_id = ? AND request_id = ?",
          [seeded.projectId, body.requestId],
        ),
      ).toEqual([{ origin }]);

      const rejected = await rig.route(command, {
        payload: {
          stagingId,
          body: {
            ...body,
            baseVersion: saved.contentVersion,
            requestId: "second-apply-request",
            eventUid: "second-apply-event",
          },
        },
      });
      expect(fail(rejected)).toContain(
        "staging entry is not in proposed status",
      );
      expect(await readSceneAndStage()).toEqual(applied);
      expect(await readEvents()).toEqual(events);
      expect(await readWrites()).toEqual(writes);
    },
  );

  it("reverts the scene body and proposal together without accepting renderer authority", async () => {
    const rig = await startMain();
    const { seeded, scene, readRows } = rig;
    const { base, grant } = await prepareProposal(
      rig,
      "atomic-revert-execution",
    );
    const { stagingId } = ok<{ stagingId: string }>(
      await rig.route("agent_propose_scene_body", {
        payload: { ...base, agentAuthorityCapability: grant.capability },
      }),
    );
    const readSceneAndStage = () =>
      readRows<{ content: string; version: number; status: string }>(
        `SELECT n.content, n.version, p.status
           FROM tree_nodes n JOIN prose_staging p ON p.scene_id = n.id
          WHERE n.project_id = ? AND n.id = ? AND p.id = ?`,
        [seeded.projectId, scene.id, stagingId],
      );
    const [before] = await readSceneAndStage();
    const text = base.proposedContent;
    const contentJson = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    expect(before.content).not.toBe(contentJson);
    const body = {
      projectId: seeded.projectId,
      sceneId: scene.id,
      requestId: "atomic-apply-before-revert-request",
      eventUid: "atomic-apply-before-revert-event",
      sessionId: base.sessionId,
      origin: "human",
      baseVersion: before.version,
      updatedAt: new Date().toISOString(),
      contentJson,
      charCount: text.length,
      docContentSize: text.length + 2,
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
    const { contentVersion } = ok<{ contentVersion: number }>(
      await rig.route("agent_apply_prose_stage", {
        payload: { stagingId, body },
      }),
    );
    const applied = [
      { content: contentJson, version: contentVersion, status: "accepted" },
    ];
    expect(await readSceneAndStage()).toEqual(applied);

    const command = "agent_revert_prose_stage";
    const revertBody = {
      ...body,
      requestId: "atomic-revert-request",
      eventUid: "atomic-revert-event",
      baseVersion: contentVersion,
      contentJson: before.content,
    };
    expect(
      fail(
        await rig.route(command, {
          payload: {
            stagingId,
            body: { ...revertBody, authoritySessionId: "renderer" },
          },
        }),
      ),
    ).toContain("authoritySessionId");
    expect(await readSceneAndStage()).toEqual(applied);

    const reverted = ok<{ contentVersion: number }>(
      await rig.route(command, { payload: { stagingId, body: revertBody } }),
    );
    expect(reverted.contentVersion).toBe(contentVersion + 1);
    expect(await readSceneAndStage()).toEqual([
      {
        content: before.content,
        version: reverted.contentVersion,
        status: "proposed",
      },
    ]);
    expect(
      await readRows(
        "SELECT value FROM project_settings WHERE project_id = ? AND key = ?",
        [seeded.projectId, `editor.deferredProse.${stagingId}`],
      ),
    ).toEqual([{ value: "1" }]);
    expect(
      await readRows(
        "SELECT op_type FROM change_events WHERE project_id = ? AND entity_id = ? AND op_type IN ('prose.accept', 'prose.revert') ORDER BY sequence",
        [seeded.projectId, stagingId],
      ),
    ).toEqual([{ op_type: "prose.accept" }, { op_type: "prose.revert" }]);
  });
});
