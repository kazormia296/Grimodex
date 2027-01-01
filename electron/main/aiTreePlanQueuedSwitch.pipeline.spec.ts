// @vitest-environment happy-dom
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { IPC, type NapiBackendLike } from "../shared/ipcContract.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const PLAN_COMMAND = "ai_tree_plan_apply";
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  userData: "",
  queued: [] as string[],
  received: [] as string[],
  // 構成案を Main の手前で止める。
  bridge: { arrived: false, open: Promise.resolve() },
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => mocks.userData,
    getGPUFeatureStatus: () => ({}),
    isPackaged: false,
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === IPC.invoke && args[0] === PLAN_COMMAND) {
        mocks.bridge.arrived = true;
        await mocks.bridge.open;
      }
      return dispatchToMain(channel, ...args);
    },
    on: vi.fn(),
    send: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) =>
      vi.stubGlobal(name, value),
  },
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

// 列は本物を使い、入った命令の名前だけを控える。
vi.mock("@/lib/ipcQueue", async (importOriginal) => {
  const actual = await importOriginal<RendererModules["@/lib/ipcQueue"]>();
  return {
    ...actual,
    enqueueIpc: (...args: Parameters<typeof actual.enqueueIpc>) => {
      mocks.queued.push(args[0]);
      return actual.enqueueIpc(...args);
    },
  };
});

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

interface RendererModules {
  "@/lib/ipcQueue": {
    enqueueIpc(
      cmd: string,
      run: () => Promise<unknown>,
      timeoutMs: number | null,
      ...rest: unknown[]
    ): Promise<unknown>;
  };
  "@/features/workspace/store": {
    useWorkspaceStore: {
      getState(): { openWorkspace(path: string): Promise<string> };
    };
  };
  "@/features/project/api": {
    updateProject(id: string, data: { aiPolicy: string }): Promise<unknown>;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      getState(): { reloadTreeOrThrow(projectId: string): Promise<void> };
    };
  };
  "@/features/agent-writes/tree": {
    agentApplyTreePlan(
      plan: { kind: string; ops: unknown[] },
      authority: Record<string, unknown>,
    ): Promise<{ createdIds: string[] }>;
  };
  "@/lib/quiescenceProviders": {
    registerQuiescenceProvider(provider: {
      id: string;
      stage: "ai-executions";
      flush: () => Promise<void>;
    }): () => void;
  };
}

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
// ipcQueue.ts の MAX_CONCURRENT。
const SLOTS = 4;
let root = "";
let source = "";
let copy = "";
let backend: Backend | undefined;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  if (channel === IPC.invoke) mocks.received.push(String(args[0]));
  return handler({ sender: mocks.sender }, ...args);
}

async function open(workspace: string): Promise<void> {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
    "opened",
  );
}

// Native が開いている file を同じプロセスで開閉しないよう、別のプロセスで読む。
async function titles(workspace: string): Promise<string[]> {
  const db = await openSqliteInChildProcess(
    path.join(workspace, "grimodex.db"),
  );
  try {
    const rows = (await db
      .prepare("SELECT title FROM tree_nodes WHERE project_id = ?")
      .all(PROJECT)) as { title: string }[];
    return rows.map((row) => row.title).sort();
  } finally {
    await db.close();
  }
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  onTestFinished(() => open());
  return { opened, open };
}

/** 列の枠を埋めてから、許可の付いた構成案を列に入れる。 */
async function queuePlan(
  title: string,
  turnGuard?: { shouldAbort(): boolean; assertCurrent(): void },
) {
  const { enqueueIpc } = await renderer("@/lib/ipcQueue");
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const { agentApplyTreePlan } = await renderer("@/features/agent-writes/tree");
  const { agentAuthorityRequestId, issueAgentAuthorityCapabilitiesForSender } =
    await import("./ipc.js");
  await useTreeStore.getState().reloadTreeOrThrow(PROJECT);

  const call = {
    toolName: "apply_ai_tree_plan",
    projectId: PROJECT,
    executionId: `execution-${title}`,
    toolCallId: `call-${title}`,
  };
  const ops = [
    {
      op: "create",
      tempId: "tmp:scene",
      parentRef: null,
      nodeType: "scene",
      title,
    },
  ];
  const plan = { kind: "scaffold", ops };
  const issued = (await issueAgentAuthorityCapabilitiesForSender(
    mocks.sender.id,
    {
      model: "test-model",
      chatMessageId: `message-${title}`,
      auditContext: {
        pathId: "chat_agent_main",
        projectId: PROJECT,
        executionId: call.executionId,
      },
    },
    {
      blocks: [
        {
          type: "tool_use",
          id: call.toolCallId,
          name: call.toolName,
          input: plan,
        },
      ],
    },
    backend!,
  )) as {
    agentAuthorityCapabilities?: Record<string, Record<string, string>>;
  };
  const grant = issued.agentAuthorityCapabilities?.[call.toolCallId];
  expect(grant).toBeDefined();

  const slots = gate();
  const holders = Array.from({ length: SLOTS }, () =>
    enqueueIpc("test_slot", () => slots.opened, null),
  );
  mocks.queued.length = 0;
  mocks.received.length = 0;
  mocks.bridge = { arrived: false, open: Promise.resolve() };
  const applied = agentApplyTreePlan(plan, {
    ...(turnGuard && { turnGuard }),
    model: "test-model",
    requestId: agentAuthorityRequestId(call),
    toolCallId: call.toolCallId,
    agentAuthorityCapability: grant!.capability,
    executionId: grant!.executionId,
    chatMessageId: grant!.chatMessageId,
    mainOwnedProvenanceId: grant!.mainOwnedProvenanceId,
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error: String(error) }),
  );
  await vi.waitFor(() => expect(mocks.queued).toContain(PLAN_COMMAND), {
    timeout: 8_000,
  });
  expect(mocks.received).not.toContain(PLAN_COMMAND);
  return {
    applied,
    release: async () => {
      slots.open();
      await Promise.all(holders);
    },
  };
}

