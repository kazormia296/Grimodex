/**
 * 範囲外の経路:
 * - ai_tree_dialog_apply は利用者が画面で確認して適用する直接編集で、AI の権限や
 *   main の承認を経由しない。expected は Native に届くが、ApplyAiTreePlanPayload
 *   (src-tauri/crates/grimodex-db/src/domain_writes.rs:4852) に欄がなく無視される。
 * - tree_node_patch は利用者による木の編集で、AI の承認経路ではない。Native が
 *   画面の expectedFields を読むのは、編集の楽観的な競合検査に必要な動作。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import {
  bindCanonicalAuthorityContext,
  dispatchInvoke,
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { AGENT_APPROVAL_CAPABILITY_TTL_MS } from "./agentApprovalExchange.js";
import type {
  AgentApprovalExpected,
  AgentEventDeleteExpected,
} from "./agentApprovalProtectedTools.js";
import {
  agentAuthorityRequestId,
  agentToolInputDigest,
  prepareAgentAuthorityCapability,
  registerIpcRouter,
} from "./ipc.js";
import { createProfileEgressGate } from "./profileEgress.js";

// 試験の命令名は定数から渡す（既存の pipeline spec と同じ書き方）。
const AGENT_EVENT_CREATE = "agent_event_create";
const AGENT_EVENT_UPDATE = "agent_event_update";
const AGENT_SCENE_EVENT_LINK = "agent_scene_event_link";
const AGENT_EVENT_RELATION_ADD = "agent_event_relation_add";
const AGENT_EVENT_DELETE = "agent_event_delete";
type DeleteCommand = typeof AGENT_EVENT_DELETE | "event_delete";

interface ApprovedWrite {
  toolName: "stamp_scene_event" | "add_event_relation";
  cmd: typeof AGENT_SCENE_EVENT_LINK | typeof AGENT_EVENT_RELATION_ADD;
  writer: "agentSceneEventLink" | "agentEventRelationAdd";
  modelInput: Record<string, string>;
  approved: AgentApprovalExpected;
  current: (eventVersion: number) => Record<string, unknown>;
}

type Invoke = (event: unknown, cmd: string, args: unknown) => Promise<Envelope>;
const mocks = vi.hoisted(() => ({ handlers: new Map<string, Invoke>() }));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => process.cwd(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: Invoke) => {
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

interface NativeBackend extends NapiBackendLike {
  eventCreate(payload: unknown): Promise<string>;
  eventDelete(payload: unknown): Promise<string>;
  shutdownWorkspaceLifecycle(): Promise<string>;
}

const { Backend } = createRequire(import.meta.url)(
  "../native/grimodex-node/grimodex-node.node",
) as { Backend: new (appData: string) => NativeBackend };

function valueOf(result: Envelope) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const eventId = "target-event";
const rendererExpected = {
  participants: [],
  sceneLinks: [],
  effectEventIds: ["renderer-event"],
  causeEventIds: [],
};

async function fixture(senderId: number) {
  const root = mkdtempSync(path.join(process.cwd(), ".agent-expected-"));
  let native: NativeBackend | undefined;
  onTestFinished(async () => {
    mocks.handlers.clear();
    vi.restoreAllMocks();
    try {
      if (native) {
        const result = JSON.parse(await native.shutdownWorkspaceLifecycle());
        expect(result.status).toBe("closed");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const backend = (native = new Backend(root));
  const gate = await createProfileEgressGate(backend);
  // 準備は dispatcher で行い、IPC.invoke は検査する削除と手動の作成にだけ使う。
  const setup = async (cmd: string, args: Record<string, unknown>) =>
    valueOf(await dispatchInvoke(cmd, args, { backend, shell: {} }));
  const seeded = (await setup("seed_sample_workspace", {
    language: "ja",
    aiPolicy: JSON.stringify({
      preset: "full",
      toggles: {
        chat: true,
        bodyWrite: true,
        analysis: true,
        structureWrite: true,
        knowledgeWrite: true,
      },
    }),
  })) as { path: string; projectId: string };
  const opened = await setup("open_workspace", { path: seeded.path });
  gate.observeWorkspaceOpenResult?.(opened, seeded.path);
  const { projectId } = seeded;
  const seed = (
    cmd: string,
    requestId: string,
    fields: Record<string, unknown>,
  ) =>
    setup(cmd, {
      payload: bindCanonicalAuthorityContext(
        {
          projectId,
          requestId,
          sessionId: "seed-session",
          executionId: "seed-execution",
          mainOwnedProvenanceId: requestId,
          surface: "in-app-agent",
          ...fields,
        },
        "interactive-agent-command",
      ),
    });
  const { version } = (await seed(AGENT_EVENT_CREATE, "create-target", {
    eventId,
    startTime: 0,
    title: "target",
  })) as { version: number };
  const { version: neighborVersion } = (await seed(
    AGENT_EVENT_CREATE,
    "create-effect",
    { eventId: "effect-event", startTime: 1, title: "effect" },
  )) as { version: number };
  await seed(AGENT_EVENT_RELATION_ADD, "link-events", {
    causeEventId: eventId,
    effectEventId: "effect-event",
  });

  registerIpcRouter(backend, {}, undefined, undefined, { active: false }, gate);
  const sender = { id: senderId, isDestroyed: () => false, once: vi.fn() };
  async function invoke(cmd: DeleteCommand, fields: Record<string, unknown>) {
    const handler = mocks.handlers.get(IPC.invoke);
    if (!handler) throw new Error("IPC.invoke");
    const spy = vi.spyOn(
      backend,
      cmd === "event_delete" ? "eventDelete" : "agentEventDelete",
    );
    const payload = {
      projectId,
      eventId,
      sessionId: "writer-session",
      baseVersion: version,
      expected: structuredClone(rendererExpected),
      ...fields,
    };
    const result = await handler({ sender }, cmd, { payload });
    expect(spy, result.ok ? cmd : result.error).toHaveBeenCalledTimes(1);
    const bound = spy.mock.calls[0]![0] as Record<string, unknown>;
    expect(bound).toMatchObject({
      eventId,
      authoritySessionId: expect.any(String),
    });
    expect(result).toMatchObject({ ok: true });
    return bound;
  }
  function agentDelete(expected?: AgentEventDeleteExpected) {
    const input = {
      senderId,
      projectId,
      toolName: "delete_event",
      toolCallId: "delete-call",
      executionId: "delete-execution",
      chatMessageId: "delete-message",
      model: null,
      modelInput: { eventId },
    };
    const canonicalInputDigest = agentToolInputDigest(
      input.toolName,
      input.modelInput,
    );
    if (!canonicalInputDigest) throw new Error("delete_event input");
    const prepared = prepareAgentAuthorityCapability({
      ...input,
      canonicalInputDigest,
      ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
      ...(expected && {
        origin: "approval-exchange",
        approvedTarget: { baseVersions: [{ id: eventId, version }], expected },
        stillApproved: () => true,
      }),
    });
    if (!prepared) throw new Error("delete_event capability");
    onTestFinished(prepared.revoke);
    prepared.activate();
    const { grant } = prepared;
    return invoke(AGENT_EVENT_DELETE, {
      origin: "ai-apply",
      requestId: agentAuthorityRequestId(input),
      toolCallId: input.toolCallId,
      chatMessageId: grant.chatMessageId,
      executionId: grant.executionId,
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      agentAuthorityCapability: grant.capability,
    });
  }
  // uiCreateEvent が送る形（event_create、commandFamily renderer）で手動の作成を router に通す。
  // 権限の欄は renderer の createCanonicalWriteContext("human") と同じ値で、authoritySessionId は送らない。
  async function manualCreate(eventId: string) {
    const handler = mocks.handlers.get(IPC.invoke);
    if (!handler) throw new Error("IPC.invoke");
    const spy = vi.spyOn(backend, "eventCreate");
    const requestId = `manual-${eventId}`;
    const payload = {
      projectId,
      sessionId: "writer-session",
      surface: "manual",
      requestId,
      eventId,
      title: "手動の出来事",
      note: null,
      detail: null,
      primaryCodexId: null,
      laneGroup: null,
      locationCodexId: null,
      startTime: 2,
      endTime: null,
      startMinute: null,
      endMinute: null,
      startGranularity: "day",
      precision: "exact",
      kind: "generic",
      secret: false,
      revealSceneId: null,
      participantCodexIds: [],
      sceneIds: [],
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
      writerSessionId: "writer-session",
      eventUid: requestId,
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
    };
    const result = await handler({ sender }, "event_create", { payload });
    expect(
      spy,
      result.ok ? "event_create" : result.error,
    ).toHaveBeenCalledTimes(1);
    const bound = spy.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("authoritySessionId");
    expect(bound).toMatchObject({
      eventId,
      authorityRoute: "human-direct",
      authoritySessionId: expect.any(String),
    });
    expect(result).toMatchObject({ ok: true });
  }
  async function query(sql: string, params: unknown[]) {
    return setup("db_execute", { sql, params, method: "all" }) as Promise<{
      rows: Array<Record<string, unknown>>;
    }>;
  }
  return { invoke, agentDelete, manualCreate, query };

  const readRows = async <T>(sql: string, params: unknown[]) =>
    (JSON.parse(await backend.dbExecute(sql, params, "all")) as { rows: T[] })
      .rows;
  const counts = () =>
    readRows<Record<string, number>>(
      `SELECT (SELECT COUNT(*) FROM scene_events WHERE event_id = ?1) AS links,
              (SELECT COUNT(*) FROM event_relations WHERE effect_event_id = ?1) AS relations,
              (SELECT COUNT(*) FROM change_events WHERE project_id = ?2) AS changes,
              (SELECT COUNT(*) FROM undo_journal WHERE project_id = ?2) AS journals`,
      [eventId, projectId],
    );
  async function expectStaleWriteRejected(write: ApprovedWrite) {
    const input = {
      senderId,
      projectId,
      toolName: write.toolName,
      toolCallId: "write-call",
      executionId: "write-execution",
      chatMessageId: "write-message",
      model: null,
      modelInput: write.modelInput,
    };
    const canonicalInputDigest = agentToolInputDigest(
      input.toolName,
      input.modelInput,
    );
    if (!canonicalInputDigest) throw new Error(`${write.toolName} input`);
    const prepared = prepareAgentAuthorityCapability({
      ...input,
      canonicalInputDigest,
      ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
      origin: "approval-exchange",
      approvedTarget: { baseVersions: null, expected: write.approved },
      stillApproved: () => true,
    });
    if (!prepared) throw new Error(`${write.toolName} capability`);
    onTestFinished(prepared.revoke);
    prepared.activate();
    const { grant } = prepared;

    // 許可を有効にした後に、対象の出来事の版を進める。
    const updated = (await seed(AGENT_EVENT_UPDATE, "update-target", {
      eventId,
      baseVersion: version,
      title: "target updated",
    })) as { version: number };
    expect(updated.version).toBeGreaterThan(version);
    const before = await counts();
    expect(before).toMatchObject([{ links: 0, relations: 0 }]);

    const handler = mocks.handlers.get(IPC.invoke);
    if (!handler) throw new Error("IPC.invoke");
    const spy = vi.spyOn(backend, write.writer);
    const result = await handler({ sender }, write.cmd, {
      payload: {
        ...write.modelInput,
        projectId,
        sessionId: "writer-session",
        expected: write.current(updated.version),
        origin: "ai-apply",
        requestId: agentAuthorityRequestId(input),
        toolCallId: input.toolCallId,
        chatMessageId: grant.chatMessageId,
        executionId: grant.executionId,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        agentAuthorityCapability: grant.capability,
      },
    });

    expect(spy, result.ok ? write.cmd : result.error).toHaveBeenCalledTimes(1);
    const bound = spy.mock.calls[0]![0] as Record<string, unknown>;
    const { kind: _kind, ...approvedSnapshot } = write.approved;
    expect(bound.expected).toStrictEqual(approvedSnapshot);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("version conflict"),
    });
    expect(await counts()).toEqual(before);
  }
  return {
    invoke,
    agentDelete,
    expectStaleWriteRejected,
    readRows,
    projectId,
    version,
    neighborVersion,
  };
}

it("交換由来でない呼び出しは画面の期待状態を Native に渡さない", async () => {
  const { agentDelete } = await fixture(1);
  expect(await agentDelete()).not.toHaveProperty("expected");
});

it("画面からの event_delete は画面の期待状態を Native に渡さない", async () => {
  const { invoke } = await fixture(2);
  const bound = await invoke("event_delete", {
    origin: "human",
    surface: "manual",
    requestId: "manual-delete",
  });
  expect(bound).not.toHaveProperty("expected");
});

it("交換由来の呼び出しは main の承認対象から kind を除いた期待状態を Native に渡す", async () => {
  const { agentDelete } = await fixture(3);
  const snapshot = {
    participants: [],
    sceneLinks: [],
    effectEventIds: ["effect-event"],
    causeEventIds: [],
  };
  const bound = await agentDelete({ kind: "delete_event", ...snapshot });
  expect(bound.expected).toStrictEqual(snapshot);
  expect(bound.expected).not.toHaveProperty("kind");
  expect(bound.expected).not.toEqual(rendererExpected);
});

it("手動の作成は router を通り、main が束ねた authority を Native に渡して出来事を 1 件保存する", async () => {
  const { manualCreate, query } = await fixture(4);
  await manualCreate("manual-event");
  const { rows } = await query("SELECT id, title FROM events WHERE id = ?", [
    "manual-event",
  ]);
  expect(rows).toStrictEqual([{ id: "manual-event", title: "手動の出来事" }]);
});

it("交換由来の紐付けは、承認の後に出来事の版が進んでいれば Native が受け付けない", async () => {
  const { expectStaleWriteRejected, readRows, projectId, version } =
    await fixture(4);
  const [scene] = await readRows<{ id: string }>(
    "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
    [projectId],
  );
  if (!scene) throw new Error("sample scene");
  await expectStaleWriteRejected({
    toolName: "stamp_scene_event",
    cmd: AGENT_SCENE_EVENT_LINK,
    writer: "agentSceneEventLink",
    modelInput: { sceneId: scene.id, eventId },
    approved: {
      kind: "scene_event_link",
      linkIncarnation: null,
      eventVersion: version,
    },
    current: (eventVersion) => ({ linkIncarnation: null, eventVersion }),
  });
});

it("交換由来の関係の追加は、承認の後に出来事の版が進んでいれば Native が受け付けない", async () => {
  const { expectStaleWriteRejected, version, neighborVersion } =
    await fixture(5);
  await expectStaleWriteRejected({
    toolName: "add_event_relation",
    cmd: AGENT_EVENT_RELATION_ADD,
    writer: "agentEventRelationAdd",
    modelInput: { causeEventId: "effect-event", effectEventId: eventId },
    approved: {
      kind: "event_relation",
      related: false,
      causeVersion: neighborVersion,
      effectVersion: version,
    },
    current: (effectVersion) => ({
      related: false,
      causeVersion: neighborVersion,
      effectVersion,
    }),
  });
});
