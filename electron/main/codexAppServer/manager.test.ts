import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import path from "node:path";

import type {
  CodexAppEffectiveRequestReceipt,
  CodexRuntimeThreadBinding,
  JsonRpcId,
  StartCodexAppTurnPayload,
} from "../../shared/codexAppProtocol.js";
import {
  createCodexAppServerManager as createManager,
  type CodexAppServerManagerOptions,
} from "./manager.js";
import type {
  AdvanceHistoryRevisionRequest,
  RuntimeThreadBindingStore,
} from "./threadBindingStore.js";
import { CodexAppServerTerminationUnconfirmedError } from "./process.js";
import { authIdentity, readAuthIdentity } from "./authIdentity.js";

vi.mock("./authIdentity.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./authIdentity.js")>();
  return { ...original, readAuthIdentity: vi.fn(original.readAuthIdentity) };
});

// 判定（checkCodexAppChat）の await の最中に、中止・workspace の切り替え・dispose を起こす口。
// arm した回数目の判定で run を走らせ、判定は通す（null）。それ以外は本物の判定を使う。
const judgmentProbe = vi.hoisted(() => ({
  nth: 0,
  seen: 0,
  run: null as null | (() => Promise<void>),
}));

vi.mock("../codexChatLaunch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../codexChatLaunch.js")>();
  return {
    ...actual,
    checkCodexAppChat: vi.fn<typeof actual.checkCodexAppChat>(
      async (...args) => {
        judgmentProbe.seen += 1;
        if (judgmentProbe.run && judgmentProbe.seen === judgmentProbe.nth) {
          await judgmentProbe.run();
          return null;
        }
        return actual.checkCodexAppChat(...args);
      },
    ),
  };
});

const TEST_WORKSPACE = process.cwd();
let home: { chatLaunchBaseDir: string; sourceCodexHomeDir: string };

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), "grimodex-codex-manager-"));
  home = {
    chatLaunchBaseDir: root,
    sourceCodexHomeDir: path.join(root, "source"),
  };
  mkdirSync(home.sourceCodexHomeDir);
  writeAuth();
  return () => rmSync(root, { recursive: true, force: true });
});

function createCodexAppServerManager(
  options: Omit<CodexAppServerManagerOptions, "chatLaunchBaseDir">,
) {
  return createManager({ ...home, ...options });
}

class FakeProcess {
  readonly writes: Array<Record<string, unknown>> = [];
  startCalls = 0;
  disposeCalls = 0;
  closeCalls = 0;
  emitTurnStartedBeforeResponse = false;
  deferTurnStartResponse = false;
  deferThreadStartResponse = false;
  resumeThreadIdOverride: string | null = null;
  rejectResume = false;
  turnResponseIdOverride: string | null = null;
  earlyTurnStartedIdOverride: string | null = null;
  turnStartError: string | null = null;
  onMcpError?: () => void;
  modelPages: Array<{
    cursor: string | null;
    response: Record<string, unknown>;
  }> | null = null;
  private readonly deferredTurnStartResponses: Array<() => void> = [];
  private readonly deferredThreadStartResponses: Array<() => void> = [];
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly closeListeners = new Set<(cause?: Error) => void>();
  private readonly errorListeners = new Set<(cause: Error) => void>();
  private threadNumber = 0;
  private turnNumber = 0;
  constructor(
    private readonly threadStartConfigError: boolean | string = false,
  ) {}

  #identity: string | null = null;
  matchesAuth(identity: string): boolean {
    return this.#identity === identity;
  }
  async start(): Promise<void> {
    this.startCalls += 1;
    this.#identity = await readAuthIdentity(home.sourceCodexHomeDir);
  }
  async dispose(): Promise<void> {
    this.disposeCalls += 1;
  }
  close(): void {
    this.closeCalls += 1;
  }

