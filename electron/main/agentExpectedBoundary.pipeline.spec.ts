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
import type { AgentEventDeleteExpected } from "./agentApprovalProtectedTools.js";
import {
  agentAuthorityRequestId,
  agentToolInputDigest,
  prepareAgentAuthorityCapability,
  registerIpcRouter,
} from "./ipc.js";
import { createProfileEgressGate } from "./profileEgress.js";

// 試験の命令名は定数から渡す（既存の pipeline spec と同じ書き方）。
const AGENT_EVENT_CREATE = "agent_event_create";
const AGENT_EVENT_RELATION_ADD = "agent_event_relation_add";
const AGENT_EVENT_DELETE = "agent_event_delete";
type DeleteCommand = typeof AGENT_EVENT_DELETE | "event_delete";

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
  // 準備は dispatcher で行い、IPC.invoke は検査する削除にだけ使う。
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
  await seed(AGENT_EVENT_CREATE, "create-effect", {
    eventId: "effect-event",
    startTime: 1,
    title: "effect",
  });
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
  return { invoke, agentDelete };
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