beforeAll(async () => {
  // CI の変更範囲の試験が相対の読み込みを拾わないよう、path を組み立てる。
  const addon = path.resolve(
    __dirname,
    "..",
    "native",
    "grimodex-node",
    "grimodex-node.node",
  );
  const { Backend: NativeBackend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => Backend;
  };
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-plan-switch-")),
  );
  source = path.join(root, "source");
  copy = path.join(root, "copy");
  mocks.userData = path.join(root, "app-data");
  mkdirSync(mocks.userData);
  backend = new NativeBackend(mocks.userData);

  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(
    backend,
    {} as never,
    undefined,
    undefined,
    { active: false } as never,
    gate,
  );
  await import("../preload/index.js");

  // 閉じた作業場を複製し、作品の ID が同じ別の作業場を作る。
  await open(source);
  const { updateProject } = await renderer("@/features/project/api");
  await updateProject(PROJECT, {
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
  });
  await open(path.join(root, "scratch"));
  cpSync(source, copy, { recursive: true });
});

afterAll(async () => {
  try {
    if (backend) {
      const result = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      expect(result.status).toBe("closed");
    }
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

/** 複製への切り替えを始め、静止が回の停止の段に入るまで待つ。 */
async function startSwitch(onQuiesce = () => {}) {
  const { registerQuiescenceProvider } = await renderer(
    "@/lib/quiescenceProviders",
  );
  const quiescing = vi.fn(async () => onQuiesce());
  onTestFinished(
    registerQuiescenceProvider({
      id: "plan-switch-test",
      stage: "ai-executions",
      flush: quiescing,
    }),
  );
  const switched = open(copy);
  switched.catch(() => {});
  await vi.waitFor(() => expect(quiescing).toHaveBeenCalled(), {
    timeout: 8_000,
  });
  return { switched };
}

it("停止判定を付けた構成案は、列で待つ間に切り替えで回が止まれば送らない", async () => {
  await open(source);
  const before = await titles(source);
  let stopped = false;
  const plan = await queuePlan("停止", {
    shouldAbort: () => stopped,
    assertCurrent: () => {
      if (stopped) throw new Error("turn stopped");
    },
  });

  const { switched } = await startSwitch(() => {
    stopped = true;
  });
  await plan.release();
  await switched;

  expect(await plan.applied).toEqual({ error: "Error: turn stopped" });
  expect(mocks.received).toContain("open_workspace");
  expect(mocks.received).not.toContain(PLAN_COMMAND);
  expect(await titles(source)).toEqual(before);
  expect(await titles(copy)).toEqual(before);
}, 60_000);

it("停止判定の無い構成案は、作業場の切り替えの前に元の作業場へ入る", async () => {
  await open(source);
  const before = await titles(source);
  const plan = await queuePlan("切り替え");
  const bridge = gate();
  mocks.bridge.open = bridge.opened;

  const { switched } = await startSwitch();
  await plan.release();
  await vi.waitFor(() => expect(mocks.bridge.arrived).toBe(true), {
    timeout: 8_000,
  });
  // 構成案が済むまで、切り替えの命令は列にも入らない。
  await expect(
    vi.waitUntil(() => mocks.queued.includes("open_workspace"), {
      timeout: 1_000,
    }),
  ).rejects.toThrow("Timed out");
  bridge.open();
  await switched;

  expect(await plan.applied).toMatchObject({
    value: { createdIds: [expect.any(String)] },
  });
  expect(
    mocks.received.filter((cmd) =>
      [PLAN_COMMAND, "open_workspace"].includes(cmd),
    ),
  ).toEqual([PLAN_COMMAND, "open_workspace"]);
  expect(await titles(source)).toEqual([...before, "切り替え"].sort());
  expect(await titles(copy)).toEqual(before);
}, 60_000);

// backend を閉じるので、最後に置く。
it("Native が作業場を閉じた後に列から出た構成案は、どの作業場にも入らない", async () => {
  await open(source);
  const before = await titles(source);
  const plan = await queuePlan("終了");

  const closed = JSON.parse(await backend!.shutdownWorkspaceLifecycle());
  expect(closed.status).toBe("closed");
  await plan.release();

  expect(await plan.applied).toEqual({
    error: "workspace lifecycle is closed",
  });
  expect(mocks.received).toContain(PLAN_COMMAND);
  expect(await titles(source)).toEqual(before);
  expect(await titles(copy)).not.toContain("終了");
}, 60_000);
