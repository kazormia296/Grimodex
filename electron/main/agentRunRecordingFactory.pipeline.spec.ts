import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
} from "../shared/agentRunLifecycleWire.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import {
  createNativeTurnPersistenceReader,
  createProductAgentRunRecording,
} from "./agentRunRecordingFactory.js";
import { registerIpcRouter } from "./ipc.js";
import { activateGateForTest } from "./profileActivation.test.support.js";
import { createProfileEgressGate } from "./profileEgress.js";
import type { ProductProfileEgressGate } from "./profileEgress.js";
import { parseWorkspaceLifecycleView } from "./workspaceLifecycleView.js";
import { classifyFromSnapshot } from "./workspaceSwitchOutcome.js";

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
vi.mock("./windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows.js")>()),
  getWindow: ipc.getWindow,
}));

type NativeBackendInstance = NapiBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      | "openWorkspace"
      | "dbExecute"
      | "seedSampleWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "getWorkspaceLifecycleView"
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

const fixtureAiPolicy =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';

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

/**
 * 実 Native と実 gate に、製品の組み立てを載せる。gate は
 * 組み立ての後に open の結果を観測する（renderer が `open_workspace` に渡した path で）。
 */
async function openProduct({ viaSymlink = false } = {}) {
  root = await mkdtemp(path.join(os.tmpdir(), "grimodex-agentrun-product-"));
  const appData = path.join(root, "app-data");
  await mkdir(appData);
  const native = new Backend(appData);
  backend = native;
  const { path: seededPath, projectId } = JSON.parse(
    await native.seedSampleWorkspace("ja", fixtureAiPolicy),
  ) as { path: string; projectId: string };
  // Native は symlink そのものを workspace として開かない（NOT_DIRECTORY）。実際に起きるのは、
  // 親の directory が symlink の path で開く形。
  let openedPath = seededPath;
  if (viaSymlink) {
    const parentLink = path.join(root, "parent-link");
    await symlink(path.dirname(seededPath), parentLink, "dir");
    openedPath = path.join(parentLink, path.basename(seededPath));
  }

  const gate = await createProfileEgressGate(native);
  const recording = createProductAgentRunRecording({
    backend: native,
    profile: gate as unknown as ProductProfileEgressGate,
    approvalRuns: { close: vi.fn(), closeSender: vi.fn(), closeAll: vi.fn() },
    // timer を持たせない（この試験は時計に依存しない）。
    heartbeatIntervalMs: 0,
  });
  const { legacyRunRecording } = recording;
  if (!legacyRunRecording.enabled)
    throw new Error("expected an open recording");
  const { lifecycle } = legacyRunRecording;
  if (!lifecycle?.switching) throw new Error("expected a lifecycle");
  const { recorder } = lifecycle;

  // 製品では `registerEventBus` が、実 Native の通知を gate へ流す（`workspace:opened` と
  // `workspace:lifecycle-state`）。open の Promise の結果は、その通知より先に届くことがある
  // （gate の `observeWorkspaceOpenResult` の注）。両方の順を試せるよう、通知は溜めておいて、
  // `bind` で gate へ流す。
  const pendingEvents: Array<[string, unknown]> = [];
  native.onEvent?.((channel: unknown, payloadJson: unknown) => {
    if (
      channel !== "workspace:opened" &&
      channel !== "workspace:lifecycle-state"
    )
      return;
    let payload: unknown = payloadJson;
    if (typeof payloadJson === "string") {
      try {
        payload = JSON.parse(payloadJson) as unknown;
      } catch {
        return;
      }
    }
    if (channel === "workspace:lifecycle-state") {
      try {
        payload = parseWorkspaceLifecycleView(payload);
      } catch {
        return;
      }
    }
    pendingEvents.push([channel, payload]);
  });
  const openResult = await native.openWorkspace(openedPath);
  expect(pendingEvents.map(([channel]) => channel)).toEqual([
    "workspace:lifecycle-state",
    "workspace:opened",
    "workspace:lifecycle-state",
  ]);
  const openedEvent = pendingEvents.find(
    ([channel]) => channel === "workspace:opened",
  )?.[1] as { path?: string } | undefined;
  /** gate に束縛を作る。`result-first` は renderer へ返す Promise が通知を追い越す順。 */
  const bind = (order: "result-first" | "events-first") => {
    const feed = () => {
      for (const [channel, payload] of pendingEvents)
        gate.observeBackendEvent?.(channel, payload);
    };
    if (order === "events-first") feed();
    gate.observeWorkspaceOpenResult?.(openResult, openedPath);
    if (order === "result-first") feed();
  };
  return {
    bind,
    openedEvent,
    native,
    gate,
    recording,
    recorder,
    lifecycle,
    switching: lifecycle.switching,
    openResult,
    openedPath,
    projectId,
  };
}

