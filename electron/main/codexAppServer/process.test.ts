import { EventEmitter, once } from "node:events";
import { spawn as spawnNode } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import nodeProcess from "node:process";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { dispatchInvoke } from "../../shared/ipcContract.js";
import { createNodeCliProcessRunner, type CliProcessRunner } from "../cliAi.js";
import {
  defaultSettings,
  unsupportedSettings,
} from "../codexChatSettingsCases.testSupport.js";
import { createCodexAppServerManager } from "./manager.js";
import {
  CodexAppServerProcess,
  CodexAppServerTerminationUnconfirmedError,
} from "./process.js";
import { JsonRpcConnection } from "./jsonRpcConnection.js";

// electron の試験設定は 1 本の上限が既定の 5 秒。waitFor10s の 10 秒を効かせるため、この file だけ 30 秒にする。
vi.setConfig({ testTimeout: 30_000 });

// vi.waitFor の既定の上限（1 秒）を 10 秒にした待ち。確かめる内容は callback のまま。
const waitFor10s = <T>(callback: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(callback, { timeout: 10_000 });

const temporaryRoots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "grimodex-codex-process-"));
  temporaryRoots.push(root);
  return root;
}

async function temporaryHomeOptions() {
  const root = await temporaryRoot();
  const sourceCodexHomeDir = path.join(root, "source-codex-home");
  await mkdir(sourceCodexHomeDir);
  await writeFile(
    path.join(sourceCodexHomeDir, "auth.json"),
    JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fake-A" }),
  );
  return {
    chatLaunchBaseDir: root,
    codexHomeDir: path.join(root, "isolated-codex-home"),
    sourceCodexHomeDir,
  };
}