  write(line: string): void {
    const request = JSON.parse(line) as Record<string, unknown>;
    this.writes.push(request);
    if (!Object.hasOwn(request, "id")) return;
    const id = request.id as JsonRpcId;
    const method = request.method;
    let result: unknown = {};
    if (method === "initialize") {
      result = { userAgent: "fake-codex/1" };
    } else if (method === "model/list") {
      const params = request.params as Record<string, unknown> | undefined;
      const cursor = typeof params?.cursor === "string" ? params.cursor : null;
      result = this.modelPages?.find((page) => page.cursor === cursor)
        ?.response ?? { data: [{ id: "gpt-fake", displayName: "Fake GPT" }] };
    } else if (method === "thread/start") {
      const params = request.params as Record<string, unknown>;
      const config = params.config as Record<string, unknown> | undefined;
      if (
        this.threadStartConfigError &&
        config &&
        Object.hasOwn(config, "mcp_servers")
      ) {
        queueMicrotask(() => {
          this.onMcpError?.();
          this.emitData(
            JSON.stringify({
              id,
              error: {
                code: -32602,
                message:
                  typeof this.threadStartConfigError === "string"
                    ? this.threadStartConfigError
                    : "unknown config mcp_servers",
              },
            }) + "\n",
          );
        });
        return;
      }
      this.threadNumber += 1;
      result = { thread: { id: `thread-${this.threadNumber}` } };
    } else if (method === "thread/resume") {
      if (this.rejectResume) {
        const error = { code: -32000, message: "thread unavailable" };
        queueMicrotask(() =>
          this.emitData(JSON.stringify({ id, error }) + "\n"),
        );
        return;
      }
      result = {
        thread: {
          id:
            this.resumeThreadIdOverride ??
            (request.params as Record<string, unknown>).threadId,
        },
      };
    } else if (method === "turn/start") {
      this.turnNumber += 1;
      const turnId = this.turnResponseIdOverride ?? `turn-${this.turnNumber}`;
      result = { turn: { id: turnId } };
      if (this.emitTurnStartedBeforeResponse) {
        const params = request.params as Record<string, unknown>;
        const startedTurnId = this.earlyTurnStartedIdOverride ?? turnId;
        this.emitData(
          JSON.stringify({
            method: "turn/started",
            params: {
              threadId: params.threadId,
              turn: { id: startedTurnId, status: "inProgress", items: [] },
            },
          }) + "\n",
        );
      }
      if (this.turnStartError) {
        queueMicrotask(() => {
          this.emitData(
            JSON.stringify({
              id,
              error: { code: -32000, message: this.turnStartError },
            }) + "\n",
          );
        });
        return;
      }
    }
    const respond = () => this.emitData(JSON.stringify({ id, result }) + "\n");
    if (method === "thread/start" && this.deferThreadStartResponse) {
      this.deferredThreadStartResponses.push(respond);
    } else if (method === "turn/start" && this.deferTurnStartResponse) {
      this.deferredTurnStartResponses.push(respond);
    } else {
      queueMicrotask(respond);
    }
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }
  onClose(listener: (cause?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  onError(listener: (cause: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  emitData(value: string): void {
    for (const listener of this.dataListeners) listener(value);
  }
  emitClose(cause?: Error): void {
    for (const listener of this.closeListeners) listener(cause);
  }
  emitError(cause: Error): void {
    for (const listener of this.errorListeners) listener(cause);
  }
  releaseTurnStartResponses(): void {
    for (const respond of this.deferredTurnStartResponses.splice(0)) respond();
  }
  releaseThreadStartResponses(): void {
    for (const respond of this.deferredThreadStartResponses.splice(0)) {
      respond();
    }
  }
}

class DeferredDisposeProcess extends FakeProcess {
  private readonly disposeCompletion: Promise<void>;
  private rejectDispose!: (cause: Error) => void;

  constructor() {
    super();
    this.disposeCompletion = new Promise((_resolve, reject) => {
      this.rejectDispose = reject;
    });
  }

  override async dispose(): Promise<void> {
    this.disposeCalls += 1;
    await this.disposeCompletion;
  }

  failDispose(cause: Error): void {
    this.rejectDispose(cause);
  }
}

class DeferredStartTerminationProcess extends FakeProcess {
  private readonly startCompletion: Promise<void>;
  private rejectStart!: (cause: Error) => void;

  constructor() {
    super();
    this.startCompletion = new Promise((_resolve, reject) => {
      this.rejectStart = reject;
    });
  }

  override async start(): Promise<void> {
    this.startCalls += 1;
    await this.startCompletion;
  }

  failStart(cause: Error): void {
    this.rejectStart(cause);
  }
}

class FailingStartProcess extends FakeProcess {
  constructor(
    private readonly failure = new Error("Codex CLI executable was not found"),
  ) {
    super();
  }

  override async start(): Promise<void> {
    this.startCalls += 1;
    throw this.failure;
  }
}

function createBindings(): RuntimeThreadBindingStore & {
  rows: Map<string, CodexRuntimeThreadBinding>;
} {
  const rows = new Map<string, CodexRuntimeThreadBinding>();
  const key = (projectId: string, sessionId: string, runtime: string) =>
    `${projectId}/${sessionId}/${runtime}`;
  return {
    rows,
    async get(projectId, sessionId, runtime) {
      return rows.get(key(projectId, sessionId, runtime)) ?? null;
    },
    async upsert(binding) {
      rows.set(
        key(binding.projectId, binding.sessionId, binding.runtime),
        binding,
      );
    },
    async advanceHistoryRevision(request: AdvanceHistoryRevisionRequest) {
      const rowKey = key(request.projectId, request.sessionId, request.runtime);
      const current = rows.get(rowKey);
      if (
        !current ||
        current.externalThreadId !== request.externalThreadId ||
        current.lastTurnId !== request.lastTurnId ||
        current.historyRevision !== request.pendingHistoryRevision
      ) {
        return false;
      }
      rows.set(rowKey, {
        ...current,
        historyRevision: request.nextHistoryRevision,
        updatedAt: request.updatedAt,
      });
      return true;
    },
    async delete(projectId, sessionId, runtime) {
      rows.delete(key(projectId, sessionId, runtime));
    },
  };
}

const input = (revision: string, turnSuffix = revision) => ({
  projectId: "p1",
  sessionId: "s1",
  expectedWorkspacePath: TEST_WORKSPACE,
  grimodexTurnId: `grim-${turnSuffix}`,
  clientUserMessageId: "user-1",
  model: "gpt-fake",
  effort: "medium",
  contextPacket: "latest context",
  bootstrapHistory: "old history",
  historyRevision: revision,
  userMessage: "最新の質問",
});

function auditedInput(
  revision: string,
  turnSuffix = revision,
): StartCodexAppTurnPayload {
  const turn = input(revision, turnSuffix);
  return {
    ...turn,
    auditContext: {
      expectedWorkspacePath: TEST_WORKSPACE,
      projectId: turn.projectId,
      operationId: turn.grimodexTurnId,
      executionId: `execution-${turnSuffix}`,
      parentExecutionId: null,
      pathId: "codex_app_server",
    },
  };
}

function modelAffectingWrites(
  process: FakeProcess,
): Array<Record<string, unknown>> {
  return process.writes.filter((request) =>
    ["thread/start", "thread/resume", "turn/start"].includes(
      String(request.method),
    ),
  );
}

const authFile = () => path.join(home.sourceCodexHomeDir, "auth.json");
const writeAuth = (key = "sk-fake-A") =>
  writeFileSync(
    authFile(),
    JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: key }),
  );
const changeAuth = () => writeAuth("sk-fake-B");
const unavailable = {
  code: "CODEX_APP_SERVER_PRE_TURN",
  preTurn: true,
  message: "Codex App Server cannot start this turn right now.",
};
const signIn = { ...unavailable, message: "CLI_CODEX_SIGN_IN_REQUIRED" };
const stopUnconfirmed = {
  ...unavailable,
  message: "CLI_CODEX_STOP_UNCONFIRMED",
};
const otherTurn = { ...input("other"), sessionId: "s2" };
const turns = (child: FakeProcess) =>
  child.writes.filter((item) => item.method === "turn/start").length;

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

function scenario(options: Partial<CodexAppServerManagerOptions> = {}) {
  const first = new FakeProcess();
  const second = new FakeProcess();
  const bindings = createBindings();
  const codexHomeDir = path.join(home.chatLaunchBaseDir, "isolated");
  mkdirSync(codexHomeDir);
  const copy = path.join(codexHomeDir, "auth.json");
  const create = vi.fn(() => second).mockReturnValueOnce(first);
  const manager = createCodexAppServerManager({
    getWorkspacePath: async () => TEST_WORKSPACE,
    createProcess: create,
    threadBindings: bindings,
    codexHomeDir,
    ...options,
  });
  const send = () => manager.startTurn(input("rev"));
  return { manager, first, second, create, send, copy, bindings };
}

describe("App Server の子と認証の照合", () => {
  // ChatGPT 型は仮の形。
  const chat = (
    account = "fake-account",
    user = "fake-user",
    key: string | null = null,
    owner = "fake-owner",
  ) => ({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: key,
    tokens: {
      account_id: account,
      user_id: user,
      login_owner_id: owner,
      access_token: "fake-token",
      refresh_token: "fake-refresh",
    },
  });

  it.each(["鍵", "全体", "種別", "アカウント", "利用者", "併記の鍵", "所有者"])(
    "組または全体が異なる時の接続と close: %s",
    async (field) => {
      const { manager, first, second, create, send } = scenario();
      const value = chat(undefined, undefined, "sk-fake-A");
      if (field === "全体") writeFileSync(authFile(), "{}");
      else if (field !== "鍵") writeFileSync(authFile(), JSON.stringify(value));
      await manager.listModels();
      if (field === "鍵") changeAuth();
      else if (field === "全体") writeFileSync(authFile(), "{ }");
      else {
        if (field === "種別") value.auth_mode = "apikey";
        if (field === "アカウント") value.tokens.account_id = "other";
        if (field === "利用者") value.tokens.user_id = "other";
        if (field === "併記の鍵") value.OPENAI_API_KEY = "sk-fake-B";
        if (field === "所有者") value.tokens.login_owner_id = "other-owner";
        writeFileSync(authFile(), JSON.stringify(value));
      }
      await send();
      expect(first.disposeCalls).toBe(1);
      expect([turns(first), turns(second)]).toEqual([0, 1]);
      first.emitClose();
      await manager.listModels();
      expect(second.writes.at(-1)?.method).toBe("model/list");
      expect(create).toHaveBeenCalledTimes(2);
      await manager.dispose();
    },
  );

  it.each(["同じ", "token", "refresh"])(
    "組が同じ時の接続: %s",
    async (kind) => {
      const { manager, first, create, send } = scenario();
      const value = chat();
      writeFileSync(authFile(), JSON.stringify(value));
      await manager.listModels();
      if (kind === "token") value.tokens.access_token = "fake-updated";
      if (kind === "refresh")
        value.tokens.refresh_token = "fake-refresh-updated";
      writeFileSync(authFile(), JSON.stringify(value));
      await send();
      expect(create).toHaveBeenCalledOnce();
      expect(turns(first)).toBe(1);
      await manager.dispose();
    },
  );

  it.each(["欄なし", "数値", "空文字"])(
    "ChatGPT 型のログインの識別が%s の時は、token の更新で作り直す",
    async (kind) => {
      const { manager, first, second, create, send } = scenario();
      const value = chat();
      const tokens: Record<string, unknown> = value.tokens;
      if (kind === "欄なし") delete tokens.login_owner_id;
      else tokens.login_owner_id = kind === "数値" ? 1 : "";
      writeFileSync(authFile(), JSON.stringify(value));
      await manager.listModels();
      value.tokens.access_token = "fake-updated";
      writeFileSync(authFile(), JSON.stringify(value));
      await send();
      expect(create).toHaveBeenCalledTimes(2);
      expect(first.disposeCalls).toBe(1);
      expect(turns(first)).toBe(0);
      expect(turns(second)).toBe(1);
      await manager.dispose();
    },
  );

  it("活動中の session と別の session の断りと中止", async () => {
    const { manager, first, create, send } = scenario();
    await send();
    changeAuth();
    await expect(manager.startTurn(input("next"))).rejects.toMatchObject({
      code: "CODEX_APP_SERVER_TURN_ACTIVE",
      preTurn: false,
    });
    await expect(manager.startTurn(otherTurn)).rejects.toMatchObject(
      unavailable,
    );
    await manager.interruptTurn(input("rev"));
    expect(first.writes.at(-1)?.method).toBe("turn/interrupt");
    expect(first.disposeCalls).toBe(0);
    expect(turns(first)).toBe(1);
    expect(create).toHaveBeenCalledOnce();
    await manager.dispose();
  });

  it("別 session が接続を取得して開始を待っている間の照合", async () => {
    const entered = barrier();
    const resume = barrier();
    const { manager, first, send } = scenario({
      getAllowApprovals: vi
        .fn(async () => false)
        .mockImplementationOnce(async () => {
          entered.release();
          await resume.wait;
          return false;
        }),
    });
    const starting = send();
    await entered.wait;
    changeAuth();
    await expect(manager.startTurn(otherTurn)).rejects.toMatchObject(
      unavailable,
    );
    expect(first.disposeCalls).toBe(0);
    expect(turns(first)).toBe(0);
    writeAuth();
    resume.release();
    await starting;
    await manager.dispose();
  });

  it.each([false, true])(
    "接続取得前の 2 session での起動の共有（失敗: %s）",
    async (fails) => {
      const { manager, first, second, create, send } = scenario();
      await manager.listModels();
      if (fails)
        vi.spyOn(second, "start").mockRejectedValue(
          new Error("start declined"),
        );
      changeAuth();
      const results = await Promise.allSettled([
        send(),
        manager.startTurn(otherTurn),
      ]);
      expect(create).toHaveBeenCalledTimes(2);
      expect(first.disposeCalls).toBe(1);
      expect([turns(first), turns(second)]).toEqual([0, fails ? 0 : 2]);
      for (const result of results) {
        if (fails)
          expect(result).toMatchObject({
            status: "rejected",
            reason: {
              preTurn: true,
              message: "Codex App Serverとの接続に失敗しました: start declined",
            },
          });
        else expect(result.status).toBe("fulfilled");
      }
      await manager.dispose();
    },
  );

  it("起動に合流した送信は、認証が替われば 1 回作り直して送る", async () => {
    const started = barrier();
    const resume = barrier();
    const workspace = vi.fn(async () => TEST_WORKSPACE);
    const { manager, first, second, create, send } = scenario({
      getWorkspacePath: workspace,
    });
    vi.spyOn(first, "start").mockImplementation(async () => {
      await FakeProcess.prototype.start.call(first);
      started.release();
      await resume.wait;
    });
    const listing = manager.listModels();
    await started.wait;
    changeAuth();
    const reached = barrier();
    workspace.mockImplementationOnce(async () => {
      reached.release();
      return TEST_WORKSPACE;
    });
    const sending = send();
    await reached.wait;
    await new Promise((resolve) => setImmediate(resolve));
    resume.release();
    const [, sent] = await Promise.allSettled([listing, sending]);
    expect(sent).toMatchObject({ status: "fulfilled" });
    expect(create).toHaveBeenCalledTimes(2);
    expect(first.disposeCalls).toBe(1);
    expect(turns(first)).toBe(0);
    expect(turns(second)).toBe(1);
    await manager.dispose();
  });

  it.each(["dispose", "中止", "再照合"])(
    "作り直しの待ちと %s",
    async (action) => {
      const { manager, first, second, create, send } = scenario();
      await manager.listModels();
      changeAuth();
      const entered = barrier();
      const resume = barrier();
      vi.spyOn(first, "dispose").mockImplementation(async () => {
        entered.release();
        await resume.wait;
      });
      if (action === "再照合") {
        vi.spyOn(second, "start").mockImplementation(async () => {
          await FakeProcess.prototype.start.call(second);
          writeAuth();
        });
      }
      const result = send().catch((error: unknown) => error);
      await Promise.race([entered.wait, result]);
      expect(turns(first)).toBe(0);
      const closing = action === "dispose" ? manager.dispose() : null;
      if (action === "中止") await manager.interruptTurn(input("rev"));
      resume.release();
      if (action === "再照合") expect(await result).toMatchObject(unavailable);
      else if (action === "中止")
        expect(await result).toMatchObject({
          code: "CODEX_APP_SERVER_TURN_CANCELLED",
        });
      else expect(await result).toBeInstanceOf(Error);
      expect(create).toHaveBeenCalledTimes(closing ? 1 : 2);
      expect(turns(second)).toBe(0);
      await (closing ?? manager.dispose());
    },
  );

  it("認証が無い時の停止を待つ終了処理と断り", async () => {
    const { manager, first, create, copy, send } = scenario();
    await manager.listModels();
    writeFileSync(copy, "{}");
    rmSync(authFile());
    const entered = barrier();
    const resume = barrier();
    vi.spyOn(first, "dispose").mockImplementation(async () => {
      entered.release();
      await resume.wait;
    });
    const result = send();
    await entered.wait;
    const closing = manager.dispose();
    expect(existsSync(copy)).toBe(true);
    resume.release();
    await expect(result).rejects.toMatchObject(signIn);
    await closing;
    expect(existsSync(copy)).toBe(false);
    expect(create).toHaveBeenCalledOnce();
  });

  it("作り直しの間の一覧と接続確認も停止を待つ", async () => {
    const { manager, first, second, create, send } = scenario();
    await manager.listModels();
    changeAuth();
    const entered = barrier();
    const resume = barrier();
    vi.spyOn(first, "dispose").mockImplementation(async () => {
      entered.release();
      await resume.wait;
    });
    const sending = send();
    await entered.wait;
    const listing = manager.listModels();
    const testing = manager.handlers.codex_app_test_connection({});
    await Promise.resolve();
    expect(create).toHaveBeenCalledOnce();
    resume.release();
    await Promise.all([sending, listing, testing]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(second.writes.some((item) => item.method === "model/list")).toBe(
      true,
    );
    expect(turns(second)).toBe(1);
    await manager.dispose();
  });

  it("検出時の停止が未確認なら、次の入口でも子を作らない", async () => {
    const { manager, first, create, send } = scenario();
    const failure = new CodexAppServerTerminationUnconfirmedError(
      "termination unconfirmed",
    );
    vi.spyOn(first, "start").mockRejectedValue(failure);
    await expect(manager.listModels()).rejects.toThrow(
      "termination unconfirmed",
    );
    await expect(send()).rejects.toMatchObject(stopUnconfirmed);
    await expect(manager.listModels()).rejects.toMatchObject(stopUnconfirmed);
    expect(create).toHaveBeenCalledOnce();
    await expect(manager.dispose()).rejects.toBe(failure);
  });

  it.each([false, true])(
    "停止の確認ができない時の次の操作（認証なし: %s）",
    async (missing) => {
      const { manager, first, create, copy, send } = scenario();
      await manager.listModels();
      writeFileSync(copy, "{}");
      vi.spyOn(first, "dispose").mockRejectedValue(
        new Error("termination unconfirmed"),
      );
      if (missing) rmSync(authFile());
      else changeAuth();
      await expect(send()).rejects.toMatchObject(
        missing ? signIn : stopUnconfirmed,
      );
      expect(manager.getStatus()).toMatchObject({
        state: "failed",
        lastError: unavailable.message,
      });
      await expect(manager.listModels()).rejects.toMatchObject(stopUnconfirmed);
      if (!missing) rmSync(authFile());
      await expect(send()).rejects.toMatchObject(signIn);
      expect(existsSync(copy)).toBe(true);
      changeAuth();
      await expect(send()).rejects.toMatchObject(stopUnconfirmed);
      expect(create).toHaveBeenCalledOnce();
      expect(turns(first)).toBe(0);
      expect(first.dispose).toHaveBeenCalledOnce();
      await expect(manager.dispose()).rejects.toThrow(
        "termination unconfirmed",
      );
    },
  );

  it.each([false, true])(
    "認証が無い時の写しと停止の順序（起動済み: %s）",
    async (ready) => {
      const { manager, first, create, copy, send } = scenario();
      if (ready) await manager.listModels();
      writeFileSync(copy, "{}");
      let presentAtClose = false;
      vi.spyOn(first, "dispose").mockImplementation(async () => {
        await Promise.resolve();
        presentAtClose = existsSync(copy);
      });
      rmSync(authFile());
      await expect(send()).rejects.toMatchObject(signIn);
      expect(presentAtClose).toBe(ready);
      expect(existsSync(copy)).toBe(false);
      expect(manager.getStatus().state).toBe("stopped");
      expect(turns(first)).toBe(0);
      expect(create).toHaveBeenCalledTimes(ready ? 1 : 0);
      await manager.dispose();
    },
  );

  it.each([false, true])(
    "写しの片付けを次の入口で再確認（起動済み: %s）",
    async (ready) => {
      const { manager, copy, send, create } = scenario();
      if (ready) await manager.listModels();
      mkdirSync(copy);
      rmSync(authFile());
      await expect(send()).rejects.toMatchObject(signIn);
      expect(manager.getStatus().state).toBe("stopped");
      changeAuth();
      await expect(send()).rejects.toMatchObject(unavailable);
      expect(create).toHaveBeenCalledTimes(ready ? 1 : 0);
      rmSync(copy, { recursive: true });
      writeFileSync(copy, "{}");
      await send();
      expect(existsSync(copy)).toBe(false);
      await manager.dispose();
    },
  );

  it("認証が無い時の活動中の turn と完了後の入口", async () => {
    const { manager, first, copy, send } = scenario();
    await send();
    writeFileSync(copy, "{}");
    rmSync(authFile());
    await expect(manager.startTurn(otherTurn)).rejects.toMatchObject(signIn);
    expect(first.disposeCalls).toBe(0);
    expect(existsSync(copy)).toBe(true);
    first.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    await expect(manager.startTurn(otherTurn)).rejects.toMatchObject(signIn);
    expect(first.disposeCalls).toBe(1);
    expect(existsSync(copy)).toBe(false);
    await manager.dispose();
  });

  it("利用者側がリンクの時の断りと接続", async (context) => {
    const { manager, first, send } = scenario();
    await manager.listModels();
    rmSync(authFile());
    try {
      symlinkSync("target", authFile());
    } catch (error) {
      if (
        process.platform === "win32" &&
        (error as NodeJS.ErrnoException).code === "EPERM"
      ) {
        await manager.dispose();
        return context.skip("Windows で symlink 作成権限がないため");
      }
      throw error;
    }
    await expect(send()).rejects.toMatchObject(unavailable);
    expect(first.disposeCalls).toBe(0);
    expect(turns(first)).toBe(0);
    await manager.dispose();
  });

  it.each([false, true])(
    "作り直した子での再開（RPC 失敗: %s）",
    async (fails) => {
      const { manager, first, second, bindings, send } = scenario();
      await manager.listModels();
      bindings.rows.set("p1/s1/codex-app-server", {
        projectId: "p1",
        sessionId: "s1",
        runtime: "codex-app-server",
        externalThreadId: "thread-existing",
        historyRevision: "rev",
        lastTurnId: "t",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
      });
      changeAuth();
      second.rejectResume = fails;
      await expect(send()).resolves.toMatchObject({ reusedThread: !fails });
      expect(modelAffectingWrites(first)).toHaveLength(0);
      const requests = second.writes.filter(
        (item) => item.method !== "initialize" && item.method !== "initialized",
      );
      expect(requests[0]?.params).toMatchObject({
        threadId: "thread-existing",
      });
      expect(requests.map((item) => item.method)).toEqual(
        fails
          ? ["thread/resume", "thread/archive", "thread/start", "turn/start"]
          : ["thread/resume", "turn/start"],
      );
      await manager.dispose();
    },
  );

  it("子がない入口と起動直後の再照合", async () => {
    const { manager, first, create, send } = scenario();
    await send();
    expect(create).toHaveBeenCalledOnce();
    expect(first.disposeCalls).toBe(0);
    expect(turns(first)).toBe(1);
    await manager.dispose();
  });

  it.each(["識別なし", "変更"])("初回の起動直後の再照合: %s", async (kind) => {
    const { manager, first, create, send } = scenario();
    vi.spyOn(first, "start").mockImplementation(async () => {
      if (kind === "変更") {
        await FakeProcess.prototype.start.call(first);
        changeAuth();
      }
    });
    await expect(send()).rejects.toMatchObject(unavailable);
    expect(create).toHaveBeenCalledOnce();
    expect(modelAffectingWrites(first)).toHaveLength(0);
    await manager.dispose();
  });

  it("識別を比較した時の通知・状態・例外・出力の内容", async () => {
    const events: unknown[] = [];
    const { manager, send } = scenario({
      broadcast: (_, event) => events.push(event),
    });
    const value = chat(
      "fake-account-marker",
      "fake-user-marker",
      "sk-fake-marker",
      "fake-owner-marker",
    );
    const marker = "fake-parse-marker";
    const logs = (["log", "info", "debug", "warn", "error"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const valid = Buffer.from(JSON.stringify(value));
      const invalid = Buffer.from(`{"field": ${marker}}`);
      writeFileSync(authFile(), valid);
      await send();
      expect(events.length).toBeGreaterThan(0);
      writeFileSync(authFile(), invalid);
      const error = await manager
        .startTurn(otherTurn)
        .catch((cause: unknown) => cause);
      const ipc = await manager.handlers.codex_app_start_turn(otherTurn);
      const output = inspect(
        [
          events,
          manager.getStatus(),
          error,
          ipc,
          logs.map((log) => log.mock.calls),
        ],
        { depth: null },
      );
      const privateValues = [
        value.tokens.account_id,
        value.tokens.user_id,
        value.tokens.login_owner_id,
        value.OPENAI_API_KEY!,
        marker,
        authIdentity(valid),
        authIdentity(invalid),
      ];
      expect(privateValues.some((item) => output.includes(item))).toBe(false);
      expect(error).toMatchObject(unavailable);
      expect((error as Error).cause).toBeUndefined();
      expect(ipc).toMatchObject({
        status: "rejected-before-turn",
        message: unavailable.message,
      });
    } finally {
      for (const log of logs) log.mockRestore();
      await manager.dispose();
    }
  });
});

describe("App Server の送信前の確認", () => {
  const configure = (text = 'model_provider = "local"') =>
    writeFileSync(path.join(home.sourceCodexHomeDir, "config.toml"), text);
  const rejection = {
    status: "rejected-before-turn",
    code: "CODEX_APP_SERVER_PRE_TURN",
    message: "CLI_CODEX_SETTINGS_UNSUPPORTED",
  };

  async function ready({ resume = false, relative = false, mcp = false } = {}) {
    const process = new FakeProcess(mcp);
    const bindings = createBindings();
    const workspace = { path: TEST_WORKSPACE };
    if (resume) {
      bindings.rows.set("p1/s1/codex-app-server", {
        projectId: "p1",
        sessionId: "s1",
        runtime: "codex-app-server",
        externalThreadId: "thread-existing",
        historyRevision: "rev",
        lastTurnId: "turn-existing",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    }
    const manager = createManager({
      ...home,
      chatLaunchBaseDir: relative ? "relative" : home.chatLaunchBaseDir,
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => workspace.path,
      getReadOnlyMcpServer: async () =>
        mcp ? { command: "mcp", args: [] } : null,
    });
    await manager.listModels();
    process.writes.length = 0;
    const methods = () => process.writes.map((item) => item.method);
    const send = () => manager.handlers.codex_app_start_turn(input("rev"));
    return { manager, bindings, process, methods, send, workspace };
  }

  it("確定した thread の再開と設定の再確認", async () => {
    const { manager, process, methods, send } = await ready({ resume: true });
    configure();
    await expect(send()).resolves.toEqual(rejection);
    expect(methods()).toEqual([]);
    configure("");
    await expect(send()).resolves.toMatchObject({
      status: "started",
      reusedThread: true,
    });
    expect(methods()).toEqual(["thread/resume", "turn/start"]);
    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-existing",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    await expect(
      manager.advanceHistoryRevision({
        ...input("rev"),
        codexThreadId: "thread-existing",
        codexTurnId: "turn-1",
        expectedHistoryRevision: "rev",
        nextHistoryRevision: "next",
      }),
    ).resolves.toEqual({ status: "advanced" });
    process.writes.length = 0;
    configure();
    await expect(
      manager.handlers.codex_app_start_turn(input("next")),
    ).resolves.toEqual(rejection);
    expect(methods()).toEqual([]);
    configure("");
    await expect(manager.startTurn(input("next"))).resolves.toMatchObject({
      reusedThread: true,
    });
    expect(methods()).toEqual(["thread/resume", "turn/start"]);
    expect(process.startCalls).toBe(1);
    await manager.dispose();
  });

  it("新しい session の thread の確認", async () => {
    const { manager, process, methods, send } = await ready();
    configure();
    await expect(send()).resolves.toEqual(rejection);
    expect(methods()).toEqual([]);
    rmSync(path.join(home.sourceCodexHomeDir, "auth.json"));
    configure("");
    await expect(send()).resolves.toEqual({
      ...rejection,
      message: "CLI_CODEX_SIGN_IN_REQUIRED",
    });
    expect(methods()).toEqual([]);
    expect(process.startCalls).toBe(1);
    await manager.dispose();
  });

  it("MCP 指定を除いた再試行の確認", async () => {
    const { manager, process, methods, send } = await ready({ mcp: true });
    process.onMcpError = configure;
    await expect(send()).resolves.toEqual(rejection);
    expect(methods()).toEqual(["thread/start"]);
    await manager.dispose();
  });

  it.each([false, true])(
    "binding 更新後の turn の確認（再開: %s）",
    async (resume) => {
      const { manager, bindings, methods, send } = await ready({ resume });
      const upsert = bindings.upsert;
      vi.spyOn(bindings, "upsert").mockImplementation(async (...args) => {
        await upsert(...args);
        configure();
      });
      await expect(send()).resolves.toEqual(rejection);
      expect(methods()).toEqual(
        resume ? ["thread/resume"] : ["thread/start", "thread/archive"],
      );
      expect(bindings.rows.get("p1/s1/codex-app-server")?.historyRevision).toBe(
        "__grimodex_pending_v1__:grim-rev",
      );
      await manager.dispose();
    },
  );

  it("相対パスの時の再開と題の確認", async () => {
    const { manager, methods, send } = await ready({
      resume: true,
      relative: true,
    });
    await expect(send()).resolves.toMatchObject({
      status: rejection.status,
      code: rejection.code,
    });
    await expect(
      manager.setThreadName({ ...input("rev"), name: "題" }),
    ).resolves.toBeUndefined();
    expect(methods()).toEqual([]);
    await manager.dispose();
  });

  it("接続中の中止と一覧の確認", async () => {
    const { manager, process, methods, send } = await ready();
    await expect(send()).resolves.toMatchObject({ status: "started" });
    process.writes.length = 0;
    configure();
    await manager.interruptTurn(input("rev"));
    await manager.listModels();
    expect(methods()).toEqual(["turn/interrupt", "model/list"]);
    expect(process.startCalls).toBe(1);
    await manager.dispose();
  });

  it("接続中の題とアーカイブの確認", async () => {
    const { manager, process, methods } = await ready({ resume: true });
    const title = { ...input("rev"), name: "題" };
    configure();
    await expect(manager.setThreadName(title)).resolves.toBeUndefined();
    expect(methods()).toEqual([]);
    expect(manager.getStatus().state).toBe("ready");
    configure("");
    await manager.setThreadName(title);
    configure();
    await manager.archiveSessionThread(title);
    expect(methods()).toEqual(["thread/name/set", "thread/archive"]);
    expect(process.startCalls).toBe(1);
    await manager.dispose();
  });

  describe("判定を待つ間の再確認", () => {
    const interrupted = "Codex turn was interrupted before it started";
    const workspaceChanged = {
      status: "rejected-before-turn",
      code: "CODEX_APP_SERVER_PRE_TURN",
      message: "Active workspace changed while the Codex turn was starting",
    };
    const otherWorkspace = () => home.chatLaunchBaseDir;
    const arm = (nth: number, run: () => Promise<void>) => {
      judgmentProbe.seen = 0;
      judgmentProbe.nth = nth;
      judgmentProbe.run = run;
    };

    beforeEach(() => {
      judgmentProbe.nth = 0;
      judgmentProbe.seen = 0;
      judgmentProbe.run = null;
    });

    it.each(["再開", "開始", "再試行", "turn", "題"])(
      "%s の門で認証が異なる時の照合",
      async (gate) => {
        const { manager, process, methods, send } = await ready({
          resume: gate === "再開" || gate === "題",
          mcp: gate === "再試行",
        });
        arm(gate === "turn" || gate === "再試行" ? 2 : 1, async () => {
          changeAuth();
          if (gate === "再試行") process.writes.length = 0;
        });
        if (gate === "題")
          await manager.setThreadName({ ...input("rev"), name: "題" });
        else
          await expect(send()).resolves.toEqual({
            ...rejection,
            message: unavailable.message,
          });
        if (gate === "turn") expect(turns(process)).toBe(0);
        else expect(methods()).toEqual([]);
        expect(process.disposeCalls).toBe(0);
        expect(process.startCalls).toBe(1);
        await manager.dispose();
      },
    );

    it("turn の判定を待つ間に利用者側の認証が無くなったら、turn/start を送らない", async () => {
      const { manager, process, send } = await ready();
      arm(2, async () => {
        rmSync(authFile());
      });
      await expect(send()).resolves.toEqual({
        ...rejection,
        message: signIn.message,
      });
      expect(turns(process)).toBe(0);
      expect(process.disposeCalls).toBe(0);
      await manager.dispose();
    });

    it("thread の再開の判定を待つ間に中止されたら、再開を送らない", async () => {
      const { manager, methods, send } = await ready({ resume: true });
      arm(1, async () => {
        await manager.interruptTurn(input("rev"));
      });
      await expect(send()).rejects.toThrow(interrupted);
      expect(methods()).toEqual([]);
      await manager.dispose();
    });

    it("thread の再開の判定を待つ間に workspace が変わったら、再開を送らない", async () => {
      const { manager, workspace, methods, send } = await ready({
        resume: true,
      });
      arm(1, async () => {
        workspace.path = otherWorkspace();
      });
      await expect(send()).resolves.toEqual(workspaceChanged);
      expect(methods()).toEqual([]);
      await manager.dispose();
    });

    it("新しい thread の判定を待つ間に中止されたら、thread/start を送らない", async () => {
      const { manager, methods, send } = await ready();
      arm(1, async () => {
        await manager.interruptTurn(input("rev"));
      });
      await expect(send()).rejects.toThrow(interrupted);
      expect(methods()).toEqual([]);
      await manager.dispose();
    });

    it("新しい thread の判定を待つ間に workspace が変わったら、thread/start を送らない", async () => {
      const { manager, workspace, methods, send } = await ready();
      arm(1, async () => {
        workspace.path = otherWorkspace();
      });
      await expect(send()).resolves.toEqual(workspaceChanged);
      expect(methods()).toEqual([]);
      await manager.dispose();
    });

    it("MCP 指定を除く再試行の判定を待つ間に中止されたら、再試行を送らない", async () => {
      const { manager, methods, send } = await ready({ mcp: true });
      arm(2, async () => {
        await manager.interruptTurn(input("rev"));
      });
      await expect(send()).rejects.toThrow(interrupted);
      expect(methods()).toEqual(["thread/start"]);
      await manager.dispose();
    });

    it("MCP 指定を除く再試行の判定を待つ間に workspace が変わったら、再試行を送らない", async () => {
      const { manager, workspace, methods, send } = await ready({ mcp: true });
      arm(2, async () => {
        workspace.path = otherWorkspace();
      });
      await expect(send()).resolves.toEqual(workspaceChanged);
      expect(methods()).toEqual(["thread/start"]);
      await manager.dispose();
    });

    it("turn の判定を待つ間に中止されたら、turn/start を送らない", async () => {
      const { manager, methods, send } = await ready();
      arm(2, async () => {
        await manager.interruptTurn(input("rev"));
      });
      await expect(send()).rejects.toThrow(interrupted);
      expect(methods()).toEqual(["thread/start", "thread/archive"]);
      await manager.dispose();
    });

    it("turn の判定を待つ間に workspace が変わったら、turn/start を送らない", async () => {
      const { manager, workspace, methods, send } = await ready();
      arm(2, async () => {
        workspace.path = otherWorkspace();
      });
      await expect(send()).resolves.toEqual(workspaceChanged);
      expect(methods()).toEqual(["thread/start", "thread/archive"]);
      await manager.dispose();
    });

    it("題の判定を待つ間に workspace が変わったら、thread/name/set を送らない", async () => {
      const { manager, workspace, methods } = await ready({ resume: true });
      arm(1, async () => {
        workspace.path = otherWorkspace();
      });
      await expect(
        manager.setThreadName({ ...input("rev"), name: "題" }),
      ).rejects.toThrow(workspaceChanged.message);
      expect(methods()).toEqual([]);
      await manager.dispose();
    });

    it("判定を待つ間に dispose されたら、thread/start を送らない", async () => {
      const { manager, methods, send } = await ready();
      arm(1, async () => {
        manager.dispose().catch(() => undefined);
      });
      await expect(send()).resolves.toMatchObject({
        status: "rejected-before-turn",
        code: "CODEX_APP_SERVER_PRE_TURN",
      });
      expect(methods()).toEqual([]);
      await manager.dispose();
    });
  });
});

describe("Codex App Server manager", () => {
  it("durably ACKs exact effective requests before each model-affecting RPC", async () => {
    const process = new FakeProcess();
    const observations: CodexAppEffectiveRequestReceipt[] = [];
    const appendAuditObservations = vi.fn(
      async (_context, batch: readonly CodexAppEffectiveRequestReceipt[]) => {
        expect(batch).toHaveLength(1);
        const observation = batch[0];
        observations.push(observation);
        if (observation.rpcMethod === "thread/start") {
          expect(modelAffectingWrites(process)).toEqual([]);
        } else if (observation.rpcMethod === "turn/start") {
          expect(
            process.writes.filter(
              (request) => request.method === "thread/start",
            ),
          ).toHaveLength(1);
          expect(
            process.writes.filter((request) => request.method === "turn/start"),
          ).toHaveLength(0);
        }
      },
    );
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getReadOnlyMcpServer: async () => ({
        command: "/opt/grimodex-mcp",
        args: ["--workspace", TEST_WORKSPACE, "--readonly"],
        env: { GRIMODEX_TEST_SECRET: "must-not-enter-audit" },
      }),
      appendAuditObservations,
    });

    await expect(
      manager.startTurn(auditedInput("audit-exact")),
    ).resolves.toMatchObject({
      codexThreadId: "thread-1",
      codexTurnId: "turn-1",
      reusedThread: false,
    });

    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      rpcMethod: "thread/start",
      provider: "cli",
      model: "gpt-fake",
      effort: null,
      modelVisibleMessages: [
        { role: "developer", content: expect.stringContaining("read-only") },
      ],
      approvalPolicy: "never",
      sandboxMode: "read-only",
      networkAccess: null,
      retryWithoutMcp: false,
      mcpObservation: {
        inheritedThreadConfigurationUnobserved: false,
        configurationIncluded: true,
        serverName: "grimodex",
        command: "/opt/grimodex-mcp",
        args: ["--workspace", TEST_WORKSPACE, "--readonly"],
        mcpServerEnvExcluded: true,
        toolSchemasObserved: false,
      },
    });
    expect(observations[1]).toMatchObject({
      rpcMethod: "turn/start",
      effort: "medium",
      modelVisibleMessages: [
        {
          role: "user",
          content: expect.stringMatching(
            /old history[\s\S]*latest context[\s\S]*最新の質問/,
          ),
        },
      ],
      networkAccess: false,
    });
    expect(JSON.stringify(observations)).not.toContain("must-not-enter-audit");
    expect(appendAuditObservations).toHaveBeenNthCalledWith(
      1,
      auditedInput("audit-exact").auditContext,
      [observations[0]],
    );
    await manager.dispose();
  });

  it("does not dispatch a model-affecting RPC when the audit append ACK rejects", async () => {
    const process = new FakeProcess();
    const appendAuditObservations = vi.fn(async () => {
      throw new Error("ledger append rejected");
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      appendAuditObservations,
    });

    await expect(
      manager.handlers.codex_app_start_turn({
        ...auditedInput("audit-rejected"),
      }),
    ).resolves.toMatchObject({
      status: "rejected-before-turn",
      message: "ledger append rejected",
    });
    expect(appendAuditObservations).toHaveBeenCalledOnce();
    expect(modelAffectingWrites(process)).toEqual([]);
    await manager.dispose();
  });

  it("ACKs the exact thread/resume receipt before resuming and excludes bootstrap history", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    bindings.rows.set("p1/s1/codex-app-server", {
      projectId: "p1",
      sessionId: "s1",
      runtime: "codex-app-server",
      externalThreadId: "thread-existing",
      historyRevision: "resume-revision",
      lastTurnId: "turn-existing",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    let releaseResumeAppend!: () => void;
    let markResumeAppendStarted!: () => void;
    const resumeAppendGate = new Promise<void>((resolve) => {
      releaseResumeAppend = resolve;
    });
    const resumeAppendStarted = new Promise<void>((resolve) => {
      markResumeAppendStarted = resolve;
    });
    const observations: CodexAppEffectiveRequestReceipt[] = [];
    const appendAuditObservations = vi.fn(
      async (_context, batch: readonly CodexAppEffectiveRequestReceipt[]) => {
        const observation = batch[0];
        observations.push(observation);
        if (observation.rpcMethod === "thread/resume") {
          markResumeAppendStarted();
          await resumeAppendGate;
        } else if (observation.rpcMethod === "turn/start") {
          expect(
            process.writes.filter(
              (request) => request.method === "thread/resume",
            ),
          ).toHaveLength(1);
          expect(
            process.writes.filter((request) => request.method === "turn/start"),
          ).toHaveLength(0);
        }
      },
    );
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
      appendAuditObservations,
    });

    const start = manager.startTurn(auditedInput("resume-revision"));
    await resumeAppendStarted;
    expect(modelAffectingWrites(process)).toEqual([]);
    releaseResumeAppend();
    await expect(start).resolves.toMatchObject({
      codexThreadId: "thread-existing",
      reusedThread: true,
    });

    expect(observations[0]).toMatchObject({
      rpcMethod: "thread/resume",
      effort: null,
      networkAccess: null,
      modelVisibleMessages: [
        { role: "developer", content: expect.stringContaining("read-only") },
      ],
      mcpObservation: expect.objectContaining({
        inheritedThreadConfigurationUnobserved: true,
        configurationIncluded: false,
      }),
    });
    expect(observations[1]).toMatchObject({
      rpcMethod: "turn/start",
      modelVisibleMessages: [
        {
          role: "user",
          content: expect.stringContaining("最新の質問"),
        },
      ],
    });
    expect(observations[1]?.modelVisibleMessages[0]?.content).not.toContain(
      "old history",
    );
    await manager.dispose();
  });

  it("sets the user reviewer when resuming with approval opt-in", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    bindings.rows.set("p1/s1/codex-app-server", {
      projectId: "p1",
      sessionId: "s1",
      runtime: "codex-app-server",
      externalThreadId: "thread-existing",
      historyRevision: "resume-approval-revision",
      lastTurnId: "turn-existing",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
      getAllowApprovals: async () => true,
    });

    await expect(
      manager.startTurn(input("resume-approval-revision")),
    ).resolves.toMatchObject({ reusedThread: true });
    expect(
      process.writes.find((item) => item.method === "thread/resume")?.params,
    ).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });
    expect(
      process.writes.find((item) => item.method === "turn/start")?.params,
    ).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });
    await manager.dispose();
  });

  it("ACKs an MCP-free retry receipt before the second thread/start RPC", async () => {
    const process = new FakeProcess(true);
    let releaseRetryAppend!: () => void;
    let markRetryAppendStarted!: () => void;
    const retryAppendGate = new Promise<void>((resolve) => {
      releaseRetryAppend = resolve;
    });
    const retryAppendStarted = new Promise<void>((resolve) => {
      markRetryAppendStarted = resolve;
    });
    const observations: CodexAppEffectiveRequestReceipt[] = [];
    const appendAuditObservations = vi.fn(
      async (_context, batch: readonly CodexAppEffectiveRequestReceipt[]) => {
        const observation = batch[0];
        observations.push(observation);
        if (
          observation.rpcMethod === "thread/start" &&
          observation.retryWithoutMcp
        ) {
          markRetryAppendStarted();
          await retryAppendGate;
        }
      },
    );
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getReadOnlyMcpServer: async () => ({
        command: "/opt/grimodex-mcp",
        args: ["--readonly"],
        env: { GRIMODEX_TEST_SECRET: "retry-secret" },
      }),
      appendAuditObservations,
    });

    const start = manager.startTurn(auditedInput("mcp-audit-retry"));
    await retryAppendStarted;
    expect(
      process.writes.filter((request) => request.method === "thread/start"),
    ).toHaveLength(1);
    expect(
      process.writes.filter((request) => request.method === "turn/start"),
    ).toHaveLength(0);
    const retryReceipt = observations.find(
      (observation) =>
        observation.rpcMethod === "thread/start" && observation.retryWithoutMcp,
    );
    expect(retryReceipt).toMatchObject({
      retryWithoutMcp: true,
      mcpObservation: {
        inheritedThreadConfigurationUnobserved: false,
        configurationIncluded: false,
        serverName: null,
        command: null,
        args: [],
        mcpServerEnvExcluded: true,
        toolSchemasObserved: false,
      },
    });
    expect(JSON.stringify(retryReceipt)).not.toContain("retry-secret");

    releaseRetryAppend();
    await expect(start).resolves.toMatchObject({
      codexThreadId: "thread-1",
      codexTurnId: "turn-1",
    });
    expect(
      process.writes.filter((request) => request.method === "thread/start"),
    ).toHaveLength(2);
    await manager.dispose();
  });

  it("rechecks an interrupt after the audit append ACK and dispatches no external turn", async () => {
    const process = new FakeProcess();
    let releaseAppend!: () => void;
    let markAppendStarted!: () => void;
    const appendGate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const appendStarted = new Promise<void>((resolve) => {
      markAppendStarted = resolve;
    });
    const appendAuditObservations = vi.fn(async () => {
      markAppendStarted();
      await appendGate;
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      appendAuditObservations,
    });
    const start = manager.startTurn(auditedInput("audit-interrupted"));
    await appendStarted;
    expect(modelAffectingWrites(process)).toEqual([]);

    await manager.interruptTurn({
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-audit-interrupted",
    });
    releaseAppend();

    await expect(start).rejects.toThrow("interrupted before it started");
    expect(modelAffectingWrites(process)).toEqual([]);
    await manager.dispose();
  });

  it("rechecks workspace authority after the audit append ACK and dispatches no external turn", async () => {
    const process = new FakeProcess();
    let workspace = TEST_WORKSPACE;
    let releaseAppend!: () => void;
    let markAppendStarted!: () => void;
    const appendGate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const appendStarted = new Promise<void>((resolve) => {
      markAppendStarted = resolve;
    });
    const appendAuditObservations = vi.fn(async () => {
      markAppendStarted();
      await appendGate;
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => workspace,
      appendAuditObservations,
    });
    const start = manager.handlers.codex_app_start_turn({
      ...auditedInput("audit-workspace-race"),
    });
    await appendStarted;
    expect(modelAffectingWrites(process)).toEqual([]);

    workspace = tmpdir();
    releaseAppend();

    await expect(start).resolves.toMatchObject({
      status: "rejected-before-turn",
      message: expect.stringContaining("Active workspace changed"),
    });
    expect(modelAffectingWrites(process)).toEqual([]);
    await manager.dispose();
  });

  it("returns a typed IPC result for successful and proven pre-turn outcomes", async () => {
    const successManager = createCodexAppServerManager({
      createProcess: () => new FakeProcess(),
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      successManager.handlers.codex_app_start_turn(input("typed-success")),
    ).resolves.toMatchObject({
      status: "started",
      codexThreadId: "thread-1",
      codexTurnId: "turn-1",
      reusedThread: false,
    });
    await successManager.dispose();

    const preTurnManager = createCodexAppServerManager({
      createProcess: () => new FakeProcess(),
      threadBindings: createBindings(),
      getWorkspacePath: async () => "",
    });
    await expect(
      preTurnManager.handlers.codex_app_start_turn(input("typed-pre-turn")),
    ).resolves.toEqual({
      status: "rejected-before-turn",
      code: "CODEX_APP_SERVER_PRE_TURN",
      message: "Active workspace is unavailable",
    });
    await preTurnManager.dispose();
  });

  it("既知の CLI の識別子は、前置きを付けずに断りとして返す", async () => {
    const manager = createCodexAppServerManager({
      createProcess: () => {
        throw new Error("CLI_CODEX_FEATURES_UNVERIFIED");
      },
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      manager.handlers.codex_app_start_turn(input("features-unverified")),
    ).resolves.toEqual({
      status: "rejected-before-turn",
      code: "CODEX_APP_SERVER_PRE_TURN",
      message: "CLI_CODEX_FEATURES_UNVERIFIED",
    });
    await manager.dispose();
  });

  it("rejects stale renderer workspace paths before binding or thread mutation", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    const getBinding = vi.spyOn(bindings, "get");
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    const staleWorkspace = path.dirname(TEST_WORKSPACE);

    await expect(
      manager.handlers.codex_app_start_turn({
        ...input("stale-workspace-start"),
        expectedWorkspacePath: staleWorkspace,
      }),
    ).resolves.toMatchObject({
      status: "rejected-before-turn",
      code: "CODEX_APP_SERVER_WORKSPACE_STALE",
    });
    await expect(
      manager.archiveSessionThread({
        projectId: "p1",
        sessionId: "s1",
        expectedWorkspacePath: staleWorkspace,
      }),
    ).rejects.toThrow("no longer matches");
    await expect(
      manager.setThreadName({
        projectId: "p1",
        sessionId: "s1",
        expectedWorkspacePath: staleWorkspace,
        name: "stale title",
      }),
    ).rejects.toThrow("no longer matches");

    expect(getBinding).not.toHaveBeenCalled();
    expect(process.startCalls).toBe(0);
    expect(process.writes).toEqual([]);
    await manager.dispose();
  });

  it("keeps a lost turn/start response as an unclassified IPC rejection", async () => {
    const process = new FakeProcess();
    process.deferTurnStartResponse = true;
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    const start = manager.handlers.codex_app_start_turn(
      input("ambiguous-response"),
    );
    await vi.waitFor(() =>
      expect(
        process.writes.some((request) => request.method === "turn/start"),
      ).toBe(true),
    );
    process.emitClose(new Error("turn/start response lost"));

    await expect(start).rejects.toThrow("turn/start response lost");
    expect(bindings.rows.get("p1/s1/codex-app-server")).toMatchObject({
      externalThreadId: "thread-1",
      historyRevision: "__grimodex_pending_v1__:grim-ambiguous-response",
      lastTurnId: null,
    });
    await manager.dispose();
  });

  it("initializes once, enforces read-only thread/turn params, and resumes a binding", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(manager.listModels()).resolves.toEqual([
      { id: "gpt-fake", name: "Fake GPT" },
    ]);
    expect(manager.getStatus().version).toBe("fake-codex/1");
    await expect(manager.startTurn(input("rev-1"))).resolves.toMatchObject({
      codexThreadId: "thread-1",
      codexTurnId: "turn-1",
      reusedThread: false,
    });

    const initialize = process.writes.filter(
      (item) => item.method === "initialize",
    );
    expect(initialize).toHaveLength(1);
    const threadStart = process.writes.find(
      (item) => item.method === "thread/start",
    );
    expect(threadStart?.params).toMatchObject({
      sandbox: "read-only",
      approvalPolicy: "never",
      approvalsReviewer: "user",
    });
    const turnStart = process.writes.find(
      (item) => item.method === "turn/start",
    );
    expect(turnStart?.params).toMatchObject({
      sandboxPolicy: { type: "readOnly", networkAccess: false },
      approvalPolicy: "never",
      approvalsReviewer: "user",
    });
    expect(JSON.stringify(turnStart?.params)).toContain("<grimodex-context");
    expect(JSON.stringify(turnStart?.params)).toContain("old history");

    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    await expect(
      manager.advanceHistoryRevision({
        projectId: "p1",
        sessionId: "s1",
        grimodexTurnId: "grim-rev-1",
        codexThreadId: "thread-1",
        codexTurnId: "turn-1",
        expectedHistoryRevision: "rev-1",
        nextHistoryRevision: "rev-2",
      }),
    ).resolves.toEqual({ status: "advanced" });
    await expect(
      manager.startTurn(input("rev-2", "rev-1-second")),
    ).resolves.toMatchObject({
      codexThreadId: "thread-1",
      codexTurnId: "turn-2",
      reusedThread: true,
    });
    expect(
      process.writes.filter((item) => item.method === "thread/resume"),
    ).toHaveLength(1);
    expect(
      process.writes.find((item) => item.method === "thread/resume")?.params,
    ).toMatchObject({
      cwd: TEST_WORKSPACE,
      sandbox: "read-only",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      developerInstructions: expect.stringContaining("read-only"),
    });
    expect(
      process.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(1);
    const turnStarts = process.writes.filter(
      (item) => item.method === "turn/start",
    );
    expect(JSON.stringify(turnStarts[1]?.params)).not.toContain("old history");
    await manager.dispose();
  });

  it("starts a fresh thread instead of resuming a completed turn whose revision is not committed", async () => {
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await manager.startTurn(input("pending-revision", "pending-first"));
    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );

    await expect(
      manager.startTurn(input("pending-revision", "pending-second")),
    ).resolves.toMatchObject({
      codexThreadId: "thread-2",
      reusedThread: false,
    });
    expect(
      process.writes.filter((item) => item.method === "thread/resume"),
    ).toHaveLength(0);
    expect(
      process.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(2);
    await manager.dispose();
  });

  it("does not resume a completed-but-uncommitted binding after manager restart", async () => {
    const bindings = createBindings();
    const firstProcess = new FakeProcess();
    const firstManager = createCodexAppServerManager({
      createProcess: () => firstProcess,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await firstManager.startTurn(
      input("restart-revision", "restart-uncommitted-first"),
    );
    firstProcess.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    expect(bindings.rows.get("p1/s1/codex-app-server")?.historyRevision).toBe(
      "__grimodex_pending_v1__:grim-restart-uncommitted-first",
    );
    await firstManager.dispose();

    const secondProcess = new FakeProcess();
    const secondManager = createCodexAppServerManager({
      createProcess: () => secondProcess,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    await expect(
      secondManager.startTurn(
        input("restart-revision", "restart-uncommitted-second"),
      ),
    ).resolves.toMatchObject({ reusedThread: false });

    expect(
      secondProcess.writes.filter((item) => item.method === "thread/resume"),
    ).toHaveLength(0);
    expect(
      secondProcess.writes.find((item) => item.method === "thread/archive")
        ?.params,
    ).toEqual({ threadId: "thread-1" });
    expect(
      secondProcess.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(1);
    await secondManager.dispose();
  });

  it("keeps legacy committed raw revisions resumable", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    bindings.rows.set("p1/s1/codex-app-server", {
      projectId: "p1",
      sessionId: "s1",
      runtime: "codex-app-server",
      externalThreadId: "thread-legacy",
      historyRevision: "legacy-committed-revision",
      lastTurnId: "turn-legacy",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      manager.startTurn(input("legacy-committed-revision", "legacy-resume")),
    ).resolves.toMatchObject({
      codexThreadId: "thread-legacy",
      reusedThread: true,
    });
    expect(
      process.writes.find((item) => item.method === "thread/resume")?.params,
    ).toMatchObject({ threadId: "thread-legacy" });
    expect(
      process.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(0);
    expect(bindings.rows.get("p1/s1/codex-app-server")).toMatchObject({
      externalThreadId: "thread-legacy",
      historyRevision: "__grimodex_pending_v1__:grim-legacy-resume",
      lastTurnId: "turn-1",
    });
    await manager.dispose();
  });

  it("restores a reused committed binding after a definitive turn rejection", async () => {
    const bindings = createBindings();
    const committed: CodexRuntimeThreadBinding = {
      projectId: "p1",
      sessionId: "s1",
      runtime: "codex-app-server",
      externalThreadId: "thread-committed",
      historyRevision: "committed-revision",
      lastTurnId: "turn-committed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
    };
    bindings.rows.set("p1/s1/codex-app-server", committed);
    const rejectingProcess = new FakeProcess();
    rejectingProcess.turnStartError = "turn rejected";
    const firstManager = createCodexAppServerManager({
      createProcess: () => rejectingProcess,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      firstManager.startTurn(
        input("committed-revision", "rejected-resume-first"),
      ),
    ).rejects.toThrow("turn rejected");
    expect(bindings.rows.get("p1/s1/codex-app-server")).toEqual(committed);
    expect(
      rejectingProcess.writes.filter(
        (item) => item.method === "thread/archive",
      ),
    ).toHaveLength(0);
    await firstManager.dispose();

    const retryProcess = new FakeProcess();
    const secondManager = createCodexAppServerManager({
      createProcess: () => retryProcess,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    await expect(
      secondManager.startTurn(
        input("committed-revision", "rejected-resume-retry"),
      ),
    ).resolves.toMatchObject({
      codexThreadId: "thread-committed",
      reusedThread: true,
    });
    expect(
      retryProcess.writes.find((item) => item.method === "thread/resume")
        ?.params,
    ).toMatchObject({ threadId: "thread-committed" });
    expect(
      retryProcess.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(0);
    await secondManager.dispose();
  });

  it("removes a new pending binding after a definitive turn rejection", async () => {
    const process = new FakeProcess();
    process.turnStartError = "new turn rejected";
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      manager.startTurn(input("new-revision", "rejected-new-thread")),
    ).rejects.toThrow("new turn rejected");
    expect(bindings.rows.size).toBe(0);
    expect(
      process.writes.find((item) => item.method === "thread/archive")?.params,
    ).toEqual({ threadId: "thread-1" });
    await manager.dispose();
  });

  it("keeps remote turn rejection ambiguous after a turn-started notification", async () => {
    const process = new FakeProcess();
    process.emitTurnStartedBeforeResponse = true;
    process.turnStartError = "response rejected after notification";
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      manager.startTurn(input("ambiguous-revision", "ambiguous-rejection")),
    ).rejects.toThrow("response rejected after notification");
    expect(bindings.rows.get("p1/s1/codex-app-server")).toMatchObject({
      historyRevision: "__grimodex_pending_v1__:grim-ambiguous-rejection",
      lastTurnId: "turn-1",
    });
    expect(
      process.writes.find((item) => item.method === "turn/interrupt")?.params,
    ).toMatchObject({ threadId: "thread-1", turnId: "turn-1" });
    await expect(
      manager.interruptTurn({
        projectId: "p1",
        sessionId: "s1",
        grimodexTurnId: "grim-ambiguous-rejection",
      }),
    ).resolves.toBeUndefined();
    await manager.dispose();
  });

  it("serializes starts for the same session and rejects a second active turn", async () => {
    const process = new FakeProcess();
    process.deferTurnStartResponse = true;
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    const first = manager.startTurn(input("same-session", "concurrent-first"));
    await vi.waitFor(() =>
      expect(
        process.writes.filter((item) => item.method === "turn/start"),
      ).toHaveLength(1),
    );
    const second = manager.startTurn(
      input("same-session", "concurrent-second"),
    );
    process.releaseTurnStartResponses();

    await expect(first).resolves.toMatchObject({ codexTurnId: "turn-1" });
    await expect(second).rejects.toThrow(
      "Codex session already has an active turn",
    );
    expect(
      process.writes.filter((item) => item.method === "turn/start"),
    ).toHaveLength(1);
    await manager.dispose();
  });

  it("loads bounded model pages and rejects a repeated cursor", async () => {
    const process = new FakeProcess();
    process.modelPages = [
      {
        cursor: null,
        response: {
          data: [{ id: "gpt-first", displayName: "First" }],
          nextCursor: "page-2",
        },
      },
      {
        cursor: "page-2",
        response: {
          data: [{ id: "gpt-second", displayName: "Second" }],
          nextCursor: null,
        },
      },
    ];
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(manager.listModels()).resolves.toEqual([
      { id: "gpt-first", name: "First" },
      { id: "gpt-second", name: "Second" },
    ]);
    expect(
      process.writes.filter((item) => item.method === "model/list")[1]?.params,
    ).toEqual({ cursor: "page-2" });

    process.modelPages = [
      {
        cursor: null,
        response: { data: [], nextCursor: "loop" },
      },
      {
        cursor: "loop",
        response: { data: [], nextCursor: "loop" },
      },
    ];
    await expect(manager.listModels()).rejects.toThrow(
      "repeated a model cursor",
    );
    await manager.dispose();
  });

  it("advances a completed turn revision with CAS and reuses it on the next send", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await manager.startTurn(input("revision-before", "history-first"));
    expect(bindings.rows.get("p1/s1/codex-app-server")).toMatchObject({
      historyRevision: "__grimodex_pending_v1__:grim-history-first",
      lastTurnId: "turn-1",
    });
    const advanceInput = {
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-history-first",
      codexThreadId: "thread-1",
      codexTurnId: "turn-1",
      expectedHistoryRevision: "revision-before",
      nextHistoryRevision: "revision-after",
    };
    await expect(manager.advanceHistoryRevision(advanceInput)).rejects.toThrow(
      "receipt is missing or stale",
    );

    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    await expect(
      manager.advanceHistoryRevision({
        ...advanceInput,
        codexTurnId: "forged-turn",
      }),
    ).rejects.toThrow("receipt is missing or stale");
    await expect(manager.advanceHistoryRevision(advanceInput)).resolves.toEqual(
      { status: "advanced" },
    );
    await expect(manager.advanceHistoryRevision(advanceInput)).resolves.toEqual(
      { status: "already-advanced" },
    );
    expect(bindings.rows.get("p1/s1/codex-app-server")?.historyRevision).toBe(
      "revision-after",
    );

    await expect(
      manager.startTurn(input("revision-after", "history-second")),
    ).resolves.toMatchObject({
      codexThreadId: "thread-1",
      reusedThread: true,
    });
    expect(
      process.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(1);
    expect(
      process.writes.filter((item) => item.method === "thread/resume"),
    ).toHaveLength(1);
    await manager.dispose();
  });

  it("waits for an early completion turn-id update before revision CAS", async () => {
    const process = new FakeProcess();
    process.emitTurnStartedBeforeResponse = true;
    process.deferTurnStartResponse = true;
    const bindings = createBindings();
    const originalUpsert = bindings.upsert.bind(bindings);
    let releaseUpsert!: () => void;
    let markUpsertStarted!: () => void;
    const upsertGate = new Promise<void>((resolve) => {
      releaseUpsert = resolve;
    });
    const upsertStarted = new Promise<void>((resolve) => {
      markUpsertStarted = resolve;
    });
    bindings.upsert = async (binding, expectedWorkspacePath) => {
      if (binding.lastTurnId === null) {
        await originalUpsert(binding, expectedWorkspacePath);
        return;
      }
      markUpsertStarted();
      await upsertGate;
      await originalUpsert(binding, expectedWorkspacePath);
    };
    const advanceSpy = vi.spyOn(bindings, "advanceHistoryRevision");
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    const start = manager.startTurn(
      input("early-completion-revision", "early-completion"),
    );
    await upsertStarted;
    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    const advance = manager.advanceHistoryRevision({
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-early-completion",
      codexThreadId: "thread-1",
      codexTurnId: "turn-1",
      expectedHistoryRevision: "early-completion-revision",
      nextHistoryRevision: "early-completion-revision-next",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(advanceSpy).not.toHaveBeenCalled();

    releaseUpsert();
    process.releaseTurnStartResponses();
    await expect(start).resolves.toMatchObject({ codexTurnId: "turn-1" });
    await expect(advance).resolves.toEqual({ status: "advanced" });
    expect(advanceSpy).toHaveBeenCalledOnce();
    await manager.dispose();
  });

  it("does not issue a completion receipt for a failed authoritative turn", async () => {
    const process = new FakeProcess();
    const events: Array<Record<string, unknown>> = [];
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      broadcast: (_channel, payload) =>
        events.push(payload as Record<string, unknown>),
    });
    await manager.startTurn(input("failed-revision", "failed-turn"));

    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: { message: "model execution failed" },
            items: [],
          },
        },
      }) + "\n",
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn-error",
          message: "model execution failed",
          retryable: false,
        }),
      }),
    );
    await expect(
      manager.advanceHistoryRevision({
        projectId: "p1",
        sessionId: "s1",
        grimodexTurnId: "grim-failed-turn",
        codexThreadId: "thread-1",
        codexTurnId: "turn-1",
        expectedHistoryRevision: "failed-revision",
        nextHistoryRevision: "after-failure",
      }),
    ).rejects.toThrow("receipt is missing or stale");
    await manager.dispose();
  });

  it("archives the old thread on history divergence before starting a new one", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await manager.startTurn(input("rev-1"));
    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    await manager.startTurn(input("rev-2"));

    expect(
      process.writes.filter((item) => item.method === "thread/archive"),
    ).toHaveLength(1);
    expect(
      process.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(2);
    expect(bindings.rows.get("p1/s1/codex-app-server")).toMatchObject({
      historyRevision: "__grimodex_pending_v1__:grim-rev-2",
      lastTurnId: "turn-2",
    });
    await manager.dispose();
  });

  it("injects a read-only MCP sidecar and retries only for an unsupported MCP parameter", async () => {
    const process = new FakeProcess(true);
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getReadOnlyMcpServer: async () => ({
        command: "/opt/grimodex-mcp",
        args: ["--workspace", TEST_WORKSPACE, "--project", "p1", "--readonly"],
        env: {},
      }),
    });

    await expect(manager.startTurn(input("rev-mcp"))).resolves.toMatchObject({
      codexThreadId: "thread-1",
    });
    const starts = process.writes.filter(
      (item) => item.method === "thread/start",
    );
    expect(starts).toHaveLength(2);
    expect(starts[0].params).toMatchObject({
      config: {
        mcp_servers: {
          grimodex: {
            command: "/opt/grimodex-mcp",
            args: expect.arrayContaining(["--readonly"]),
          },
        },
      },
    });
    expect(starts[1].params).not.toHaveProperty("config");
    expect(starts[1].params).toMatchObject({ approvalsReviewer: "user" });
    await manager.dispose();
  });

  it("does not retry thread/start when an invalid parameter is unrelated to MCP", async () => {
    const process = new FakeProcess("invalid sandboxPolicy");
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getReadOnlyMcpServer: async () => ({
        command: "/opt/grimodex-mcp",
        args: ["--readonly"],
      }),
    });

    await expect(manager.startTurn(input("rev-invalid"))).rejects.toThrow(
      "invalid sandboxPolicy",
    );
    expect(
      process.writes.filter((item) => item.method === "thread/start"),
    ).toHaveLength(1);
    await manager.dispose();
  });

  it("rejects a turn when the active workspace changes while MCP config is resolving", async () => {
    const process = new FakeProcess();
    let workspace = TEST_WORKSPACE;
    const getReadOnlyMcpServer = vi.fn(
      async (_projectId: string, expectedWorkspacePath: string) => {
        expect(expectedWorkspacePath).toBe(TEST_WORKSPACE);
        workspace = tmpdir();
        return null;
      },
    );
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => workspace,
      getReadOnlyMcpServer,
    });

    await expect(manager.startTurn(input("workspace-race"))).rejects.toThrow(
      "Active workspace changed",
    );
    expect(getReadOnlyMcpServer).toHaveBeenCalledOnce();
    expect(process.writes.some((item) => item.method === "thread/start")).toBe(
      false,
    );
    await manager.dispose();
  });

  it("returns an explicit error for approval requests while read-only mode is active", async () => {
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    await manager.startTurn(input("rev-1"));
    process.emitData(
      JSON.stringify({
        id: 800,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "command-1",
          reason: "write file",
          command: "echo denied",
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const response = process.writes.find((item) => item.id === 800);
    expect(response).toMatchObject({
      id: 800,
      error: { code: -32000 },
    });
    await manager.dispose();
  });

  it("uses persisted approval opt-in and validates workspace paths before surfacing a request", async () => {
    const process = new FakeProcess();
    const events: unknown[] = [];
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getAllowApprovals: async () => true,
      broadcast: (_channel, payload) => events.push(payload),
    });
    await manager.startTurn(input("rev-approval"));
    writeFileSync(
      path.join(home.sourceCodexHomeDir, "config.toml"),
      'model_provider = "local"',
    );

    expect(
      process.writes.find((item) => item.method === "thread/start")?.params,
    ).toMatchObject({
      sandbox: "read-only",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });
    expect(
      process.writes.find((item) => item.method === "turn/start")?.params,
    ).toMatchObject({
      sandboxPolicy: { type: "readOnly", networkAccess: false },
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });

    process.emitData(
      JSON.stringify({
        id: 799,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "another-turn",
          itemId: "command-wrong-turn",
          reason: "must not attach to this turn",
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process.writes.find((item) => item.id === 799)).toMatchObject({
      id: 799,
      error: { code: -32000 },
    });

    process.emitData(
      JSON.stringify({
        id: 801,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "command-1",
          reason: "read outside the workspace",
          command: "cat /etc/passwd",
          cwd: path.join(TEST_WORKSPACE, "notes"),
          availableDecisions: ["accept", "decline"],
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process.writes.find((item) => item.id === 801)).toMatchObject({
      error: { code: -32000 },
    });
    expect(events).not.toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ requestId: 801 }),
      }),
    );

    process.emitData(
      JSON.stringify({
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "file-1",
            type: "fileChange",
            status: "inProgress",
            changes: [
              {
                path: path.join(TEST_WORKSPACE, "notes/example.txt"),
                kind: { type: "update", move_path: null },
                diff: "+ hello",
              },
            ],
          },
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 802,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "file-1",
          reason: "write outside",
          grantRoot: "/tmp/outside.txt",
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process.writes.find((item) => item.id === 802)).toMatchObject({
      error: { code: -32000 },
    });

    process.emitData(
      JSON.stringify({
        id: 803,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "missing-file",
          reason: "missing details",
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 804,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "question-1",
          questions: [],
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 805,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "command-network",
          reason: "network",
          command: "curl https://example.com",
          networkApprovalContext: { host: "example.com" },
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const id of [803, 804, 805]) {
      expect(process.writes.find((item) => item.id === id)).toMatchObject({
        error: { code: -32000 },
      });
    }

    process.emitData(
      JSON.stringify({
        id: 806,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "file-1",
          reason: "update note",
          grantRoot: path.join(TEST_WORKSPACE, "notes"),
          availableDecisions: ["accept", "decline", "acceptForSession"],
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process.writes.find((item) => item.id === 806)).toMatchObject({
      error: { code: -32000 },
    });

    process.emitData(
      JSON.stringify({
        id: 807,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "file-1",
          reason: "update note",
          availableDecisions: ["accept", "decline"],
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "approval-requested",
          summary: "update note",
          affectedPaths: ["notes/example.txt"],
          diff: "+ hello",
        }),
      }),
    );
    await manager.dispose();
  });

  it("binds turn events, approvals, and interrupts to the initiating renderer", async () => {
    const process = new FakeProcess();
    const targetedEvents: Array<{ ownerId: number; payload: unknown }> = [];
    const broadcast = vi.fn();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getAllowApprovals: async () => true,
      broadcast,
      sendToOwner: (ownerId, _channel, payload) =>
        targetedEvents.push({ ownerId, payload }),
    });
    const owner = manager.handlersForOwner(11);
    const other = manager.handlersForOwner(12);

    await owner.codex_app_start_turn(input("owned-turn"));
    expect(broadcast).not.toHaveBeenCalled();
    expect(targetedEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ ownerId: 11 })]),
    );

    process.emitData(
      JSON.stringify({
        id: 698,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          itemId: "missing-turn-id",
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "owned-file",
            type: "fileChange",
            status: "inProgress",
            changes: [
              {
                path: path.join(TEST_WORKSPACE, "package.json"),
                kind: { type: "update", move_path: null },
                diff: "+ owned",
              },
            ],
          },
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 699,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "owned-file",
          availableDecisions: ["accept", "decline"],
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process.writes.find((item) => item.id === 698)).toMatchObject({
      error: { code: -32000 },
    });
    expect(targetedEvents).toContainEqual(
      expect.objectContaining({
        ownerId: 11,
        payload: expect.objectContaining({
          event: expect.objectContaining({
            type: "approval-requested",
            requestId: 699,
          }),
        }),
      }),
    );

    const responseArgs = {
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-owned-turn",
      requestId: 699,
      decision: "accept",
    };
    await expect(
      other.codex_app_respond_to_request(responseArgs),
    ).rejects.toThrow("authority mismatch");
    await owner.codex_app_respond_to_request(responseArgs);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process.writes.find((item) => item.id === 699)).toMatchObject({
      result: { decision: "accept" },
    });

    const interruptArgs = {
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-owned-turn",
    };
    await expect(other.codex_app_interrupt_turn(interruptArgs)).rejects.toThrow(
      "authority mismatch",
    );
    await owner.codex_app_interrupt_turn(interruptArgs);
    expect(
      process.writes.filter((item) => item.method === "turn/interrupt"),
    ).toHaveLength(1);
    await manager.dispose();
  });

  it("fails closed when an approval outlives its renderer deadline", async () => {
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getAllowApprovals: async () => true,
      approvalTimeoutMs: 5,
    });
    await manager.startTurn(input("approval-timeout"));
    process.emitData(
      JSON.stringify({
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "timed-file",
            type: "fileChange",
            status: "inProgress",
            changes: [
              {
                path: path.join(TEST_WORKSPACE, "package.json"),
                kind: { type: "update", move_path: null },
                diff: "+ timeout",
              },
            ],
          },
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 710,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "timed-file",
          availableDecisions: ["accept", "decline"],
        },
      }) + "\n",
    );

    await vi.waitFor(() =>
      expect(process.writes.find((item) => item.id === 710)).toMatchObject({
        error: { code: -32000, message: expect.stringContaining("timed out") },
      }),
    );
    await expect(
      manager.respondToServerRequest({
        projectId: "p1",
        sessionId: "s1",
        grimodexTurnId: "grim-approval-timeout",
        requestId: 710,
        decision: "accept",
      }),
    ).rejects.toThrow("Unknown Codex server request");
    await manager.dispose();
  });

  it("does not accept a request consumed while path validation is awaiting", async () => {
    const process = new FakeProcess();
    const events: unknown[] = [];
    let deferValidation = false;
    let releaseValidation!: () => void;
    let markValidationStarted!: () => void;
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const validationStarted = new Promise<void>((resolve) => {
      markValidationStarted = resolve;
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => {
        if (deferValidation) {
          markValidationStarted();
          await validationGate;
        }
        return TEST_WORKSPACE;
      },
      getAllowApprovals: async () => true,
      broadcast: (_channel, payload) => events.push(payload),
    });
    await manager.startTurn(input("approval-validation-race"));
    process.emitData(
      JSON.stringify({
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "racing-file",
            type: "fileChange",
            status: "inProgress",
            changes: [
              {
                path: path.join(TEST_WORKSPACE, "package.json"),
                kind: { type: "update", move_path: null },
                diff: "+ racing",
              },
            ],
          },
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 711,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "racing-file",
          availableDecisions: ["accept", "decline"],
        },
      }) + "\n",
    );
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({ requestId: 711 }),
        }),
      ),
    );

    const response = {
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-approval-validation-race",
      requestId: 711,
    };
    deferValidation = true;
    const accept = manager.respondToServerRequest({
      ...response,
      decision: "accept",
    });
    await validationStarted;
    await manager.respondToServerRequest({
      ...response,
      decision: "decline",
    });
    releaseValidation();

    await expect(accept).rejects.toThrow("no longer pending");
    await vi.waitFor(() =>
      expect(process.writes.find((item) => item.id === 711)).toMatchObject({
        result: { decision: "decline" },
      }),
    );
    await manager.dispose();
  });

  it("terminates an owned turn when its renderer is destroyed", async () => {
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      sendToOwner: vi.fn(),
    });
    await manager.startTurn(input("owner-destroyed"), 41);

    await manager.handleOwnerDestroyed(41);

    expect(process.disposeCalls).toBeGreaterThan(0);
    await expect(
      manager.interruptTurn(
        {
          projectId: "p1",
          sessionId: "s1",
          grimodexTurnId: "grim-owner-destroyed",
        },
        41,
      ),
    ).rejects.toThrow("not active");
    await manager.dispose();
  });

  it("rejects file moves and symlinked paths that resolve outside the workspace", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "grimodex-approval-"));
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    symlinkSync(outside, path.join(workspace, "linked-outside"), "dir");
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => workspace,
      getAllowApprovals: async () => true,
    });

    try {
      await manager.startTurn({
        ...input("rev-path-escape"),
        expectedWorkspacePath: workspace,
      });
      for (const [itemId, change] of [
        [
          "move-outside",
          {
            path: path.join(workspace, "source.txt"),
            kind: {
              type: "update",
              move_path: path.join(outside, "moved.txt"),
            },
            diff: "+ moved",
          },
        ],
        [
          "symlink-outside",
          {
            path: path.join(workspace, "linked-outside/escaped.txt"),
            kind: { type: "update", move_path: null },
            diff: "+ escaped",
          },
        ],
      ] as const) {
        process.emitData(
          JSON.stringify({
            method: "item/started",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: {
                id: itemId,
                type: "fileChange",
                status: "inProgress",
                changes: [change],
              },
            },
          }) + "\n",
        );
      }
      for (const [id, itemId] of [
        [901, "move-outside"],
        [902, "symlink-outside"],
      ] as const) {
        process.emitData(
          JSON.stringify({
            id,
            method: "item/fileChange/requestApproval",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId,
              reason: "unsafe path",
            },
          }) + "\n",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const id of [901, 902]) {
        expect(process.writes.find((item) => item.id === id)).toMatchObject({
          error: { code: -32000 },
        });
      }
    } finally {
      await manager.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("revalidates file paths when an approval is accepted", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "grimodex-approval-race-"));
    const canonicalWorkspace = path.join(root, "workspace-real");
    const workspace = path.join(root, "workspace");
    const inside = path.join(canonicalWorkspace, "inside");
    const outside = path.join(root, "outside");
    mkdirSync(canonicalWorkspace);
    mkdirSync(inside);
    mkdirSync(outside);
    symlinkSync(canonicalWorkspace, workspace, "dir");
    const linked = path.join(workspace, "linked");
    symlinkSync(inside, linked, "dir");
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => workspace,
      getAllowApprovals: async () => true,
    });

    try {
      await manager.startTurn({
        ...input("approval-race"),
        expectedWorkspacePath: workspace,
      });
      process.emitData(
        JSON.stringify({
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "file-race",
              type: "fileChange",
              status: "inProgress",
              changes: [
                {
                  path: path.join(linked, "note.txt"),
                  kind: { type: "update", move_path: null },
                  diff: "+ raced",
                },
              ],
            },
          },
        }) + "\n",
      );
      process.emitData(
        JSON.stringify({
          id: 903,
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "file-race",
            availableDecisions: ["accept", "decline"],
          },
        }) + "\n",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      rmSync(linked);
      symlinkSync(outside, linked, "dir");

      await expect(
        manager.respondToServerRequest({
          projectId: "p1",
          sessionId: "s1",
          grimodexTurnId: "grim-approval-race",
          requestId: 903,
          decision: "accept",
        }),
      ).rejects.toThrow("outside the active workspace");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(process.writes.find((item) => item.id === 903)).toMatchObject({
        error: { code: -32000 },
      });
    } finally {
      await manager.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("correlates an early turn/started event and keeps retryable errors active", async () => {
    const process = new FakeProcess();
    process.emitTurnStartedBeforeResponse = true;
    const events: Array<Record<string, unknown>> = [];
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      broadcast: (_channel, payload) =>
        events.push(payload as Record<string, unknown>),
    });

    await manager.startTurn(input("early"));
    expect(events).toContainEqual(
      expect.objectContaining({
        codexTurnId: "turn-1",
        event: { type: "turn-started", turnId: "turn-1" },
      }),
    );

    process.emitData(
      JSON.stringify({
        method: "error",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          willRetry: true,
          error: { message: "temporary disconnect" },
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: "continued",
        },
      }) + "\n",
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn-error",
          retryable: true,
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: { type: "text-delta", delta: "continued" },
      }),
    );
    await manager.dispose();
  });

  it("fails closed when cached file-change details exceed the path limit", async () => {
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getAllowApprovals: async () => true,
    });
    await manager.startTurn(input("oversized-file"));

    process.emitData(
      JSON.stringify({
        method: "item/fileChange/patchUpdated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "file-many",
          changes: Array.from({ length: 257 }, (_, index) => ({
            path:
              index === 256
                ? "/tmp/hidden-outside.txt"
                : path.join(TEST_WORKSPACE, `file-${index}.txt`),
            kind: { type: "update", move_path: null },
            diff: "+ value",
          })),
        },
      }) + "\n",
    );
    process.emitData(
      JSON.stringify({
        id: 900,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "file-many",
          reason: "many files",
        },
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(process.writes.find((item) => item.id === 900)).toMatchObject({
      error: { code: -32000 },
    });
    await manager.dispose();
  });

  it("cancels before turn/start and interrupts when cancellation wins its response", async () => {
    let resolveWorkspace!: (workspace: string) => void;
    const firstProcess = new FakeProcess();
    const firstManager = createCodexAppServerManager({
      createProcess: () => firstProcess,
      threadBindings: createBindings(),
      getWorkspacePath: () =>
        new Promise((resolve) => {
          resolveWorkspace = resolve;
        }),
    });
    const cancelledBeforeStart = firstManager.startTurn(input("cancel-early"));
    await vi.waitFor(() => expect(resolveWorkspace).toBeTypeOf("function"));
    await firstManager.interruptTurn({
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-cancel-early",
    });
    resolveWorkspace(TEST_WORKSPACE);
    await expect(cancelledBeforeStart).rejects.toThrow(
      "interrupted before it started",
    );
    expect(
      firstProcess.writes.some((item) => item.method === "turn/start"),
    ).toBe(false);
    await firstManager.dispose();

    const secondProcess = new FakeProcess();
    secondProcess.deferTurnStartResponse = true;
    const secondManager = createCodexAppServerManager({
      createProcess: () => secondProcess,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    const cancelledAfterRequest = secondManager.startTurn(input("cancel-late"));
    await vi.waitFor(() =>
      expect(
        secondProcess.writes.some((item) => item.method === "turn/start"),
      ).toBe(true),
    );
    await secondManager.interruptTurn({
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-cancel-late",
    });
    secondProcess.releaseTurnStartResponses();
    await expect(cancelledAfterRequest).resolves.toMatchObject({
      codexTurnId: "turn-1",
    });
    expect(
      secondProcess.writes.filter((item) => item.method === "turn/interrupt"),
    ).toHaveLength(1);
    await secondManager.dispose();
  });

  it("archives a newly-created thread when cancellation wins thread/start", async () => {
    const process = new FakeProcess();
    process.deferThreadStartResponse = true;
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    const starting = manager.startTurn(input("cancel-thread-start"));
    await vi.waitFor(() =>
      expect(
        process.writes.some((item) => item.method === "thread/start"),
      ).toBe(true),
    );
    await manager.interruptTurn({
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-cancel-thread-start",
    });
    process.releaseThreadStartResponses();

    await expect(starting).rejects.toThrow("interrupted before it started");
    await vi.waitFor(() =>
      expect(
        process.writes.filter((item) => item.method === "thread/archive"),
      ).toHaveLength(1),
    );
    expect(process.writes.some((item) => item.method === "turn/start")).toBe(
      false,
    );
    await manager.dispose();
  });

  it("rejects binding preflight failures before turn/start", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    bindings.upsert = async () => {
      expect(process.writes.some((item) => item.method === "turn/start")).toBe(
        false,
      );
      throw new Error("binding write failed");
    };
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      manager.handlers.codex_app_start_turn(input("binding-failure")),
    ).resolves.toEqual({
      status: "rejected-before-turn",
      code: "CODEX_APP_SERVER_PRE_TURN",
      message: "binding write failed",
    });
    expect(process.writes.some((item) => item.method === "turn/start")).toBe(
      false,
    );
    await vi.waitFor(() =>
      expect(
        process.writes.filter((item) => item.method === "thread/archive"),
      ).toHaveLength(1),
    );
    await manager.dispose();
  });

  it("rejects conflicting response ids without losing the authoritative active turn", async () => {
    const process = new FakeProcess();
    process.emitTurnStartedBeforeResponse = true;
    process.earlyTurnStartedIdOverride = "turn-authoritative";
    process.turnResponseIdOverride = "turn-conflict";
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(
      manager.startTurn(input("conflicting-turn-id")),
    ).rejects.toThrow("conflicting turn ids");
    await manager.interruptTurn({
      projectId: "p1",
      sessionId: "s1",
      grimodexTurnId: "grim-conflicting-turn-id",
    });
    expect(
      process.writes.find((item) => item.method === "turn/interrupt")?.params,
    ).toMatchObject({ turnId: "turn-authoritative" });
    await manager.dispose();
  });

  it("rejects a mismatched resumed thread id", async () => {
    const process = new FakeProcess();
    process.resumeThreadIdOverride = "thread-other";
    const bindings = createBindings();
    bindings.rows.set("p1/s1/codex-app-server", {
      projectId: "p1",
      sessionId: "s1",
      runtime: "codex-app-server",
      externalThreadId: "thread-bound",
      historyRevision: "resume-revision",
      lastTurnId: "turn-old",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(manager.startTurn(input("resume-revision"))).rejects.toThrow(
      "unexpected thread",
    );
    expect(process.writes.some((item) => item.method === "turn/start")).toBe(
      false,
    );
    await manager.dispose();
  });

  it("refuses to archive a session while its Codex turn is active", async () => {
    const process = new FakeProcess();
    const bindings = createBindings();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: bindings,
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    await manager.startTurn(input("archive-active"));

    await expect(
      manager.archiveSessionThread({
        projectId: "p1",
        sessionId: "s1",
        expectedWorkspacePath: TEST_WORKSPACE,
      }),
    ).rejects.toThrow("while its turn is active");
    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    await manager.archiveSessionThread({
      projectId: "p1",
      sessionId: "s1",
      expectedWorkspacePath: TEST_WORKSPACE,
    });
    expect(bindings.rows.size).toBe(0);
    await manager.dispose();
  });

  it("terminates active turns before a workspace-open event can swap databases", async () => {
    const process = new FakeProcess();
    const events: unknown[] = [];
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      broadcast: (_channel, payload) => events.push(payload),
    });
    await manager.startTurn(input("workspace-open"));

    await manager.handleWorkspaceChanged();

    expect(process.disposeCalls).toBeGreaterThan(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn-error",
          code: "CODEX_APP_SERVER_CONNECTION_CLOSED",
        }),
      }),
    );
    await expect(
      manager.interruptTurn({
        projectId: "p1",
        sessionId: "s1",
        grimodexTurnId: "grim-workspace-open",
      }),
    ).rejects.toThrow("not active");
    await manager.dispose();
  });

  it("disposes a process when manager shutdown wins async creation", async () => {
    let resolveProcess!: (process: FakeProcess) => void;
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () =>
        new Promise((resolve) => {
          resolveProcess = resolve;
        }),
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    const listing = manager.listModels();
    await vi.waitFor(() => expect(resolveProcess).toBeTypeOf("function"));
    const disposing = manager.dispose();
    resolveProcess(process);

    await disposing;
    await expect(listing).rejects.toThrow("manager is disposed");
    expect(process.startCalls).toBe(0);
    expect(process.disposeCalls).toBeGreaterThanOrEqual(1);
  });

  it("quiesces a pending app-server start before the child can start", async () => {
    let resolveProcess!: (process: FakeProcess) => void;
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () =>
        new Promise((resolve) => {
          resolveProcess = resolve;
        }),
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    const listing = manager.listModels();
    await vi.waitFor(() => expect(resolveProcess).toBeTypeOf("function"));
    const quiescing = manager.quiesceForProfileEgress();
    resolveProcess(process);

    await quiescing;
    await expect(listing).rejects.toThrow("manager is disposed");
    expect(process.startCalls).toBe(0);
    expect(process.disposeCalls).toBeGreaterThanOrEqual(1);
  });

  it("quiesces an active app-server turn before activation resolves", async () => {
    const process = new FakeProcess();
    const events: unknown[] = [];
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      broadcast: (_channel, payload) => events.push(payload),
    });
    await manager.startTurn(input("profile-egress-quiesce"));

    await manager.quiesceForProfileEgress();
    expect(process.disposeCalls).toBeGreaterThan(0);
    const eventCount = events.length;
    process.emitData(
      JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
      }) + "\n",
    );
    expect(events).toHaveLength(eventCount);
  });

  it("quiesces an in-flight turn start before turn/start dispatch", async () => {
    const process = new FakeProcess();
    let resolveMcp!: (value: null) => void;
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
      getReadOnlyMcpServer: async () =>
        new Promise((resolve) => {
          resolveMcp = resolve;
        }),
    });
    const starting = manager.startTurn(input("profile-egress-start"));
    await vi.waitFor(() => expect(resolveMcp).toBeTypeOf("function"));

    let quiesced = false;
    const quiescing = manager.quiesceForProfileEgress().then(() => {
      quiesced = true;
    });
    expect(quiesced).toBe(false);
    resolveMcp(null);
    await expect(starting).rejects.toThrow(/disposed|connection|interrupted/i);
    await quiescing;
    expect(quiesced).toBe(true);
    expect(
      process.writes.some((request) => request.method === "thread/start"),
    ).toBe(false);
    expect(
      process.writes.some((request) => request.method === "turn/start"),
    ).toBe(false);
  });

  it("disposes the ready process after malformed server output", async () => {
    const process = new FakeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    await manager.listModels();

    process.emitData("not-json\n");
    await vi.waitFor(() => expect(process.disposeCalls).toBeGreaterThan(0));
    expect(manager.getStatus()).toMatchObject({ state: "failed" });
    await manager.dispose();
  });

  it("awaits an unexpected process teardown and propagates an unconfirmed close", async () => {
    const process = new DeferredDisposeProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    await manager.listModels();

    process.emitClose(new Error("app-server closed unexpectedly"));
    await vi.waitFor(() => expect(process.disposeCalls).toBe(1));

    let quiesced = false;
    const quiescing = manager.quiesceForProfileEgress().then(() => {
      quiesced = true;
    });
    await Promise.resolve();
    expect(quiesced).toBe(false);

    process.failDispose(new Error("termination unconfirmed"));
    await expect(quiescing).rejects.toThrow("termination unconfirmed");
    expect(quiesced).toBe(false);
  });

  it("does not resolve profile quiescence after a detector termination failure", async () => {
    const process = new DeferredStartTerminationProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });
    const listing = manager.listModels();
    await vi.waitFor(() => expect(process.startCalls).toBe(1));

    let quiesced = false;
    const quiescing = manager.quiesceForProfileEgress().then(() => {
      quiesced = true;
    });
    await Promise.resolve();
    expect(quiesced).toBe(false);

    process.failStart(
      new CodexAppServerTerminationUnconfirmedError(
        "Codex CLI detector child termination was not confirmed",
      ),
    );
    await expect(listing).rejects.toThrow(
      "Codex CLI detector child termination was not confirmed",
    );
    await expect(quiescing).rejects.toThrow(
      "Codex CLI detector child termination was not confirmed",
    );
    expect(quiesced).toBe(false);
  });

  it("does not make an ordinary start failure sticky for profile quiescence", async () => {
    const process = new FailingStartProcess();
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(manager.listModels()).rejects.toThrow(
      /executable was not found/,
    );
    await expect(manager.quiesceForProfileEgress()).resolves.toBeUndefined();
  });

  it("does not make a dispose-only detector failure sticky for profile quiescence", async () => {
    const process = new FailingStartProcess(
      new Error("detector dispose failed"),
    );
    const manager = createCodexAppServerManager({
      createProcess: () => process,
      threadBindings: createBindings(),
      getWorkspacePath: async () => TEST_WORKSPACE,
    });

    await expect(manager.listModels()).rejects.toThrow(
      "detector dispose failed",
    );
    await expect(manager.quiesceForProfileEgress()).resolves.toBeUndefined();
  });
});

describe("認証の読みの間に始まった作り直し", () => {
  it("合流した送信は、1 回作り直せる", async () => {
    const { manager, first, second, create, send } = scenario();
    await manager.listModels();
    const third = new FakeProcess();
    create.mockReturnValueOnce(second).mockReturnValueOnce(third);
    vi.spyOn(second, "start").mockImplementation(async () => {
      await FakeProcess.prototype.start.call(second);
      writeAuth("sk-fake-C");
    });
    changeAuth();
    const original = vi.mocked(readAuthIdentity).getMockImplementation()!;
    const entered = barrier();
    const resume = barrier();
    vi.mocked(readAuthIdentity).mockImplementationOnce(async (source) => {
      entered.release();
      await resume.wait;
      return original(source);
    });
    const joinedResult = manager.startTurn(otherTurn).then(
      () => "sent",
      (error: unknown) => (error as Error).message,
    );
    await entered.wait;
    await expect(send()).rejects.toMatchObject(unavailable);
    resume.release();
    expect(await joinedResult).toBe("sent");
    expect(create).toHaveBeenCalledTimes(3);
    expect([turns(first), turns(second), turns(third)]).toEqual([0, 0, 1]);
    await manager.dispose();
  });
});