const ORDERS = ["result-first", "events-first"] as const;

describe("記録の製品の組み立て（実 Native・実 gate、DR 5-4b-2）", () => {
  it.each(ORDERS)(
    "workspaceMatches は、gate が Ready と証明するまで false で、open した path の文字列にだけ一致する（%s）",
    async (order) => {
      const { lifecycle, openedPath, openedEvent, bind } = await openProduct();

      expect(lifecycle.workspaceMatches(openedPath)).toBe(false);
      // Native の `workspace:opened` の path は、open に渡した path のまま。
      expect(openedEvent?.path).toBe(openedPath);
      bind(order);

      expect(lifecycle.workspaceMatches(openedPath)).toBe(true);
      expect(lifecycle.workspaceMatches(`${openedPath}-other`)).toBe(false);
      expect(lifecycle.workspaceMatches("")).toBe(false);
    },
  );

  it.each(ORDERS)(
    "親が symlink の path で開いた workspace は、開いた時の path に一致し、realpath の綴りには一致しない（%s）",
    async (order) => {
      const { lifecycle, openedPath, openedEvent, bind } = await openProduct({
        viaSymlink: true,
      });
      const real = await realpath(openedPath);
      expect(real).not.toBe(openedPath);
      // Native の通知も realpath にはせず、open に渡した path のまま届く。
      expect(openedEvent?.path).toBe(openedPath);
      bind(order);

      expect(lifecycle.workspaceMatches(openedPath)).toBe(true);
      expect(lifecycle.workspaceMatches(real)).toBe(false);
    },
  );

  it.each(ORDERS)(
    "切替の before の token は Native の束縛 token と同じ値域で、同じ束縛なら intact と分類される（%s）",
    async (order) => {
      const { native, switching, bind } = await openProduct();
      // gate が追いつく前は null。
      expect(switching.currentBindingToken()).toBeNull();
      bind(order);

      const view = JSON.parse(await native.getWorkspaceLifecycleView()) as {
        status: string;
        bindingToken: string;
      };
      expect(view.status).toBe("ready");
      const before = { bindingToken: switching.currentBindingToken() };
      expect(before.bindingToken).toBe(view.bindingToken);

      const snapshot = await switching.readLifecycleSnapshot();
      expect(snapshot).toMatchObject({
        status: "ready",
        bindingToken: view.bindingToken,
      });
      expect(classifyFromSnapshot(snapshot, before)).toBe("intact");
      // gate が追いつく前（null）の before は、同じ snapshot を retired に倒す（回を戻さない側）。
      expect(classifyFromSnapshot(snapshot, { bindingToken: null })).toBe(
        "retired",
      );
    },
  );

  it("実の AI 設定で開始の束縛を解き、agent_run_notify の start が recorded になる（別の path は記録しない）", async () => {
    const { native, gate, recording, lifecycle, openedPath, projectId, bind } =
      await openProduct();
    bind("result-first");
    const route = {
      projectId,
      operationId: "turn",
      expectedWorkspacePath: openedPath,
    };
    const start = {
      ...route,
      event: "start",
      chatSessionId: "chat",
      userMessageId: "user",
      assistantMessageId: "assistant",
      userMessage: "依頼",
      provider: "openrouter",
      model: "anthropic/claude-sonnet-5",
      w0: {
        userCreatedAt: "2026-12-06T03:00:00.000Z",
        assistantCreatedAt: "2026-12-06T03:00:00.001Z",
        turn: {
          activeSceneId: null,
          effectiveSceneId: null,
          mentionedSceneIds: [],
          mentionedCodexIds: [],
          commandInstruction: null,
        },
        limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    } satisfies AgentRunNotifyRequest;

    // 実 Native の AI 設定の形で、resolver が束縛を返す（旗を開けた時に全部 unrecorded にならない）。
    await expect(
      lifecycle.resolveStartBinding({ senderId: 7, request: start }),
    ).resolves.toMatchObject({
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-5",
      endpointHash: expect.any(String),
    });

    const sender = { id: 7, isDestroyed: () => false };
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
      gate,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      recording.legacyRunRecording,
    );
    const registration = ipc.handle.mock.calls.findLast(
      ([name]) => name === IPC.invoke,
    );
    if (!registration) throw new Error("grim:invoke was not registered");
    const [, invoke] = registration;
    await native.dbExecute(
      "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      ["chat", projectId, "Chat"],
      "run",
    );

    expect(
      await invoke({ sender }, AGENT_RUN_NOTIFY_COMMAND, {
        ...start,
        expectedWorkspacePath: `${openedPath}-other`,
      }),
    ).toEqual({ ok: true, value: { status: "unrecorded" } });
    expect(await invoke({ sender }, AGENT_RUN_NOTIFY_COMMAND, start)).toEqual({
      ok: true,
      value: { status: "recorded" },
    });
  });

  it("製品の組み立ての記録器で、実 Native に Run を記録でき、profile 中断が profile_switched で残る", async () => {
    const { native, gate, recorder, openResult, openedPath, projectId } =
      await openProduct();
    gate.observeWorkspaceOpenResult?.(openResult, openedPath);
    await native.dbExecute(
      "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      ["chat", projectId, "Chat"],
      "run",
    );
    const started = await recorder.start({
      senderId: 7,
      projectId,
      chatSessionId: "chat",
      operationId: "turn",
      route: "legacy",
      userMessageId: "user",
      assistantMessageId: "assistant",
      providerId: "provider",
      modelId: "model",
      endpointHash: "endpoint-hash",
    });
    if (started.kind !== "recorded") throw new Error("expected a recorded Run");

    // gate の有効化の stage 3 が、登録された参加者を呼ぶ（確定は対象外なので、有効化自体は
    // 閉じる側に倒れてよい）。その時の gate の警告は、この試験の出力に出さない
    // （electron-native の wrapper 試験は出力の中の失敗の語を禁じる）。
    const gateLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await activateGateForTest(gate).catch(() => undefined);
      expect(gateLog).toHaveBeenCalledWith(
        expect.stringContaining("D2a profile activation"),
      );
    } finally {
      gateLog.mockRestore();
    }
    const { rows } = JSON.parse(
      await native.dbExecute(
        "SELECT status, interrupt_reason FROM agent_runs WHERE run_id = ?",
        [started.runId],
        "all",
      ),
    ) as { rows: { status: string; interrupt_reason: string }[] };
    expect(rows).toEqual([
      { status: "interrupted", interrupt_reason: "profile_switched" },
    ]);
  });
});