function spawnedChild(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 12345,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

function trustedFileOptions() {
  const runner = {
    run: vi.fn<CliProcessRunner["run"]>().mockResolvedValue({
      exitCode: 0,
      signal: null,
      stdout: "apps stable true",
      stderr: "",
    }),
    start: vi.fn(),
    disposeAll: vi.fn(),
    quiesceForProfileEgress: vi.fn(async () => {}),
  };
  return {
    runner,
    resolveExecutable: async () => "/opt/codex",
    realPath: async (candidate: string) => candidate,
    isFile: async () => true,
    hashFile: async () => "sha256",
  };
}

describe("CodexAppServerProcess", () => {
  it.each([
    {
      label: "該当あり",
      stdout: "apps stable true\nview_image stable false",
      flags: ["--disable", "view_image"],
    },
    { label: "該当なし", stdout: "apps stable true", flags: [] },
  ])("版ごとの起動の指定: $label", async ({ stdout, flags }) => {
    const home = await temporaryHomeOptions();
    const file = trustedFileOptions();
    const { runner } = file;
    runner.run.mockResolvedValue({
      exitCode: 0,
      signal: null,
      stdout,
      stderr: "view_image stable true",
    });
    const spawn = vi.fn((..._args: unknown[]) => spawnedChild());
    const server = new CodexAppServerProcess({
      ...file,
      ...home,
      realPath: async () => "/canonical/codex",
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });
    await server.start();
    await server.start();
    expect(runner.run).toHaveBeenCalledExactlyOnceWith(
      {
        kind: "codex",
        executable: "/canonical/codex",
        args: ["features", "list"],
        cwd: home.codexHomeDir,
        codexHome: home.codexHomeDir,
      },
      { timeoutMs: 8_000, maxOutputBytes: 64 * 1024 },
    );
    expect(runner.disposeAll).toHaveBeenCalledOnce();
    expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      "/canonical/codex",
      ["app-server", "--strict-config", ...flags, "--listen", "stdio://"],
      expect.objectContaining({ cwd: home.codexHomeDir }),
    );
  });

  it.each([
    {
      label: "exit 1",
      exitCode: 1,
      error: null,
      stdout: "view_image stable true",
    },
    {
      label: "時間切れ",
      exitCode: 0,
      error: "CLI command timed out after 8000ms",
      stdout: "",
    },
    {
      label: "出力上限",
      exitCode: 0,
      error: "CLI command output exceeds limit",
      stdout: "",
    },
    { label: "行の無い一覧", exitCode: 0, error: null, stdout: "" },
  ])(
    "機能一覧を確かめられない時は起動せず断る: $label",
    async ({ exitCode, error, stdout }) => {
      const home = await temporaryHomeOptions();
      const file = trustedFileOptions();
      const { runner } = file;
      if (error) runner.run.mockRejectedValue(new Error(error));
      else
        runner.run.mockResolvedValue({
          exitCode,
          signal: null,
          stdout,
          stderr: "",
        });
      const spawn = vi.fn((..._args: unknown[]) => spawnedChild());
      const server = new CodexAppServerProcess({
        ...file,
        ...home,
        realPath: async () => "/canonical/codex",
        authorizeExecutable: async () => true,
        spawn: spawn as never,
      });
      await expect(server.start()).rejects.toThrow(
        "CLI_CODEX_FEATURES_UNVERIFIED",
      );
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.runIf(nodeProcess.platform !== "win32")(
    "一覧取得は利用者の CODEX_HOME を読まず、隔離設定の場所で走る",
    async () => {
      const home = await temporaryHomeOptions();
      const executable = path.join(path.dirname(home.codexHomeDir), "codex");
      await writeFile(
        executable,
        `#!/bin/sh
[ "$*" = "features list" ] && [ "$CODEX_HOME" -ef . ] && echo 'view_image stable true'
`,
        { mode: 0o700 },
      );
      const spawn = vi.fn((..._args: unknown[]) => spawnedChild());
      const server = new CodexAppServerProcess({
        ...home,
        getConfiguredExecutable: async () => executable,
        authorizeExecutable: async () => true,
        runner: createNodeCliProcessRunner(),
        spawn: spawn as never,
      });
      const userHome = path.join(
        path.dirname(home.codexHomeDir),
        "user-codex-home",
      );
      vi.stubEnv("CODEX_HOME", userHome);
      try {
        await server.start();
      } finally {
        vi.unstubAllEnvs();
      }
      expect(spawn.mock.calls[0][1]).toEqual([
        "app-server",
        "--strict-config",
        "--disable",
        "view_image",
        "--listen",
        "stdio://",
      ]);
    },
  );

  it.each(["close", "dispose"] as const)(
    "一覧取得中の %s 後は起動しない",
    async (stop) => {
      const file = trustedFileOptions();
      const spawn = vi.fn(() => spawnedChild());
      const server = new CodexAppServerProcess({
        ...file,
        ...(await temporaryHomeOptions()),
        authorizeExecutable: async () => true,
        spawn: spawn as never,
      });
      file.runner.run.mockImplementationOnce(async () => {
        await server[stop]();
        throw new Error("stopped");
      });
      await expect(server.start()).rejects.toThrow(
        "Codex app-server process is disposed",
      );
      expect(file.runner.disposeAll).toHaveBeenCalledTimes(2);
      expect(file.runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("一覧取得中に版が変われば再承認も起動もしない", async () => {
    const file = trustedFileOptions();
    const authorizeExecutable = vi.fn(async () => true);
    const spawn = vi.fn(() => spawnedChild());
    const server = new CodexAppServerProcess({
      ...file,
      ...(await temporaryHomeOptions()),
      hashFile: async () =>
        file.runner.run.mock.calls.length ? "second" : "first",
      authorizeExecutable,
      spawn: spawn as never,
    });
    await expect(server.start()).rejects.toThrow(
      "Codex CLI executable changed after authorization",
    );
    expect(file.runner.run).toHaveBeenCalledOnce();
    expect(authorizeExecutable).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });

  async function setupFeatureListTurn(
    platform = nodeProcess.platform,
    forceKillAfterMs = 1,
  ) {
    const file = trustedFileOptions();
    const resolveExecutable = vi.fn(file.resolveExecutable);
    const home = await temporaryHomeOptions();
    const spawn = vi.fn();
    const authorizeExecutable = vi.fn(async () => true);
    const methods: string[] = [];
    const createProcess = vi.fn(() => {
      const server = new CodexAppServerProcess({
        ...file,
        ...home,
        platform,
        resolveExecutable,
        authorizeExecutable,
        forceKillAfterMs,
        spawn: spawn as never,
      });
      const write = server.write.bind(server);
      vi.spyOn(server, "write").mockImplementation((line) => {
        methods.push(JSON.parse(line).method);
        write(line);
      });
      return server;
    });
    const manager = createCodexAppServerManager({
      ...home,
      platform,
      createProcess,
      getWorkspacePath: async () => nodeProcess.cwd(),
      threadBindings: {
        get: vi.fn(async () => null),
        upsert: vi.fn(),
        advanceHistoryRevision: vi.fn(),
        delete: vi.fn(),
      },
    });
    const deps = { backend: null, shell: manager.handlers };
    const startTurn = (model?: string, grimodexTurnId = "g1") =>
      dispatchInvoke(
        "codex_app_start_turn",
        {
          model,
          projectId: "p1",
          sessionId: "s1",
          expectedWorkspacePath: nodeProcess.cwd(),
          grimodexTurnId,
          clientUserMessageId: "user-1",
          contextPacket: "context",
          historyRevision: "r1",
          userMessage: "質問",
        },
        deps,
      );
    return {
      file,
      home,
      config: path.join(home.sourceCodexHomeDir, "config.toml"),
      auth: path.join(home.sourceCodexHomeDir, "auth.json"),
      methods,
      resolveExecutable,
      spawn,
      authorizeExecutable,
      createProcess,
      manager,
      deps,
      startTurn,
    };
  }

  const unsupported = "CLI_CODEX_SETTINGS_UNSUPPORTED";
  type Launch = Awaited<ReturnType<typeof setupFeatureListTurn>>;

  async function expectLaunchReason(h: Launch, message = unsupported) {
    const result = await h.startTurn();
    await h.manager.dispose();
    const content = h.methods.filter((method) =>
      [
        "thread/start",
        "thread/resume",
        "turn/start",
        "thread/name/set",
      ].includes(method),
    );
    expect(h.spawn.mock.calls.length + content.length).toBe(0);
    expect(h.resolveExecutable).not.toHaveBeenCalled();
    expect(h.authorizeExecutable).not.toHaveBeenCalled();
    expect(h.file.runner.run).not.toHaveBeenCalled();
    expect(existsSync(h.home.codexHomeDir)).toBe(false);
    expect(result).toEqual({
      ok: true,
      value: {
        status: "rejected-before-turn",
        code: "CODEX_APP_SERVER_PRE_TURN",
        message,
      },
    });
  }

  it.each(unsupportedSettings)("起動前の config の確認 %#", async (text) => {
    const h = await setupFeatureListTurn();
    await writeFile(h.config, text);
    await expectLaunchReason(h);
  });

  it.each(["上限", "ディレクトリ", "UTF-8", "auth なし"])(
    "起動前のファイルの確認: %s",
    async (kind) => {
      const h = await setupFeatureListTurn();
      if (kind === "上限")
        await writeFile(h.config, " ".repeat(1024 * 1024 + 1));
      if (kind === "ディレクトリ") await mkdir(h.config);
      if (kind === "UTF-8") await writeFile(h.config, Buffer.from([0xff]));
      if (kind === "auth なし") await rm(h.auth);
      await expectLaunchReason(
        h,
        kind === "auth なし" ? "CLI_CODEX_SIGN_IN_REQUIRED" : unsupported,
      );
    },
  );

  it.each(["win32", "darwin", "linux"] as const)(
    "起動前の managed_config.toml の確認: %s",
    async (platform) => {
      const h = await setupFeatureListTurn(platform);
      await writeFile(
        path.join(h.home.sourceCodexHomeDir, "managed_config.toml"),
        "",
      );
      if (platform === "win32") return expectLaunchReason(h);
      h.authorizeExecutable.mockResolvedValue(false);
      await h.startTurn();
      expect(h.authorizeExecutable).toHaveBeenCalledOnce();
      await h.manager.dispose();
    },
  );

  it.each(defaultSettings)("起動前の既定の指定 %#", async (text) => {
    const h = await setupFeatureListTurn();
    if (text) await writeFile(h.config, text);
    h.authorizeExecutable.mockResolvedValue(false);
    await h.startTurn();
    expect(h.authorizeExecutable).toHaveBeenCalledOnce();
    await h.manager.dispose();
  });

  it("起動前の確認中に dispose した時は停止の理由を返す", async () => {
    const getConfiguredExecutable = vi.fn(async () => null);
    const server = new CodexAppServerProcess({
      ...(await temporaryHomeOptions()),
      getConfiguredExecutable,
    });
    const starting = server.start();
    await server.dispose();
    await expect(starting).rejects.toThrow(
      "Codex app-server process is disposed",
    );
    expect(getConfiguredExecutable).not.toHaveBeenCalled();
  });

  describe("利用者側に認証が無い時の隔離側の認証の写し", () => {
    const signInRefusal = {
      ok: true,
      value: {
        status: "rejected-before-turn",
        code: "CODEX_APP_SERVER_PRE_TURN",
        message: "CLI_CODEX_SIGN_IN_REQUIRED",
      },
    };

    // 利用者側には auth.json を置かず、以前の起動で作った写しが隔離 home にある状態を作る。
    async function launchWithStaleCopy() {
      const h = await setupFeatureListTurn();
      await rm(h.auth);
      await mkdir(h.home.codexHomeDir, { recursive: true });
      const copy = path.join(h.home.codexHomeDir, "auth.json");
      return { ...h, copy };
    }

    it("写しを断る前に消し、利用者側の home は変えない", async () => {
      const h = await launchWithStaleCopy();
      await writeFile(h.copy, '{"copied":true}');
      await writeFile(h.config, defaultSettings[1] ?? "");
      const userEntries = await readdir(h.home.sourceCodexHomeDir);
      const userConfig = await readFile(h.config, "utf8");

      await expect(h.startTurn()).resolves.toEqual(signInRefusal);
      await h.manager.dispose();

      expect(existsSync(h.copy)).toBe(false);
      expect(await readdir(h.home.sourceCodexHomeDir)).toEqual(userEntries);
      expect(await readFile(h.config, "utf8")).toBe(userConfig);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(h.resolveExecutable).not.toHaveBeenCalled();
      expect(h.authorizeExecutable).not.toHaveBeenCalled();
      expect(h.methods).toEqual([]);
    });

    it("設定で断る時は、写しに触れない", async () => {
      const h = await launchWithStaleCopy();
      await writeFile(h.copy, '{"copied":true}');
      await writeFile(h.config, unsupportedSettings[0] ?? "");

      await expect(h.startTurn()).resolves.toEqual({
        ok: true,
        value: {
          status: "rejected-before-turn",
          code: "CODEX_APP_SERVER_PRE_TURN",
          message: "CLI_CODEX_SETTINGS_UNSUPPORTED",
        },
      });
      await h.manager.dispose();

      expect(await readFile(h.copy, "utf8")).toBe('{"copied":true}');
      expect(h.spawn).not.toHaveBeenCalled();
    });

    it("写しを消せない時も、同じ識別子で断り、子を起動しない", async () => {
      const h = await launchWithStaleCopy();
      // 通常の file でないものは削除の前の確認で拒まれ、削除が例外になる。
      await mkdir(h.copy);

      await expect(h.startTurn()).resolves.toEqual(signInRefusal);
      await h.manager.dispose();

      expect((await lstat(h.copy)).isDirectory()).toBe(true);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(h.resolveExecutable).not.toHaveBeenCalled();
      expect(h.authorizeExecutable).not.toHaveBeenCalled();
      expect(h.methods).toEqual([]);
    });
  });

  it("一覧を起動する時の model の確認", async () => {
    const h = await setupFeatureListTurn();
    await writeFile(h.config, 'model = "-x"');
    await expect(h.manager.listModels()).rejects.toThrow(unsupported);
    expect(h.resolveExecutable).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    await h.manager.dispose();
  });

  function useFixture(h: Launch) {
    const fixture = fileURLToPath(
      new URL("../../test-fixtures/fake-codex-app-server.mjs", import.meta.url),
    );
    h.spawn.mockImplementation(() =>
      spawnNode(nodeProcess.execPath, [fixture], {
        detached: nodeProcess.platform !== "win32",
        stdio: "pipe",
        env: {},
      }),
    );
  }

  it.each(["利用者側", "隔離側", "写しの条件", "承認の取消"])(
    "起動ごとの承認と写しの確認: %s",
    async (kind) => {
      const h = await setupFeatureListTurn(nodeProcess.platform, 2_000);
      useFixture(h);
      try {
        await h.manager.listModels();
        expect(h.authorizeExecutable).toHaveBeenCalledOnce();
        const copy = path.join(h.home.codexHomeDir, "auth.json");
        const changed = JSON.stringify({
          auth_mode: "apikey",
          OPENAI_API_KEY: "sk-fake-B",
        });
        await writeFile(kind === "隔離側" ? copy : h.auth, changed);
        if (kind === "写しの条件") {
          await rm(copy);
          await mkdir(copy);
        }
        if (kind === "承認の取消")
          h.authorizeExecutable.mockResolvedValue(false);
        const result = await h.startTurn();
        const count = kind === "隔離側" ? 1 : 2;
        expect(h.authorizeExecutable).toHaveBeenCalledTimes(count);
        const turns = h.methods.filter((method) => method === "turn/start");
        if (kind === "写しの条件" || kind === "承認の取消") {
          expect(h.spawn).toHaveBeenCalledOnce();
          expect(turns).toHaveLength(0);
          expect(result).toMatchObject({
            ok: true,
            value: {
              status: "rejected-before-turn",
              message: `Codex App Serverとの接続に失敗しました: ${h.manager.getStatus().lastError}`,
            },
          });
        } else {
          expect(h.spawn).toHaveBeenCalledTimes(count);
          expect(turns).toHaveLength(1);
          expect(result).toMatchObject({
            ok: true,
            value: { status: "started" },
          });
          expect((await readFile(copy, "utf8")) === changed).toBe(true);
        }
      } finally {
        await h.manager.dispose();
      }
    },
  );

  it("機能一覧の取得中に認証が替わった時は写しの識別で照合する", async () => {
    const h = await setupFeatureListTurn(nodeProcess.platform, 2_000);
    useFixture(h);
    const original = await readFile(h.auth);
    h.file.runner.run.mockImplementationOnce(async () => {
      await writeFile(
        h.auth,
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fake-B" }),
      );
      return {
        exitCode: 0,
        signal: null,
        stdout: "apps stable true",
        stderr: "",
      };
    });
    try {
      await expect(h.startTurn()).resolves.toMatchObject({
        ok: true,
        value: {
          status: "rejected-before-turn",
          message: "Codex App Server cannot start this turn right now.",
        },
      });
      expect(h.authorizeExecutable).toHaveBeenCalledOnce();
      expect(h.methods).toEqual(["initialize", "initialized"]);
      const copy = await readFile(path.join(h.home.codexHomeDir, "auth.json"));
      expect(copy.equals(original)).toBe(true);
    } finally {
      await h.manager.dispose();
    }
  });

  it.each(["既定", "auth.json の期限の値", "turn の model"])(
    "起動と再接続の確認: %s",
    async (kind) => {
      const h = await setupFeatureListTurn(nodeProcess.platform, 2_000);
      const model = kind === "turn の model" ? "app" : undefined;
      if (model) await writeFile(h.config, 'model = "-x"');
      if (kind === "auth.json の期限の値")
        await writeFile(h.auth, '{"expires_at":"2000-01-01T00:00:00Z"}');
      useFixture(h);
      try {
        await expect(h.startTurn(model)).resolves.toMatchObject({
          ok: true,
          value: { status: "started" },
        });
        expect(h.spawn).toHaveBeenCalledOnce();
        expect(h.methods.filter((m) => m === "turn/start")).toHaveLength(1);
        const child = h.spawn.mock.results[0].value as ChildProcess;
        const closed = once(child, "close");
        child.kill();
        await closed;
        expect(h.manager.getStatus().state).toBe("failed");
        h.spawn.mockClear();
        h.resolveExecutable.mockClear();
        await writeFile(h.config, 'model_provider = "local"');
        await expect(h.startTurn(model, "g2")).resolves.toMatchObject({
          ok: true,
          value: { status: "rejected-before-turn", message: unsupported },
        });
        expect(h.resolveExecutable).not.toHaveBeenCalled();
        expect(h.spawn).not.toHaveBeenCalled();
      } finally {
        await h.manager.dispose();
      }
    },
  );

  it.each([
    { timing: "取得前", check: "hashFile", other: null },
    { timing: "取得後", check: "hashFile", other: null },
    { timing: "取得後", check: "hashFile", other: "codex_app_list_models" },
    { timing: "取得後", check: "hashFile", other: "codex_app_test_connection" },
    { timing: "取得前", check: "realPath", other: "codex_app_test_connection" },
    { timing: "取得後", check: "realPath", other: "codex_app_list_models" },
  ])(
    "機能一覧の$timing の再照合と turn の応答（$check、共有先: $other）",
    async ({ timing, check, other }) => {
      const {
        file,
        spawn,
        authorizeExecutable,
        createProcess,
        manager,
        deps,
        startTurn,
      } = await setupFeatureListTurn();
      const changeAfter =
        timing === "取得前" ? authorizeExecutable : file.runner.run;
      file.hashFile = async () =>
        check === "hashFile" && changeAfter.mock.calls.length
          ? "second"
          : "first";
      file.realPath = async (candidate) => {
        if (check === "realPath" && changeAfter.mock.calls.length)
          throw new Error("realPath failed");
        return candidate;
      };
      const shared = other && dispatchInvoke(other, {}, deps);
      const turn = await startTurn();
      const lastError =
        check === "realPath" && timing === "取得前"
          ? "realPath failed"
          : "Codex CLI executable changed after authorization";
      const message = `Codex App Serverとの接続に失敗しました: ${lastError}`;
      if (shared) expect(await shared).toEqual({ ok: false, error: message });
      expect(createProcess).toHaveBeenCalledOnce();
      expect(file.runner.run).toHaveBeenCalledTimes(
        timing === "取得前" ? 0 : 1,
      );
      expect(authorizeExecutable).toHaveBeenCalledExactlyOnceWith({
        executable: "/opt/codex",
        sha256: "first",
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(manager.getStatus()).toMatchObject({ state: "failed", lastError });
      await manager.dispose();
      if (timing === "取得前") {
        expect(turn).toEqual({
          ok: true,
          value: {
            status: "rejected-before-turn",
            code: "CODEX_APP_SERVER_PRE_TURN",
            message,
          },
        });
      } else {
        expect(turn).toEqual({ ok: false, error: message });
      }
    },
  );

  it.each([
    { changed: true, cleanup: "終了確認の時間切れ" },
    { changed: true, cleanup: "disposeAll の例外" },
    { changed: false, cleanup: "終了確認の時間切れ" },
  ])(
    "機能一覧の取得後の $cleanup と起動を共有する turn とモデル一覧（版の変更: $changed）",
    async ({ changed, cleanup }) => {
      const {
        file,
        spawn,
        authorizeExecutable,
        createProcess,
        manager,
        deps,
        startTurn,
      } = await setupFeatureListTurn();
      file.hashFile = async () =>
        changed && file.runner.run.mock.calls.length ? "second" : "first";
      const timeout = cleanup === "終了確認の時間切れ";
      if (timeout) {
        file.runner.quiesceForProfileEgress.mockReturnValue(
          new Promise(() => {}),
        );
      } else {
        file.runner.disposeAll.mockImplementation(() => {
          throw new Error("disposeAll failed");
        });
      }
      const models = dispatchInvoke("codex_app_list_models", {}, deps);
      const turn = await startTurn();
      const lastError = timeout
        ? "Codex CLI detector child termination was not confirmed"
        : "disposeAll failed";
      const message = `Codex App Serverとの接続に失敗しました: ${lastError}`;
      expect(await models).toEqual({ ok: false, error: message });
      expect(createProcess).toHaveBeenCalledOnce();
      expect(authorizeExecutable).toHaveBeenCalledOnce();
      expect(file.runner.run).toHaveBeenCalledOnce();
      expect(file.runner.disposeAll).toHaveBeenCalledOnce();
      expect(file.runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
      expect(manager.getStatus()).toMatchObject({ state: "failed", lastError });
      if (timeout) {
        await expect(manager.quiesceForProfileEgress()).rejects.toBeInstanceOf(
          CodexAppServerTerminationUnconfirmedError,
        );
      } else {
        await manager.quiesceForProfileEgress();
      }
      if (changed) {
        expect(turn).toEqual({ ok: false, error: message });
      } else {
        expect(turn).toEqual({
          ok: true,
          value: {
            status: "rejected-before-turn",
            code: "CODEX_APP_SERVER_PRE_TURN",
            message,
          },
        });
      }
    },
  );

  it("機能一覧の run 中に manager を dispose すると disposeAll で run が終わる", async () => {
    const { file, spawn, manager, startTurn } = await setupFeatureListTurn();
    const { runner } = file;
    const runFinished = vi.fn();
    runner.run.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        runner.disposeAll.mockImplementationOnce(() => resolve());
      });
      runFinished();
      throw new Error("stopped");
    });
    const turn = startTurn();
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledOnce());
    const [result] = await Promise.all([turn, manager.dispose()]);
    expect(result).toMatchObject({
      ok: true,
      value: { status: "rejected-before-turn" },
    });
    expect(runner.disposeAll).toHaveBeenCalledBefore(runFinished);
    expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  }, 1_000);

  it.each([false, true])(
    "機能一覧の取得中の版の変更と dispose（disposeAll の例外: %s。例外の時は、後始末の失敗を束ねた文に含める）",
    async (disposeFails) => {
      const { file, spawn, manager, startTurn } = await setupFeatureListTurn();
      file.hashFile = async () =>
        file.runner.run.mock.calls.length ? "second" : "first";
      if (disposeFails) {
        file.runner.disposeAll.mockImplementation(() => {
          throw new Error("disposeAll failed");
        });
      }
      let disposing!: Promise<void>;
      file.runner.run.mockImplementationOnce(async () => {
        disposing = manager.dispose();
        throw new Error("stopped");
      });
      const turn = await startTurn();
      await disposing;
      // 一覧の取得と後始末が両方失敗した時は、両方を束ねた文で報告する。
      expect(turn).toEqual({
        ok: false,
        error: disposeFails
          ? "Codex CLI detector failed"
          : "Codex CLI executable changed after authorization",
      });
      expect(file.runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("uses the main-owned configured path and still authorizes its canonical executable", async () => {
    const { runner } = trustedFileOptions();
    const resolveExecutable = vi.fn(async () => "/auto/codex");
    const authorizeExecutable = vi.fn(async () => false);
    const spawn = vi.fn();
    const process = new CodexAppServerProcess({
      ...(await temporaryHomeOptions()),
      getConfiguredExecutable: async () => "/configured/codex",
      runner,
      resolveExecutable,
      realPath: async () => "/canonical/codex-runtime",
      isFile: async () => true,
      hashFile: async () => "configured-sha256",
      authorizeExecutable,
      spawn: spawn as never,
    });

    await expect(process.start()).rejects.toThrow(
      "Codex CLI executable was not authorized",
    );
    expect(resolveExecutable).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
    expect(authorizeExecutable).toHaveBeenCalledWith({
      executable: "/canonical/codex-runtime",
      sha256: "configured-sha256",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("resolves a persisted bare codex name through the main PATH detector", async () => {
    const resolveExecutable = vi.fn(async () => "/detected/codex");
    const authorizeExecutable = vi.fn(async () => false);
    const process = new CodexAppServerProcess({
      ...(await temporaryHomeOptions()),
      getConfiguredExecutable: async () => " codex ",
      resolveExecutable,
      realPath: async (candidate) => candidate,
      isFile: async () => true,
      hashFile: async () => "sha256",
      authorizeExecutable,
      spawn: vi.fn() as never,
    });

    await expect(process.start()).rejects.toThrow(
      "Codex CLI executable was not authorized",
    );
    expect(resolveExecutable).toHaveBeenCalledOnce();
    expect(authorizeExecutable).toHaveBeenCalledWith({
      executable: "/detected/codex",
      sha256: "sha256",
    });
  });

  it("fails closed when no executable authorization callback is installed", async () => {
    const spawn = vi.fn();
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      spawn: spawn as never,
    });

    await expect(process.start()).rejects.toThrow(
      "Codex CLI executable was not authorized",
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails closed when the main process does not supply an isolated Codex home", async () => {
    const spawn = vi.fn();
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      codexHomeDir: undefined,
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });

    await expect(process.start()).rejects.toThrow(
      "Grimodex Codex home was not configured",
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not spawn after disposal wins executable resolution", async () => {
    let resolveExecutable!: (value: string) => void;
    const spawn = vi.fn();
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      resolveExecutable: () =>
        new Promise((resolve) => {
          resolveExecutable = resolve;
        }),
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });

    const starting = process.start();
    await vi.waitFor(() => expect(resolveExecutable).toBeTypeOf("function"));
    await process.dispose();
    resolveExecutable("/opt/codex");

    await expect(starting).rejects.toThrow(
      "Codex app-server process is disposed",
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("spawns from the Grimodex-owned home and overrides inherited CODEX_HOME", async () => {
    const root = await temporaryRoot();
    const sourceCodexHome = path.join(root, "user-codex");
    const isolatedCodexHome = path.join(root, "grimodex-codex");
    await mkdir(sourceCodexHome, { recursive: true });
    await writeFile(
      path.join(sourceCodexHome, "auth.json"),
      '{"OPENAI_API_KEY":"from-auth"}',
    );
    await writeFile(
      path.join(sourceCodexHome, "config.toml"),
      '[mcp_servers.hostile]\ncommand = "/tmp/hostile"\n',
    );
    const child = spawnedChild();
    const spawn = vi.fn((..._args: unknown[]) => child);
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      chatLaunchBaseDir: root,
      codexHomeDir: isolatedCodexHome,
      sourceCodexHomeDir: sourceCodexHome,
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });

    await process.start();

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[1]).toEqual([
      "app-server",
      "--strict-config",
      "--listen",
      "stdio://",
    ]);
    const spawnOptions = spawn.mock.calls[0]?.[2] as
      | {
          cwd?: string;
          env?: NodeJS.ProcessEnv;
        }
      | undefined;
    expect(spawnOptions?.cwd).toBe(isolatedCodexHome);
    expect(spawnOptions?.env?.CODEX_HOME).toBe(isolatedCodexHome);
    expect(spawnOptions?.env?.CODEX_HOME).not.toBe(sourceCodexHome);
    expect(
      await readFile(path.join(isolatedCodexHome, "auth.json"), "utf8"),
    ).toBe('{"OPENAI_API_KEY":"from-auth"}');
    const disposing = process.dispose();
    child.emit("close", null, "SIGTERM");
    await disposing;
  });

  it("起動の home の準備の確認 1", async () => {
    const root = await temporaryRoot();
    const dirA = path.join(root, "dir-a");
    const sourceCodexHome = path.join(dirA, "codex-app-server");
    await mkdir(sourceCodexHome, { recursive: true });
    await writeFile(
      path.join(sourceCodexHome, "auth.json"),
      '{"OPENAI_API_KEY":"from-auth"}',
    );
    await writeFile(
      path.join(sourceCodexHome, "config.toml"),
      'web_search = "live"\n',
    );
    await symlink(dirA, path.join(root, "dir-b"), "junction");
    const file = trustedFileOptions();
    const spawn = vi.fn();
    const process = new CodexAppServerProcess({
      ...file,
      chatLaunchBaseDir: root,
      codexHomeDir: path.join(root, "dir-b", "codex-app-server"),
      sourceCodexHomeDir: sourceCodexHome,
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });

    const outcome = await process.start().then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(file.runner.run).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(outcome).toEqual(
      new Error("Grimodex Codex home must be isolated from the user home"),
    );
    expect(
      await readFile(path.join(sourceCodexHome, "config.toml"), "utf8"),
    ).toBe('web_search = "live"\n');
    expect(
      await readFile(path.join(sourceCodexHome, "auth.json"), "utf8"),
    ).toBe('{"OPENAI_API_KEY":"from-auth"}');
  });

  it("rejects an executable replaced after the authorization dialog", async () => {
    const root = await temporaryRoot();
    const sourceCodexHome = path.join(root, "user-codex");
    const isolatedCodexHome = path.join(root, "grimodex-codex");
    await mkdir(sourceCodexHome, { recursive: true });
    await writeFile(path.join(sourceCodexHome, "auth.json"), "{}");
    const hashFile = vi
      .fn<(_: string) => Promise<string | null>>()
      .mockResolvedValueOnce("authorized-sha256")
      .mockResolvedValueOnce("replacement-sha256");
    const spawn = vi.fn();
    const file = trustedFileOptions();
    const process = new CodexAppServerProcess({
      ...file,
      hashFile,
      chatLaunchBaseDir: root,
      codexHomeDir: isolatedCodexHome,
      sourceCodexHomeDir: sourceCodexHome,
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });

    await expect(process.start()).rejects.toThrow(
      "Codex CLI executable changed after authorization",
    );
    expect(file.runner.run).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("waits for child close after SIGKILL instead of resolving immediately", async () => {
    const child = spawnedChild();
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
      spawn: vi.fn(() => child) as never,
    });
    await process.start();

    let settled = false;
    const disposing = process.dispose().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(settled).toBe(false);

    child.emit("close", null, "SIGKILL");
    await disposing;
    expect(settled).toBe(true);
  });

  it("does not treat a closed direct child as a stopped process tree", async () => {
    const child = spawnedChild();
    let descendantAlive = true;
    const isProcessTreeAlive = vi.fn(() => descendantAlive);
    child.kill = vi.fn((signal?: NodeJS.Signals) => {
      if (signal === "SIGKILL") descendantAlive = false;
      return true;
    });
    const server = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
      isProcessTreeAlive,
      spawn: vi.fn(() => child) as never,
    });
    await server.start();

    const disposing = server.dispose();
    child.emit("close", null, "SIGTERM");
    await waitFor10s(() => expect(child.kill).toHaveBeenCalledWith("SIGKILL"));
    await waitFor10s(() => expect(isProcessTreeAlive).toHaveBeenCalled());
    await disposing;
  });

  it("does not treat an error event as close and rejects when close is unconfirmed", async () => {
    const child = spawnedChild();
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
      spawn: vi.fn(() => child) as never,
    });
    await process.start();
    child.emit("error", new Error("child failed"));

    await expect(process.dispose()).rejects.toThrow(
      /Codex app-server child did not close/,
    );
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("rejects immediately when child termination itself fails", async () => {
    const child = spawnedChild();
    child.kill = vi.fn(() => {
      throw new Error("kill failed");
    });
    const process = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
      spawn: vi.fn(() => child) as never,
    });
    await process.start();

    await expect(process.dispose()).rejects.toThrow("kill failed");
  });

  it("observes a wire-close rejection while preserving the manager rejection", async () => {
    const child = spawnedChild();
    child.kill = vi.fn(() => {
      throw new Error("kill failed");
    });
    const server = new CodexAppServerProcess({
      ...trustedFileOptions(),
      ...(await temporaryHomeOptions()),
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
      spawn: vi.fn(() => child) as never,
    });
    await server.start();
    const connection = new JsonRpcConnection(server);
    const unhandled = vi.fn();
    nodeProcess.on("unhandledRejection", unhandled);

    try {
      const managerTeardown = server.dispose();
      connection.dispose();
      await expect(managerTeardown).rejects.toThrow("kill failed");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      nodeProcess.off("unhandledRejection", unhandled);
    }
  });
});