describe("Native の保存の読み（createNativeTurnPersistenceReader）", () => {
  it("user・assistant の保存の有無を、本文と metadata の条件どおりに返す", async () => {
    const { native, projectId } = await openProduct();
    await native.dbExecute(
      "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      ["chat", projectId, "Chat"],
      "run",
    );
    const read = createNativeTurnPersistenceReader(native);
    const key = (assistantMessageId: string) => ({
      projectId,
      chatSessionId: "chat",
      userMessageId: "user",
      assistantMessageId,
    });
    const insert = (
      id: string,
      role: "user" | "assistant",
      content: string,
      metadata: string | null,
    ) =>
      native.dbExecute(
        "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES (?, ?, ?, ?, ?)",
        [id, "chat", role, content, metadata],
        "run",
      );

    await expect(read(key("a-none"))).resolves.toEqual({
      userMessageComplete: false,
      assistantMessageComplete: false,
    });
    await insert("user", "user", "依頼", null);
    await insert("a-blank", "assistant", "", null);
    await insert("a-meta", "assistant", "", '{"stopped":true}');
    await insert("a-text", "assistant", "本文", null);

    // 本文も metadata も無い行は、保存済みとは数えない。
    await expect(read(key("a-blank"))).resolves.toEqual({
      userMessageComplete: true,
      assistantMessageComplete: false,
    });
    // 本文なしでも metadata のある行（満了の印）は、保存済みと数える。
    await expect(read(key("a-meta"))).resolves.toEqual({
      userMessageComplete: true,
      assistantMessageComplete: true,
    });
    await expect(read(key("a-text"))).resolves.toEqual({
      userMessageComplete: true,
      assistantMessageComplete: true,
    });
  });
});
