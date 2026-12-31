import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import * as chatLaunchDirectory from "./chatLaunchDirectory.js";
import { createCliLineAdapter } from "./cliAdapters.js";
import {
  buildCliInvocation,
  CliStreamEnd,
  createCliAiManager,
  createNodeCliProcessRunner,
  detectCliBinaryMain,
  MAX_CLI_LINE_BYTES,
  type CliCommandSpec,
  type CliFileStat,
  type CliProcessResult,
  type CliProcessRunner,
  type RunningCliProcess,
} from "./cliAi.js";
import {
  defaultSettings,
  unsupportedSettings,
} from "./codexChatSettingsCases.testSupport.js";
import * as isolatedHome from "./codexAppServer/isolatedHome.js";
import { GRIMODEX_CODEX_CONFIG } from "./codexAppServer/isolatedHome.js";

// electron の試験設定は 1 本の上限が既定の 5 秒。waitFor10s の 10 秒を効かせるため、この file だけ 30 秒にする。
vi.setConfig({ testTimeout: 30_000 });

// vi.waitFor の既定の上限（1 秒）を 10 秒にした待ち。確かめる内容は callback のまま。
const waitFor10s = <T>(callback: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(callback, { timeout: 10_000 });

class FakeRunningProcess implements RunningCliProcess {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly terminate = vi.fn<(signal: "SIGTERM" | "SIGKILL") => void>();
  readonly completion: Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }>;
  private finishCompletion!: (result: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }) => void;

  constructor() {
    this.completion = new Promise((resolve) => {
      this.finishCompletion = resolve;
    });
  }

  finish(
    exitCode: number | null = 0,
    signal: NodeJS.Signals | null = null,
  ): void {
    this.stdout.end();
    this.stderr.end();
    this.finishCompletion({ exitCode, signal });
  }
}

class FakeRunner implements CliProcessRunner {
  readonly runCalls: Array<{
    spec: CliCommandSpec;
    options: { timeoutMs: number; maxOutputBytes: number };
  }> = [];
  readonly startCalls: CliCommandSpec[] = [];
  runResult: CliProcessResult = {
    exitCode: 0,
    signal: null,
    stdout: "other stable true",
    stderr: "",
  };
  nextRunning = new FakeRunningProcess();
  startError: Error | null = null;
  readonly disposeAll = vi.fn<() => void>();

  async run(
    spec: CliCommandSpec,
    options: {
      timeoutMs: number;
      maxOutputBytes: number;
      signal?: AbortSignal;
      forceKillAfterMs?: number;
    },
  ): Promise<CliProcessResult> {
    this.runCalls.push({ spec, options });
    return this.runResult;
  }

  start(spec: CliCommandSpec): RunningCliProcess {
    this.startCalls.push(spec);
    if (this.startError) throw this.startError;
    return this.nextRunning;
  }
}

interface EmittedEvent {
  channel: string;
  payload: unknown;
}

const stableHashFile = async (): Promise<string> => "stable-sha256";

/** 実 fs の stat に依存しない（dev 機に claude があっても結果が変わらない）。stat を取れない扱い。 */
const noStatFile = async (): Promise<CliFileStat | null> => null;

/** hash と stat を 1 つの「実行ファイル」から返す fake。中身・stat を試験から差し替える。 */
function fakeExecutableFile(initial: {
  sha256: string;
  stat: CliFileStat | null;
}) {
  const file = { ...initial };
  const hashFile = vi.fn(async () => file.sha256);
  const statFile = vi.fn(async () => (file.stat ? { ...file.stat } : null));
  return { file, hashFile, statFile };
}

const fileStat = (
  stamp: bigint,
  extra: Partial<CliFileStat> = {},
): CliFileStat => ({
  dev: 1n,
  ino: 10n,
  size: 1000n,
  mtimeNs: stamp,
  ctimeNs: stamp,
  ...extra,
});

function chatBase() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "grimodex-cli-chat-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const claudeEnv = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
};
const diagnostic =
  "You cannot use --strict-mcp-config when an enterprise MCP config is present";

function createHarness(options: Parameters<typeof createCliAiManager>[1] = {}) {
  const baseDir = chatBase();
  const source = path.join(baseDir, "source");
  mkdirSync(source);
  writeFileSync(path.join(source, "auth.json"), "{}");
  const events: EmittedEvent[] = [];
  const runner = new FakeRunner();
  const detectBinary = vi.fn(async (kind: string) => `/usr/local/bin/${kind}`);
  const authorizeExecutable = vi.fn(async () => true);
  const manager = createCliAiManager(
    (channel, payload) => events.push({ channel, payload }),
    {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
      authorizeExecutable,
      detectBinary,
      chatLaunchBaseDir: baseDir,
      env: { CODEX_HOME: source },
      forceKillAfterMs: 20,
      ...options,
    },
  );
  return {
    events,
    runner,
    detectBinary,
    authorizeExecutable,
    manager,
    baseDir,
    source,
  };
}

const optionalFeatures = [
  "view_image",
  "apps",
  "hooks",
  "multi_agent",
  "plugins",
  "remote_plugin",
  "skill_mcp_dependency_install",
];

describe("buildCliInvocation", () => {
  it("Claudeはpromptをargvへ載せずstdinへ渡し、全toolを無効化する", () => {
    const prompt = 'hello"; rm -rf / #';
    const spec = buildCliInvocation("claude", "/opt/bin/claude", {
      model: "sonnet",
      prompt,
    });
    expect(spec.executable).toBe("/opt/bin/claude");
    expect(spec.input).toBe(prompt);
    expect(spec.env).toEqual(claudeEnv);
    expect(spec.args).toEqual([
      "-p",
      "--input-format",
      "text",
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowed-tools",
      "",
      "--tools",
      "",
      "--strict-mcp-config",
      "--permission-mode",
      "default",
      "--settings",
      '{"disableAllHooks":true,"outputStyle":"default"}',
      "--model",
      "sonnet",
    ]);
  });

  it.each(["gpt-5", null])(
    "Codex exec の起動の指定を App Server の隔離設定と照合する (model: %s)",
    (model) => {
      const disabled = ["shell_tool", "unified_exec"];
      const spec = buildCliInvocation("codex", "codex", {
        model,
        prompt: "hello",
      });
      expect(spec.executable).toBe("codex");
      expect(spec.args).toEqual([
        "exec",
        "--json",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "--ephemeral",
        ...disabled.flatMap((name) => ["--disable", name]),
        "-c",
        "web_search=disabled",
        "-c",
        "analytics.enabled=false",
        ...(model ? ["--model", model] : []),
        "-",
      ]);
      expect(spec.input).toBe("hello");

      const features = GRIMODEX_CODEX_CONFIG.split("\n[features]\n")[1]
        ?.split("\n[")[0]
        .split("\n");
      for (const name of [...disabled, ...optionalFeatures]) {
        if (name !== "view_image")
          expect(features).toContain(`${name} = false`);
      }
      expect(GRIMODEX_CODEX_CONFIG).not.toContain("view_image");
      expect(GRIMODEX_CODEX_CONFIG).toContain('web_search = "disabled"');
    },
  );

  it("OpenCodeは全tool denyを固定する", () => {
    const opencode = buildCliInvocation("opencode", "opencode", {
      model: null,
      prompt: "hello",
    });
    expect(opencode.args).toEqual(["--print-logs", "run", "--format", "json"]);
    expect(opencode.input).toBe("hello");
    expect(JSON.parse(opencode.env?.OPENCODE_PERMISSION ?? "")).toEqual({
      permission: {
        read: "deny",
        edit: "deny",
        glob: "deny",
        grep: "deny",
        bash: "deny",
        task: "deny",
        skill: "deny",
        lsp: "deny",
        question: "deny",
        webfetch: "deny",
        websearch: "deny",
        external_directory: "deny",
      },
    });

    const bedrock = buildCliInvocation("opencode", "opencode", {
      model: "amazon-bedrock/anthropic.claude-sonnet",
      prompt: "hello",
    });
    expect(bedrock.envKeys).toEqual(
      expect.arrayContaining([
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_PROFILE",
        "AWS_REGION",
      ]),
    );
  });
});

describe("Codex exec の版ごとの起動の指定", () => {
  const request = {
    streamId: "codex-stream",
    payload: { cli: "codex", model: "gpt-5", prompt: "hello" },
  };
  const executable = "/usr/local/bin/codex";
  const config = [
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    "developer_instructions=",
    "-c",
    "notify=[]",
    "-c",
    "skills.include_instructions=false",
  ];
  const listed = optionalFeatures
    .map((name) => `${name} stable true`)
    .join("\n");

  it.each([
    { label: "全件", stdout: listed, names: optionalFeatures },
    {
      label: "一部",
      stdout: [
        "  hooks\tremoved false  ",
        "apps deprecated true",
        "apps stable false",
        "remote_plugin under development false",
        "other stable true",
        "plugins_extra stable true",
        "plugins stable",
      ].join("\r\n"),
      names: ["apps", "hooks", "remote_plugin"],
    },
    { label: "再取得", stdout: listed, names: optionalFeatures },
  ])("機能一覧: $label", async ({ label, stdout, names }) => {
    const { manager, runner, baseDir } = createHarness();
    const run = vi.spyOn(runner, "run");
    runner.runResult.stdout = stdout;
    runner.runResult.stderr = "view_image stable true";
    if (label === "再取得") {
      run.mockResolvedValueOnce({
        ...runner.runResult,
        exitCode: 1,
        stdout: "",
      });
    }
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream(request);
    const probes = [["features", "list", ...config]];
    if (label === "再取得") probes.push(["features", "list"]);
    const cwd = path.join(baseDir, "cli-chat-cwd");
    const codexHome = path.join(baseDir, "codex-app-server");
    expect(run.mock.calls).toStrictEqual(
      probes.map((args) => [
        { kind: "codex", executable, args, cwd, codexHome },
        {
          timeoutMs: 8_000,
          maxOutputBytes: 64 * 1024,
          signal: expect.any(AbortSignal),
          forceKillAfterMs: expect.any(Number),
        },
      ]),
    );
    expect(runner.startCalls).toEqual([
      {
        kind: "codex",
        executable,
        cwd,
        codexHome,
        input: "hello",
        args: [
          "exec",
          "--json",
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
          "--ephemeral",
          "--disable",
          "shell_tool",
          "--disable",
          "unified_exec",
          "-c",
          "web_search=disabled",
          "-c",
          "analytics.enabled=false",
          ...(label === "全件" || label === "一部" ? config : []),
          ...names.flatMap((name) => ["--disable", name]),
          "--model",
          "gpt-5",
          "-",
        ],
      },
    ]);
  });

  it.each([
    { label: "exit 1", probes: 2 },
    { label: "throw", probes: 1 },
    { label: "時間切れ", probes: 1 },
    { label: "出力上限", probes: 1 },
    { label: "行の無い一覧", probes: 1 },
  ])(
    "機能一覧を確かめられない時は起動せず断る: $label",
    async ({ label, probes }) => {
      const { manager, runner, events } = createHarness();
      const run = vi.spyOn(runner, "run");
      runner.runResult.stdout = label === "行の無い一覧" ? "" : listed;
      runner.runResult.stderr = "view_image stable true";
      if (label === "exit 1") runner.runResult.exitCode = 1;
      if (label === "throw") {
        run.mockImplementationOnce(() => {
          throw new Error("spawn failed");
        });
      }
      if (label === "時間切れ") {
        run.mockRejectedValueOnce(
          new Error("CLI command timed out after 8000ms"),
        );
      }
      if (label === "出力上限") {
        run.mockRejectedValueOnce(
          new Error("CLI command output exceeds limit"),
        );
      }
      await expect(
        manager.handlers.send_cli_chat_stream(request),
      ).rejects.toMatchObject({
        message: "CLI_CODEX_FEATURES_UNVERIFIED",
      });
      expect(run).toHaveBeenCalledTimes(probes);
      expect(runner.startCalls).toHaveLength(0);
      expect(events).toEqual([
        {
          channel: "cli:stream-error",
          payload: {
            streamId: request.streamId,
            message: "CLI_CODEX_FEATURES_UNVERIFIED",
          },
        },
      ]);
    },
  );

  it("照会の中止は照会の子に届き、送信は早く返り、すぐの再送を断らない", async () => {
    const { manager, runner } = createHarness();
    let probeSignal: AbortSignal | undefined;
    vi.spyOn(runner, "run").mockImplementationOnce(
      (_spec, options) =>
        new Promise<CliProcessResult>((resolve) => {
          probeSignal = options.signal;
          options.signal?.addEventListener("abort", () => {
            resolve({
              exitCode: null,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
            });
          });
        }),
    );
    const send = manager.handlers.send_cli_chat_stream(request);
    await waitFor10s(() => expect(probeSignal).toBeDefined());
    await manager.handlers.abort_cli_chat_stream({
      streamId: request.streamId,
    });
    await expect(send).resolves.toBeNull();
    expect(probeSignal?.aborted).toBe(true);
    expect(runner.startCalls).toHaveLength(0);

    runner.runResult.stdout = listed;
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream(request);
    expect(runner.startCalls).toHaveLength(1);
  });

  it("期限を過ぎたら、起動の前の照会の子も止め、会話は起動しない", async () => {
    vi.useFakeTimers();
    try {
      const { manager, runner } = createHarness({ streamTimeoutMs: 20 });
      let probeSignal: AbortSignal | undefined;
      vi.spyOn(runner, "run").mockImplementationOnce(
        (_spec, options) =>
          new Promise<CliProcessResult>((resolve) => {
            probeSignal = options.signal;
            options.signal?.addEventListener("abort", () => {
              resolve({
                exitCode: null,
                signal: "SIGTERM",
                stdout: "",
                stderr: "",
              });
            });
            vi.advanceTimersByTime(20);
          }),
      );

      await expect(
        manager.handlers.send_cli_chat_stream(request),
      ).rejects.toThrow(/timed out/);
      expect(probeSignal?.aborted).toBe(true);
      expect(runner.startCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("開始ごとにその時点の承認済みの版で一覧を取得する", async () => {
    const hashFile = vi.fn(stableHashFile).mockResolvedValueOnce("initial");
    const authorizeExecutable = vi.fn(async () => true);
    const { manager, runner } = createHarness({
      hashFile,
      authorizeExecutable,
    });
    for (const stdout of [listed, "other stable true"]) {
      runner.runResult.stdout = stdout;
      runner.nextRunning = new FakeRunningProcess();
      runner.nextRunning.finish();
      await manager.handlers.send_cli_chat_stream(request);
    }
    expect(authorizeExecutable).toHaveBeenCalledTimes(2);
    expect(runner.runCalls.map(({ spec }) => spec.args)).toEqual([
      ["features", "list", ...config],
      ["features", "list", ...config],
    ]);
    expect(runner.startCalls[0].args).toContain("plugins");
    expect(runner.startCalls[1].args).not.toContain("plugins");
    expect(runner.startCalls[1].args).toContain("developer_instructions=");
  });

  const launchDirectoryCases = ["未指定", "リンク", "作成失敗"];
  it.each(launchDirectoryCases)("起動場所の確認: %s", async (kind) => {
    const { manager, runner, events, baseDir } = createHarness(
      kind === "未指定" ? { chatLaunchBaseDir: undefined } : {},
    );
    const cwd = path.join(baseDir, "cli-chat-cwd");
    if (kind === "リンク") {
      const target = path.join(baseDir, "target");
      mkdirSync(target, { mode: 0o700 });
      symlinkSync(target, cwd, "junction");
    } else if (kind === "作成失敗") {
      writeFileSync(cwd, "data");
    }
    runner.nextRunning.finish();
    const message = "Failed to spawn CLI: Chat launch directory unavailable";
    await expect(
      manager.handlers.send_cli_chat_stream(request),
    ).rejects.toThrow(message);
    expect(runner.runCalls).toHaveLength(0);
    expect(runner.startCalls).toHaveLength(0);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: request.streamId, message },
      },
    ]);
  });

  it("起動場所の確認: ファイル", async () => {
    const { manager, runner, events, baseDir } = createHarness();
    const cwd = path.join(baseDir, "cli-chat-cwd");
    mkdirSync(cwd, { mode: 0o700 });
    writeFileSync(path.join(cwd, "sample.txt"), "data");
    runner.nextRunning.stdout.write('{"type":"turn.completed"}\n');
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream(request);
    expect(runner.startCalls.map((spec) => spec.cwd)).toEqual([cwd]);
    expect(events).toMatchObject([
      {
        channel: "cli:stream-done",
        payload: { streamId: request.streamId, stop_reason: "end_turn" },
      },
    ]);
    expect(readdirSync(cwd)).toEqual([]);
    const dirs = readdirSync(baseDir).filter((name) =>
      name.startsWith("cli-chat-cwd.prev-"),
    );
    expect(dirs).toHaveLength(1);
    expect(
      readFileSync(path.join(baseDir, dirs[0], "sample.txt"), "utf8"),
    ).toBe("data");
  });

  it("ファイル管理の通常のファイルがある場所で起動する", async () => {
    const { manager, runner, baseDir } = createHarness();
    const cwd = path.join(baseDir, "cli-chat-cwd");
    mkdirSync(cwd, { mode: 0o700 });
    for (const name of [".DS_Store", "desktop.ini", "Thumbs.db"]) {
      writeFileSync(path.join(cwd, name), "data");
    }
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream(request);
    expect(runner.startCalls.map((spec) => spec.cwd)).toEqual([cwd]);
    expect(readdirSync(baseDir).sort()).toEqual([
      "cli-chat-cwd",
      "codex-app-server",
      "source",
    ]);
    writeFileSync(path.join(cwd, "sample.txt"), "data");
    runner.nextRunning = new FakeRunningProcess();
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream(request);
    expect(runner.startCalls.map((spec) => spec.cwd)).toEqual([cwd, cwd]);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.skipIf(!process.getuid)(
    "起動場所の確認: group・other に権限があれば 0700 に絞って起動する",
    async () => {
      const { manager, runner, baseDir } = createHarness();
      const cwd = path.join(baseDir, "cli-chat-cwd");
      mkdirSync(cwd, { mode: 0o700 });
      chmodSync(cwd, 0o720);
      runner.nextRunning.finish();
      await manager.handlers.send_cli_chat_stream(request);
      expect(runner.startCalls.map((spec) => spec.cwd)).toEqual([cwd]);
      expect(lstatSync(cwd).mode & 0o777).toBe(0o700);
      expect(
        readdirSync(baseDir).filter((name) =>
          name.startsWith("cli-chat-cwd.prev-"),
        ),
      ).toEqual([]);
    },
  );

  const stopCases = [
    "一覧取得",
    "再取得前",
    "再取得の確認",
    "起動場所の準備",
    "home の準備",
  ].flatMap((phase) =>
    ["中止", "期限", "終了"].map((stop) => ({ phase, stop })),
  );
  it.each(stopCases)(
    "$phase: $stop で会話のプロセスを起動しない",
    async ({ phase, stop }) => {
      vi.useFakeTimers();
      try {
        const hashFile = vi.fn(stableHashFile);
        const { manager, runner, events } = createHarness({
          streamTimeoutMs: 20,
          hashFile,
        });
        let abort: Promise<unknown> | undefined;
        const stopNow = () => {
          if (stop === "中止")
            abort = manager.handlers.abort_cli_chat_stream(request);
          if (stop === "期限") vi.advanceTimersByTime(20);
          if (stop === "終了") manager.disposeAll();
        };
        const run = vi.spyOn(runner, "run");
        if (phase === "起動場所の準備") {
          const prepare = vi
            .spyOn(chatLaunchDirectory, "prepareChatLaunchDirectory")
            .mockImplementationOnce(async (base) => {
              stopNow();
              return path.join(base, "cli-chat-cwd");
            });
          onTestFinished(() => prepare.mockRestore());
        } else if (phase === "home の準備") {
          const prepareHome = isolatedHome.prepareIsolatedCodexHome;
          const prepare = vi
            .spyOn(isolatedHome, "prepareIsolatedCodexHome")
            .mockImplementationOnce(async (options) => {
              stopNow();
              return prepareHome(options);
            });
          onTestFinished(() => prepare.mockRestore());
        } else if (phase === "再取得の確認") {
          run.mockImplementationOnce(async () => {
            hashFile.mockImplementationOnce(async () => {
              stopNow();
              return stableHashFile();
            });
            return { ...runner.runResult, exitCode: 1 };
          });
        } else {
          run.mockImplementationOnce(async () => {
            stopNow();
            return {
              ...runner.runResult,
              exitCode: phase === "再取得前" ? 1 : 0,
            };
          });
        }
        runner.nextRunning.finish();
        const send = manager.handlers.send_cli_chat_stream(request);
        if (stop === "中止") {
          await expect(send).resolves.toBeNull();
          expect(runner.startCalls).toHaveLength(0);
          await expect(abort).resolves.toMatchObject({
            transportTerminationObserved: true,
          });
          expect(events).toMatchObject([
            { payload: { stop_reason: "stopped" } },
          ]);
        } else {
          await expect(send).rejects.toThrow(
            stop === "期限" ? /timed out/ : /disposed/,
          );
        }
        if (phase.endsWith("準備")) {
          expect(run).not.toHaveBeenCalled();
        } else {
          expect(run).toHaveBeenCalledOnce();
          expect(run.mock.calls[0][0].args).toEqual([
            "features",
            "list",
            ...config,
          ]);
        }
        expect(runner.startCalls).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["一覧取得", "承認"])(
    "%s中に受け付けた中止の指定を stream ごとに持つ",
    async (phase) => {
      let resume!: () => void;
      const pause = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resume = resolve;
          }),
      );
      const { manager, runner, events } = createHarness({
        authorizeExecutable: async () => {
          if (phase === "承認") await pause();
          return true;
        },
      });
      if (phase === "一覧取得") {
        vi.spyOn(runner, "run").mockImplementationOnce(async () => {
          await pause();
          return runner.runResult;
        });
      }
      runner.nextRunning.stdout.write('{"type":"turn.completed"}\n');
      runner.nextRunning.finish();
      const { send_cli_chat_stream, abort_cli_chat_stream } = manager.handlers;
      const send = send_cli_chat_stream(request);
      await waitFor10s(() => expect(pause).toHaveBeenCalledOnce());
      const abort = abort_cli_chat_stream({ streamId: request.streamId });
      for (let i = 0; i < 256; i++) {
        await abort_cli_chat_stream({ streamId: `other-${i}` });
      }
      resume();

      await expect(send).resolves.toBeNull();
      await expect(abort).resolves.toEqual({
        abortCommandAcknowledged: true,
        transportTerminationObserved: true,
      });
      expect(runner.startCalls).toHaveLength(0);
      expect(events).toMatchObject([
        {
          channel: "cli:stream-done",
          payload: { streamId: request.streamId, stop_reason: "stopped" },
        },
      ]);

      await expect(send_cli_chat_stream(request)).resolves.toBeNull();
      expect(runner.startCalls).toHaveLength(1);
      expect(events[1]).toMatchObject({
        channel: "cli:stream-done",
        payload: { streamId: request.streamId, stop_reason: "end_turn" },
      });
    },
  );

  it.each([
    { nth: 1, exitCode: 0 },
    { nth: 1, exitCode: 1 },
    { nth: 2, exitCode: 0 },
  ])("一覧取得の$nth 回目の版の変更: $exitCode", async ({ nth, exitCode }) => {
    const fake = fakeExecutableFile({ sha256: "first", stat: fileStat(1n) });
    const authorizeExecutable = vi.fn(async () => true);
    const { manager, runner } = createHarness({ ...fake, authorizeExecutable });
    const run = vi.spyOn(runner, "run");
    if (nth === 2)
      run.mockResolvedValueOnce({ ...runner.runResult, exitCode: 1 });
    run.mockImplementationOnce(async () => {
      fake.file.sha256 = "second";
      fake.file.stat = fileStat(2n);
      return { ...runner.runResult, exitCode };
    });
    runner.nextRunning.finish();
    await expect(
      manager.handlers.send_cli_chat_stream(request),
    ).rejects.toThrow("CLI executable changed after authorization");
    expect(run).toHaveBeenCalledTimes(nth);
    expect(authorizeExecutable).toHaveBeenCalledOnce();
    expect(runner.startCalls).toHaveLength(0);
  });

  it.each([false, true])(
    "承認されなければ一覧も取得しない (初回承認: %s)",
    async (initial) => {
      const { manager, runner } = createHarness({
        hashFile: vi.fn(stableHashFile).mockResolvedValueOnce("initial"),
        authorizeExecutable: vi
          .fn(async () => false)
          .mockResolvedValueOnce(initial),
      });
      runner.nextRunning.finish();
      await expect(
        manager.handlers.send_cli_chat_stream(request),
      ).rejects.toThrow(/not authorized/);
      expect(runner.runCalls).toHaveLength(0);
      expect(runner.startCalls).toHaveLength(0);
    },
  );

  it("承認が拒否されたら、認証ファイルの写しも起動場所も作らない", async () => {
    const { manager, runner, baseDir } = createHarness({
      authorizeExecutable: vi.fn(async () => false),
    });
    runner.nextRunning.finish();
    await expect(
      manager.handlers.send_cli_chat_stream(request),
    ).rejects.toThrow(/not authorized/);
    expect(existsSync(path.join(baseDir, "codex-app-server"))).toBe(false);
    expect(existsSync(path.join(baseDir, "cli-chat-cwd"))).toBe(false);
    expect(
      readdirSync(baseDir).filter((name) =>
        name.startsWith("cli-chat-cwd.prev-"),
      ),
    ).toEqual([]);
    expect(runner.startCalls).toHaveLength(0);
  });
});

describe("Codex exec の会話の home", () => {
  const request = {
    streamId: "chat-home",
    payload: { cli: "codex", prompt: "hello" },
  };
  const unavailable = "Failed to spawn CLI: Chat launch directory unavailable";
  const unsupported = "CLI_CODEX_SETTINGS_UNSUPPORTED";
  const settings = `model = "gpt-5.1"\nmodel_reasoning_effort = 'high'`;

  async function expectUnavailable(
    harness: ReturnType<typeof createHarness>,
    message: string,
  ) {
    const { manager, events, runner } = harness;
    runner.nextRunning.finish();
    await expect(
      manager.handlers.send_cli_chat_stream(request),
    ).rejects.toMatchObject({ message });
    expect(runner.runCalls).toHaveLength(0);
    expect(runner.startCalls).toHaveLength(0);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: request.streamId, message },
      },
    ]);
  }

  it("起動ごとに home のファイルを用意する", async () => {
    const { manager, runner, baseDir, source } = createHarness();
    const home = path.join(baseDir, "codex-app-server");
    writeFileSync(path.join(source, "config.toml"), settings);
    const start = runner.start.bind(runner);
    for (const auth of ["{}", '{"v":2}']) {
      writeFileSync(path.join(source, "auth.json"), auth);
      vi.spyOn(runner, "start").mockImplementationOnce((spec) => {
        expect(spec.codexHome).toBe(home);
        expect(readFileSync(path.join(home, "config.toml"), "utf8")).toBe(
          GRIMODEX_CODEX_CONFIG,
        );
        expect(readFileSync(path.join(home, "auth.json"), "utf8")).toBe(auth);
        return start(spec);
      });
      runner.nextRunning = new FakeRunningProcess();
      runner.nextRunning.finish();
      await manager.handlers.send_cli_chat_stream(request);
      expect(readFileSync(path.join(source, "config.toml"), "utf8")).toBe(
        settings,
      );
    }
    expect(runner.startCalls).toHaveLength(2);
  });

  it.each([
    "auth なし",
    "auth サイズ",
    "auth 保存",
    "home の作成",
    "config サイズ",
    "config ディレクトリ",
    "config 文字コード",
    "managed",
    ...(process.platform === "win32" ? [] : ["auth リンク", "config リンク"]),
  ])("ファイルの確認: %s", async (kind) => {
    const h = createHarness({
      platform: kind === "managed" ? "win32" : "linux",
    });
    const home = path.join(h.baseDir, "codex-app-server");
    const auth = path.join(h.source, "auth.json");
    const config = path.join(h.source, "config.toml");
    if (kind === "auth なし") {
      mkdirSync(home);
      writeFileSync(path.join(home, "auth.json"), "{}");
      rmSync(auth);
    }
    if (kind === "auth サイズ")
      writeFileSync(auth, Buffer.alloc(4 * 1024 * 1024 + 1));
    if (kind === "auth リンク") {
      rmSync(auth);
      writeFileSync(config, "");
      symlinkSync(config, auth);
    }
    if (kind === "auth 保存")
      mkdirSync(path.join(home, "auth.json"), { recursive: true });
    if (kind === "home の作成") writeFileSync(home, "");
    if (kind === "config サイズ")
      writeFileSync(config, "#" + "a".repeat(1024 * 1024));
    if (kind === "config ディレクトリ") mkdirSync(config);
    if (kind === "config 文字コード")
      writeFileSync(config, Buffer.from([35, 255]));
    if (kind === "config リンク") symlinkSync(config, config);
    if (kind === "managed")
      writeFileSync(path.join(h.source, "managed_config.toml"), "");
    const message =
      kind === "auth なし"
        ? "CLI_CODEX_SIGN_IN_REQUIRED"
        : kind.startsWith("config") || kind === "managed"
          ? unsupported
          : unavailable;
    await expectUnavailable(h, message);
  });

  it("ファイルの確認: 読み取り", async () => {
    const h = createHarness();
    const file = path.join(h.source, "config.toml");
    writeFileSync(file, settings);
    const handle = await open(file);
    await handle.close();
    const read = vi
      .spyOn(Object.getPrototypeOf(handle), "read")
      .mockResolvedValueOnce({ bytesRead: 0 });
    onTestFinished(() => read.mockRestore());
    await expectUnavailable(h, unsupported);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(unsupportedSettings)("config の確認 %#", async (text) => {
    const h = createHarness();
    writeFileSync(path.join(h.source, "config.toml"), text);
    await expectUnavailable(h, unsupported);
    expect(h.detectBinary).not.toHaveBeenCalled();
    expect(readdirSync(h.baseDir)).toEqual(["source"]);
  });

  it.each(defaultSettings)("既定の指定 %#", async (text) => {
    const { source, manager, runner } = createHarness();
    if (text) writeFileSync(path.join(source, "config.toml"), text);
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream(request);
    const { args } = runner.startCalls[0];
    expect(args).not.toContain("--model");
    expect(args.some((arg) => arg.startsWith("model_reasoning_effort="))).toBe(
      false,
    );
  });

  it.each([
    { text: settings },
    { text: settings, model: "app" },
    { text: settings.replace("gpt-5.1", "-x"), model: "app" },
    { text: settings, retry: true },
    ...(process.platform === "win32" ? [] : [{ text: settings, link: true }]),
    {
      text: `\uFEFF  "model" = 'gpt-5.1' # a\r\n# b\r\n 'model_reasoning_effort' = "high"\r\n[x]`,
    },
    {
      text: `a = [\n  1, # ]\n [2], { b = "#" },\n]\nc = '''\n[table]\n'''\n${settings}`,
    },
    { text: `a = """\n[table]\n"""\nb = {\n a = ["}"]\n}\n${settings}` },
    {
      text: `bool = true\nn = 1\nd = 1.5\nwhen = 1979-05-27 07:32:00Z\nlist = [1,2]\na.b = { k = 1 }\n${settings}\n[[items]]\na = 1\n[[items]]\na = 2\n[mcp_servers.x]\nenv = { A = "#" }`,
    },
  ])("model と強さ %#", async ({ text, model, retry, link }) => {
    const { source, manager, runner } = createHarness();
    const config = path.join(source, "config.toml");
    if (link) symlinkSync(path.join(source, "sample.toml"), config);
    writeFileSync(config, text);
    if (retry)
      vi.spyOn(runner, "run").mockResolvedValueOnce({
        ...runner.runResult,
        exitCode: 1,
      });
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream({
      ...request,
      payload: { ...request.payload, model },
    });
    const { args } = runner.startCalls[0];
    expect(args.slice(-5)).toEqual([
      "-c",
      "model_reasoning_effort=high",
      "--model",
      model ?? "gpt-5.1",
      "-",
    ]);
  });

  function fixtureRoot(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-cli-home-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    return root;
  }

  it.each([
    { name: "codex-app-server", present: true },
    { name: "codex-app-server", present: false },
    { name: "cli-chat-cwd", present: true },
    { name: "cli-chat-cwd", present: false },
  ])(
    "CODEX_HOME が $name の別名なら config.toml を変えない（既存: $present）",
    async ({ name, present }) => {
      const root = fixtureRoot();
      const home = path.join(root, name);
      const alias = path.join(root, name.toUpperCase());
      mkdirSync(home);
      if (!existsSync(alias)) symlinkSync(home, alias, "junction");
      const config = path.join(alias, "config.toml");
      if (present) writeFileSync(config, settings);
      const h = createHarness({
        chatLaunchBaseDir: root,
        env: { CODEX_HOME: alias + path.sep },
      });
      await expectUnavailable(h, unavailable);
      if (present) expect(readFileSync(config, "utf8")).toBe(settings);
      else expect(readdirSync(alias)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["cli-chat-cwd", "config.toml"],
    ["codex-app-server", "config.toml"],
    ["codex-app-server", "auth.json"],
  ])("利用者の config.toml のリンク先 %s/%s を保つ", async (dir, file) => {
    const h = createHarness();
    const internal = path.join(h.baseDir, dir);
    mkdirSync(internal);
    const config = path.join(h.source, "config.toml");
    symlinkSync(path.join(internal, file), config);
    writeFileSync(config, settings);
    h.runner.nextRunning.finish();
    await expect
      .soft(h.manager.handlers.send_cli_chat_stream(request))
      .rejects.toMatchObject({ message: unavailable });
    expect(readFileSync(config, "utf8")).toBe(settings);
    expect(h.runner.runCalls).toHaveLength(0);
    expect(h.runner.startCalls).toHaveLength(0);
  });

  it("起動の home の準備の確認 1", async () => {
    const root = fixtureRoot();
    const dirA = path.join(root, "dir-a");
    const userHome = path.join(dirA, "codex-app-server");
    mkdirSync(userHome, { recursive: true });
    writeFileSync(path.join(userHome, "config.toml"), settings);
    writeFileSync(path.join(userHome, "auth.json"), "{}");
    symlinkSync(dirA, path.join(root, "dir-b"), "junction");
    const h = createHarness({
      chatLaunchBaseDir: path.join(root, "dir-b"),
      env: { CODEX_HOME: userHome },
    });
    await expectUnavailable(h, unavailable);
    expect(readFileSync(path.join(userHome, "config.toml"), "utf8")).toBe(
      settings,
    );
    expect(readFileSync(path.join(userHome, "auth.json"), "utf8")).toBe("{}");
    expect(readdirSync(dirA)).toEqual(["codex-app-server"]);
  });

  it("起動の home の準備の確認 2", async () => {
    const root = fixtureRoot();
    const userHome = path.join(root, "user-codex");
    mkdirSync(userHome);
    writeFileSync(path.join(userHome, "config.toml"), settings);
    writeFileSync(path.join(userHome, "auth.json"), "{}");
    symlinkSync(userHome, path.join(root, "dir-b"), "junction");
    const h = createHarness({
      chatLaunchBaseDir: path.join(root, "dir-b", "work"),
      env: { CODEX_HOME: userHome },
    });
    await expectUnavailable(h, unavailable);
    expect(readdirSync(userHome).sort()).toEqual(["auth.json", "config.toml"]);
  });

  it("起動の home の準備の確認 3", async () => {
    const root = fixtureRoot();
    const dirA = path.join(root, "dir-a");
    const userHome = path.join(dirA, "work", "cli-chat-cwd");
    mkdirSync(userHome, { recursive: true });
    writeFileSync(path.join(userHome, "config.toml"), settings);
    writeFileSync(path.join(userHome, "auth.json"), "{}");
    symlinkSync(dirA, path.join(root, "dir-b"), "junction");
    const h = createHarness({
      chatLaunchBaseDir: path.join(root, "dir-b", "work"),
      env: { CODEX_HOME: userHome },
    });
    await expectUnavailable(h, unavailable);
    expect(readdirSync(path.join(dirA, "work"))).toEqual(["cli-chat-cwd"]);
    expect(readdirSync(userHome).sort()).toEqual(["auth.json", "config.toml"]);
  });

  it.each([
    { bytes: 1024 * 1024, launches: true },
    { bytes: 1024 * 1024 + 1, launches: false },
  ])("起動の home の準備の確認 4-%#", async ({ bytes, launches }) => {
    const h = createHarness();
    writeFileSync(path.join(h.source, "auth.json"), Buffer.alloc(bytes));
    if (!launches) {
      await expectUnavailable(h, unavailable);
      return;
    }
    h.runner.nextRunning.finish();
    await h.manager.handlers.send_cli_chat_stream(request);
    expect(h.runner.startCalls).toHaveLength(1);
    expect(
      readFileSync(path.join(h.baseDir, "codex-app-server", "auth.json"))
        .byteLength,
    ).toBe(bytes);
  });

  it("起動の home の準備の確認 5", async () => {
    const root = fixtureRoot();
    const userHome = path.join(root, "dir-a");
    mkdirSync(userHome);
    writeFileSync(path.join(userHome, "config.toml"), settings);
    writeFileSync(path.join(userHome, "auth.json"), "{}");
    symlinkSync(userHome, path.join(root, "dir-b"), "junction");
    const h = createHarness({
      env: { CODEX_HOME: path.join(root, "dir-b") },
    });
    h.runner.nextRunning.finish();
    await h.manager.handlers.send_cli_chat_stream(request);
    expect(h.runner.startCalls.map((spec) => spec.cwd)).toEqual([
      path.join(h.baseDir, "cli-chat-cwd"),
    ]);
    expect(readdirSync(userHome).sort()).toEqual(["auth.json", "config.toml"]);
  });
});

describe("CliAiManager", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it.each(["claude", "codex"] as const)(
    "%s の会話の起動場所と引数を混ぜない",
    async (cli) => {
      const { manager, runner, baseDir } = createHarness();
      runner.nextRunning.finish();
      await manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli, prompt: "hello" },
      });
      expect(runner.runCalls).toHaveLength(cli === "codex" ? 1 : 0);
      expect(runner.startCalls).toStrictEqual([
        {
          ...buildCliInvocation(cli, `/usr/local/bin/${cli}`, {
            prompt: "hello",
            codexFlags: runner.runCalls[0]?.spec.args.slice(2),
          }),
          cwd: path.join(baseDir, "cli-chat-cwd"),
          ...(cli === "codex" && {
            codexHome: path.join(baseDir, "codex-app-server"),
          }),
        },
      ]);
    },
  );

  it("Codex の接続確認とモデル一覧の起動の指定", async () => {
    const { manager, runner } = createHarness();
    const executable = "/usr/local/bin/codex";
    await manager.handlers.test_cli_connection({ binaryPath: executable });
    runner.runResult.stdout = '{"models":[]}';
    await manager.handlers.list_cli_models({
      cli: "codex",
      binaryPath: executable,
    });
    expect(runner.runCalls.map(({ spec }) => spec)).toStrictEqual([
      { executable, args: ["--version"] },
      { executable, kind: "codex", args: ["debug", "models", "--bundled"] },
    ]);
    expect(runner.startCalls).toHaveLength(0);
  });

  it("detectは厳格なCliKindだけを受け、見つからなければnull", async () => {
    const { manager, detectBinary } = createHarness();
    await expect(
      manager.handlers.detect_cli_binary({ cli: "claude" }),
    ).resolves.toBe("/usr/local/bin/claude");
    expect(detectBinary).toHaveBeenCalledWith("claude");
    await expect(
      manager.handlers.detect_cli_binary({ cli: "node" }),
    ).rejects.toThrow("invalid CLI kind: node");
  });

  it("testはkindと無関係な実行ファイルを拒否し、許可CLIへ--versionだけ渡す", async () => {
    const { manager, runner } = createHarness();
    await expect(
      manager.handlers.test_cli_connection({ binaryPath: "/usr/bin/node" }),
    ).rejects.toThrow(/CLI executable/);
    runner.runResult.stdout = "claude 1.2.3\n";
    await expect(
      manager.handlers.test_cli_connection({
        binaryPath: "/usr/local/bin/claude",
      }),
    ).resolves.toBe("claude 1.2.3");
    expect(runner.runCalls.at(-1)?.spec).toMatchObject({
      executable: "/usr/local/bin/claude",
      args: ["--version"],
    });
    expect(runner.runCalls.at(-1)?.options.timeoutMs).toBeLessThanOrEqual(
      10_000,
    );
  });

  it("未検出の絶対pathはmain側authorizationなしに実行しない", async () => {
    const runner = new FakeRunner();
    const denied = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
    });
    await expect(
      denied.handlers.test_cli_connection({
        binaryPath: "/tmp/claude",
      }),
    ).rejects.toThrow("CLI executable was not authorized");
    expect(runner.runCalls).toHaveLength(0);

    const authorizeExecutable = vi.fn(async () => true);
    const allowed = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: async () => "abc123",
      authorizeExecutable,
    });
    runner.runResult.stdout = "claude 1.2.3\n";
    await expect(
      allowed.handlers.test_cli_connection({
        binaryPath: "/opt/custom/claude",
      }),
    ).resolves.toBe("claude 1.2.3");
    expect(authorizeExecutable).toHaveBeenCalledWith(
      "claude",
      "/opt/custom/claude",
      { sha256: "abc123" },
    );
  });

  it("PATH自動検出されたcanonical pathも初回authorizationを要求し、拒否は未検出(null)として返す", async () => {
    const runner = new FakeRunner();
    const detectBinary = vi.fn(async () => "/usr/local/bin/claude");
    const authorizeExecutable = vi.fn(async () => false);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: async () => "abc123",
      detectBinary,
      authorizeExecutable,
    });

    // 拒否しても reject せず null（設定の読込を失敗させない）
    await expect(
      manager.handlers.detect_cli_binary({ cli: "claude" }),
    ).resolves.toBeNull();
    expect(authorizeExecutable).toHaveBeenCalledWith(
      "claude",
      "/usr/local/bin/claude",
      { sha256: "abc123" },
    );
    expect(runner.runCalls).toHaveLength(0);

    // 拒否は記憶しない。次の検出でまた確認する
    await expect(
      manager.handlers.detect_cli_binary({ cli: "claude" }),
    ).resolves.toBeNull();
    expect(authorizeExecutable).toHaveBeenCalledTimes(2);

    // bare name の spawn 経路は拒否を今のとおり throw する（未検出と偽らない）
    await expect(
      manager.handlers.test_cli_connection({ binaryPath: "claude" }),
    ).rejects.toThrow("CLI executable was not authorized");
    expect(runner.runCalls).toHaveLength(0);
  });

  describe("承認済み binary の再確認を省く（DR-M1）", () => {
    const setup = (
      initial: { sha256: string; stat: CliFileStat | null },
      authorize: () => boolean | Promise<boolean> = () => true,
    ) => {
      const runner = new FakeRunner();
      runner.runResult.stdout = "claude 1.2.3\n";
      const fake = fakeExecutableFile(initial);
      const authorizeExecutable = vi.fn(async () => authorize());
      const manager = createCliAiManager(() => {}, {
        runner,
        platform: "linux",
        isFile: async () => true,
        realPath: async (candidate) => candidate,
        hashFile: fake.hashFile,
        statFile: fake.statFile,
        detectBinary: async () => "/usr/local/bin/claude",
        authorizeExecutable,
        forceKillAfterMs: 20,
      });
      return { runner, manager, authorizeExecutable, ...fake };
    };

    it("同じ identity の 2 回目の detect はダイアログも全文 hash も出さない", async () => {
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) });

      await expect(
        t.manager.handlers.detect_cli_binary({ cli: "claude" }),
      ).resolves.toBe("/usr/local/bin/claude");
      await expect(
        t.manager.handlers.detect_cli_binary({ cli: "claude" }),
      ).resolves.toBe("/usr/local/bin/claude");

      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      expect(t.hashFile).toHaveBeenCalledOnce();
    });

    it("stat が取れないときも detect のダイアログは 1 回で、hash は取り直す", async () => {
      const t = setup({ sha256: "sha-1", stat: null });

      await t.manager.handlers.detect_cli_binary({ cli: "claude" });
      await t.manager.handlers.detect_cli_binary({ cli: "claude" });

      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      expect(t.hashFile).toHaveBeenCalledTimes(2);
    });

    it("detect の再実行で中身が変わっていれば承認を取り直し、拒否なら null で旧承認も捨てる", async () => {
      let allow = true;
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) }, () => allow);
      await t.manager.handlers.detect_cli_binary({ cli: "claude" });

      t.file.sha256 = "sha-2";
      t.file.stat = fileStat(2n);
      allow = false;
      await expect(
        t.manager.handlers.detect_cli_binary({ cli: "claude" }),
      ).resolves.toBeNull();
      expect(t.authorizeExecutable).toHaveBeenLastCalledWith(
        "claude",
        "/usr/local/bin/claude",
        { sha256: "sha-2" },
      );

      // 旧 identity に戻っても、旧承認は残っていないので確認し直す
      t.file.sha256 = "sha-1";
      t.file.stat = fileStat(1n);
      await t.manager.handlers.detect_cli_binary({ cli: "claude" });
      expect(t.authorizeExecutable).toHaveBeenCalledTimes(3);
    });

    it("SHA-256 を取れない検出の失敗は拒否ではないので reject のまま", async () => {
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) });
      t.hashFile.mockResolvedValueOnce("");
      await expect(
        t.manager.handlers.detect_cli_binary({ cli: "claude" }),
      ).rejects.toThrow("could not be fingerprinted");
      expect(t.authorizeExecutable).not.toHaveBeenCalled();
    });

    it("同じ binary の並行した detect は確認ダイアログを 1 つにまとめる", async () => {
      let release!: (allowed: boolean) => void;
      const t = setup(
        { sha256: "sha-1", stat: fileStat(1n) },
        () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      );

      const first = t.manager.handlers.detect_cli_binary({ cli: "claude" });
      await waitFor10s(() => expect(t.authorizeExecutable).toHaveBeenCalled());
      const second = t.manager.handlers.detect_cli_binary({ cli: "claude" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      release(true);

      // 古い側（first）は世代で捨てられ、最新（second）が承認結果を返す
      await first;
      await expect(second).resolves.toBe("/usr/local/bin/claude");
      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
    });

    it("並行した detect の先頭が拒否されたら、待っていた側も拒否として終わり、ダイアログは 1 つだけ", async () => {
      let release!: (allowed: boolean) => void;
      const t = setup(
        { sha256: "sha-1", stat: fileStat(1n) },
        () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      );

      const first = t.manager.handlers.detect_cli_binary({ cli: "claude" });
      await waitFor10s(() => expect(t.authorizeExecutable).toHaveBeenCalled());
      const second = t.manager.handlers.detect_cli_binary({ cli: "claude" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      release(false);

      await expect(first).resolves.toBeNull();
      await expect(second).resolves.toBeNull();
      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      expect(t.runner.runCalls).toHaveLength(0);
    });

    it("承認の直前に書かれた（ctime が現在に近い）binary は stat を記録せず、窓を過ぎてから取り直す", async () => {
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const t = setup({ sha256: "sha-1", stat: fileStat(nowNs) });

      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      // 承認の hash + 起動の hash（stat は記録されていない）
      expect(t.hashFile).toHaveBeenCalledTimes(2);
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      expect(t.hashFile).toHaveBeenCalledTimes(3);

      // 窓の外になった stat は、同じ SHA-256 を確認した時点で記録され、以後は hash を省く
      t.file.stat = fileStat(1n);
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      expect(t.hashFile).toHaveBeenCalledTimes(4);
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      expect(t.hashFile).toHaveBeenCalledTimes(4);
      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
    });

    it("ctime が未来（時計の先走り）の binary も stat を記録しない", async () => {
      const futureNs = (BigInt(Date.now()) + 3_600_000n) * 1_000_000n;
      const t = setup({ sha256: "sha-1", stat: fileStat(futureNs) });

      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });

      expect(t.hashFile).toHaveBeenCalledTimes(3);
    });

    it("検出で承認した binary があっても、別の custom path の確認は省かない", async () => {
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) });
      await t.manager.handlers.detect_cli_binary({ cli: "claude" });

      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/custom/claude",
      });

      expect(t.authorizeExecutable).toHaveBeenCalledTimes(2);
      expect(t.authorizeExecutable).toHaveBeenLastCalledWith(
        "claude",
        "/opt/custom/claude",
        { sha256: "sha-1" },
      );
    });

    it("検出で承認した binary の起動は、stat が同じなら全文 hash を省く", async () => {
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) });
      await t.manager.handlers.detect_cli_binary({ cli: "claude" });
      expect(t.hashFile).toHaveBeenCalledOnce();

      await t.manager.handlers.test_cli_connection({ binaryPath: "claude" });
      await t.manager.handlers.detect_cli_binary({ cli: "claude" });

      expect(t.hashFile).toHaveBeenCalledOnce();
      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      expect(t.runner.runCalls).toHaveLength(1);
    });

    it("起動: stat が承認時と同じなら全文 hash を省く", async () => {
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) });

      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });

      expect(t.hashFile).toHaveBeenCalledOnce();
      expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      expect(t.runner.runCalls).toHaveLength(3);
    });

    it.each([
      ["mtime", fileStat(2n, { ctimeNs: 1n })],
      ["ctime", fileStat(1n, { ctimeNs: 5n })],
      ["size", fileStat(1n, { size: 999n })],
      ["inode", fileStat(1n, { ino: 11n })],
      ["device", fileStat(1n, { dev: 2n })],
    ])(
      "起動: %s が違えば全文 hash を取り直し、SHA-256 が同じなら再確認せず stat を取り直す",
      async (_name, changed) => {
        const t = setup({ sha256: "sha-1", stat: fileStat(1n) });
        await t.manager.handlers.test_cli_connection({
          binaryPath: "/opt/claude",
        });
        expect(t.hashFile).toHaveBeenCalledOnce();

        t.file.stat = changed;
        await t.manager.handlers.test_cli_connection({
          binaryPath: "/opt/claude",
        });
        expect(t.hashFile).toHaveBeenCalledTimes(2);
        // stat を取り直したので、次は省ける
        await t.manager.handlers.test_cli_connection({
          binaryPath: "/opt/claude",
        });
        expect(t.hashFile).toHaveBeenCalledTimes(2);
        expect(t.authorizeExecutable).toHaveBeenCalledOnce();
      },
    );

    it("起動: stat が違い中身も変われば承認を取り直し、拒否なら spawn しない", async () => {
      let allow = true;
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) }, () => allow);
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });

      t.file.sha256 = "sha-2";
      t.file.stat = fileStat(2n);
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      expect(t.authorizeExecutable).toHaveBeenLastCalledWith(
        "claude",
        "/opt/claude",
        { sha256: "sha-2" },
      );
      expect(t.runner.runCalls).toHaveLength(2);

      t.file.sha256 = "sha-3";
      t.file.stat = fileStat(3n);
      allow = false;
      await expect(
        t.manager.handlers.test_cli_connection({ binaryPath: "/opt/claude" }),
      ).rejects.toThrow("CLI executable was not authorized");
      expect(t.runner.runCalls).toHaveLength(2);
    });

    it("承認時の stat が hash の前後で変わっていたら記録せず、毎回全文 hash する", async () => {
      const t = setup({ sha256: "sha-1", stat: fileStat(1n) });
      let calls = 0;
      t.statFile.mockImplementation(async () => fileStat(BigInt(calls++)));

      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });
      t.statFile.mockImplementation(async () => fileStat(1n));
      await t.manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      });

      // 1 回目：承認の hash + 起動の hash、2 回目：起動の hash（stat の記録が無いので毎回 hash）
      expect(t.hashFile).toHaveBeenCalledTimes(3);
    });

    it("stat が一致しても regular file でなくなっていれば起動しない", async () => {
      const runner = new FakeRunner();
      const fake = fakeExecutableFile({ sha256: "sha-1", stat: fileStat(1n) });
      // 呼出し回数ではなく呼出し元で切り替える。requestedPath（/opt/claude）は realpath で
      // /opt/real/claude に解決される。2 回目の起動で validate（requestedPath を解決）が
      // 済んだ後、起動直前の検査（承認済みの canonical path を再解決）に入った時点で
      // regular file でなくなる。
      const canonical = "/opt/real/claude";
      let armed = false;
      let regularFile = true;
      const manager = createCliAiManager(() => {}, {
        runner,
        platform: "linux",
        isFile: async () => regularFile,
        realPath: async (candidate) => {
          if (armed && candidate === canonical) regularFile = false;
          return candidate === "/opt/claude" ? canonical : candidate;
        },
        hashFile: fake.hashFile,
        statFile: fake.statFile,
        authorizeExecutable: async () => true,
      });
      await manager.handlers.test_cli_connection({ binaryPath: "/opt/claude" });
      armed = true;

      await expect(
        manager.handlers.test_cli_connection({ binaryPath: "/opt/claude" }),
      ).rejects.toThrow("CLI executable changed after authorization");
      expect(runner.runCalls).toHaveLength(1);
      expect(fake.hashFile).toHaveBeenCalledOnce();
    });

    // 実 fs の既定 stat（本番が通る経路）。platform を linux に固定するので Windows では走らせない。
    it.skipIf(process.platform === "win32")(
      "実ファイルの既定 stat：同じ中身なら hash を省き、同じ size で書き換えると ctime が変わり承認を取り直す",
      async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), "grimodex-cli-stat-"));
        try {
          const binary = path.join(dir, "claude");
          writeFileSync(binary, "#!/bin/sh\necho one\n", { mode: 0o755 });
          const runner = new FakeRunner();
          const authorizeExecutable = vi.fn(async () => true);
          // 既定の statFile のまま、hash だけ呼出し数を数える（中身そのものを返す）
          const hashFile = vi.fn(async (candidate: string) =>
            readFileSync(candidate, "utf8"),
          );
          const manager = createCliAiManager(() => {}, {
            runner,
            platform: "linux",
            // 書いたばかりの binary は racy の窓の中なので、時計だけ窓の外へ進める
            nowMs: () => Date.now() + 60_000,
            hashFile,
            authorizeExecutable,
          });

          await manager.handlers.test_cli_connection({ binaryPath: binary });
          await manager.handlers.test_cli_connection({ binaryPath: binary });
          await manager.handlers.test_cli_connection({ binaryPath: binary });
          expect(authorizeExecutable).toHaveBeenCalledOnce();
          expect(hashFile).toHaveBeenCalledOnce();

          await new Promise((resolve) => setTimeout(resolve, 30));
          writeFileSync(binary, "#!/bin/sh\necho two\n", { mode: 0o755 });
          await manager.handlers.test_cli_connection({ binaryPath: binary });
          expect(authorizeExecutable).toHaveBeenCalledTimes(2);
          expect(hashFile).toHaveBeenCalledTimes(3);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it("stat が一致しても realpath が変われば全文 hash して再確認する", async () => {
      const runner = new FakeRunner();
      const fake = fakeExecutableFile({ sha256: "sha-1", stat: fileStat(1n) });
      let target = "/opt/a/claude";
      const authorizeExecutable = vi.fn(async () => true);
      const manager = createCliAiManager(() => {}, {
        runner,
        platform: "linux",
        isFile: async () => true,
        realPath: async () => target,
        hashFile: fake.hashFile,
        statFile: fake.statFile,
        authorizeExecutable,
      });
      await manager.handlers.test_cli_connection({
        binaryPath: "/opt/link/claude",
      });

      target = "/opt/b/claude";
      await manager.handlers.test_cli_connection({
        binaryPath: "/opt/link/claude",
      });

      expect(authorizeExecutable).toHaveBeenCalledTimes(2);
      expect(authorizeExecutable).toHaveBeenLastCalledWith(
        "claude",
        "/opt/b/claude",
        { sha256: "sha-1" },
      );
    });
  });

  it("許可済み identity は stat を取れなければ実行直前に再hashし、同一なら再確認しない", async () => {
    const runner = new FakeRunner();
    runner.runResult.stdout = "claude 1.2.3\n";
    const hashFile = vi.fn(stableHashFile);
    const authorizeExecutable = vi.fn(async () => true);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile,
      authorizeExecutable,
    });

    await manager.handlers.test_cli_connection({
      binaryPath: "/opt/claude",
    });
    await manager.handlers.test_cli_connection({
      binaryPath: "/opt/claude",
    });

    expect(hashFile).toHaveBeenCalledTimes(3);
    expect(authorizeExecutable).toHaveBeenCalledOnce();
    expect(runner.runCalls).toHaveLength(2);
  });

  it("SHA-256 を取得できない実行ファイルは許可確認前に fail-closed する", async () => {
    const runner = new FakeRunner();
    const authorizeExecutable = vi.fn(async () => true);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: async () => null,
      authorizeExecutable,
    });

    await expect(
      manager.handlers.test_cli_connection({
        binaryPath: "/opt/claude",
      }),
    ).rejects.toThrow("CLI executable could not be fingerprinted");
    expect(authorizeExecutable).not.toHaveBeenCalled();
    expect(runner.runCalls).toHaveLength(0);
  });

  it("同じ requested path の canonical target が変われば旧 cache を破棄する", async () => {
    const runner = new FakeRunner();
    runner.runResult.stdout = "claude 1.2.3\n";
    const canonicalPaths = [
      "/opt/v1/claude",
      "/opt/v1/claude",
      "/opt/v2/claude",
      "/opt/v2/claude",
    ];
    const authorizeExecutable = vi.fn(async () => true);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async () => canonicalPaths.shift() ?? "/opt/v2/claude",
      hashFile: stableHashFile,
      authorizeExecutable,
    });

    await manager.handlers.test_cli_connection({
      binaryPath: "/opt/claude",
    });
    await manager.handlers.test_cli_connection({
      binaryPath: "/opt/claude",
    });

    expect(authorizeExecutable).toHaveBeenNthCalledWith(
      1,
      "claude",
      "/opt/v1/claude",
      { sha256: "stable-sha256" },
    );
    expect(authorizeExecutable).toHaveBeenNthCalledWith(
      2,
      "claude",
      "/opt/v2/claude",
      { sha256: "stable-sha256" },
    );
    expect(runner.runCalls.map(({ spec }) => spec.executable)).toEqual([
      "/opt/v1/claude",
      "/opt/v2/claude",
    ]);
  });

  it("許可後に内容が変われば cache を無効化し、stream spawn 前に再確認する", async () => {
    const runner = new FakeRunner();
    runner.runResult.stdout = "claude 1.2.3\n";
    const hashes = [
      "approved-sha",
      "approved-sha",
      "replacement-sha",
      "replacement-sha",
    ];
    const hashFile = vi.fn(async () => hashes.shift() ?? "replacement-sha");
    const authorizeExecutable = vi.fn(async () => true);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile,
      authorizeExecutable,
      chatLaunchBaseDir: chatBase(),
      forceKillAfterMs: 20,
    });

    await manager.handlers.test_cli_connection({
      binaryPath: "/opt/claude",
    });
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: {
        cli: "claude",
        binaryPath: "/opt/claude",
        prompt: "hello",
      },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.finish();
    await expect(send).resolves.toBeNull();

    expect(authorizeExecutable).toHaveBeenNthCalledWith(
      1,
      "claude",
      "/opt/claude",
      { sha256: "approved-sha" },
    );
    expect(authorizeExecutable).toHaveBeenNthCalledWith(
      2,
      "claude",
      "/opt/claude",
      { sha256: "replacement-sha" },
    );
    expect(hashFile).toHaveBeenCalledTimes(4);
  });

  it("再確認ダイアログ中に再び内容が変われば spawn しない", async () => {
    const runner = new FakeRunner();
    runner.runResult.stdout = "claude 1.2.3\n";
    const hashes = [
      "approved-sha",
      "approved-sha",
      "replacement-sha",
      "second-replacement-sha",
    ];
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      chatLaunchBaseDir: chatBase(),
      hashFile: async () => hashes.shift() ?? "second-replacement-sha",
      authorizeExecutable: async () => true,
    });

    await manager.handlers.test_cli_connection({
      binaryPath: "/opt/claude",
    });
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: {
          cli: "claude",
          binaryPath: "/opt/claude",
          prompt: "hello",
        },
      }),
    ).rejects.toThrow("CLI executable changed after authorization");
    expect(runner.startCalls).toHaveLength(0);
  });

  it("Windowsのforward-slash UNC pathはrealpath前に拒否する", async () => {
    const runner = new FakeRunner();
    const resolveRealPath = vi.fn(async (candidate: string) => candidate);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "win32",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: resolveRealPath,
      authorizeExecutable: async () => true,
    });

    await expect(
      manager.handlers.test_cli_connection({
        binaryPath: "//attacker/share/codex.cmd",
      }),
    ).rejects.toThrow("network path");
    expect(resolveRealPath).not.toHaveBeenCalled();
    expect(runner.runCalls).toHaveLength(0);
  });

  it("Windowsのcase-sensitive directoryでは大小文字違いを別grantにする", async () => {
    const runner = new FakeRunner();
    const authorizeExecutable = vi.fn(async () => true);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "win32",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
      authorizeExecutable,
    });

    await manager.handlers.test_cli_connection({
      binaryPath: "C:\\Tools\\claude.cmd",
    });
    await manager.handlers.test_cli_connection({
      binaryPath: "C:\\tools\\claude.cmd",
    });
    expect(authorizeExecutable).toHaveBeenCalledTimes(2);
  });

  it("refresh検出失敗後は古いauto-detected pathを再利用しない", async () => {
    const runner = new FakeRunner();
    const detected: Array<string | null> = [
      "/usr/local/bin/claude",
      null,
      null,
    ];
    const detectBinary = vi.fn(async () => detected.shift() ?? null);
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      detectBinary,
    });

    await expect(
      manager.handlers.detect_cli_binary({ cli: "claude" }),
    ).resolves.toBe("/usr/local/bin/claude");
    await expect(
      manager.handlers.detect_cli_binary({ cli: "claude" }),
    ).resolves.toBeNull();
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow("CLI executable not found: claude");
    expect(runner.startCalls).toHaveLength(0);
    expect(detectBinary).toHaveBeenCalledTimes(3);
  });

  it("並行refreshでは遅れて完了した古い検出結果を復活させない", async () => {
    const runner = new FakeRunner();
    let resolveFirst!: (value: string | null) => void;
    let callCount = 0;
    const detectBinary = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<string | null>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return null;
    });
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      detectBinary,
    });

    const first = manager.handlers.detect_cli_binary({ cli: "claude" });
    await waitFor10s(() => expect(detectBinary).toHaveBeenCalledOnce());
    await expect(
      manager.handlers.detect_cli_binary({ cli: "claude" }),
    ).resolves.toBeNull();
    resolveFirst("/usr/local/bin/claude");
    await expect(first).resolves.toBeNull();
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow("CLI executable not found: claude");
    expect(runner.startCalls).toHaveLength(0);
  });

  it("Claudeは静的model、Codexは安全なargvの出力をparseする", async () => {
    const { manager, runner } = createHarness();
    const claude = await manager.handlers.list_cli_models({
      cli: "claude",
      binaryPath: null,
    });
    expect(claude).toEqual(
      expect.arrayContaining([
        { id: "opus", name: "Opus (latest alias)" },
        { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" },
      ]),
    );
    expect(runner.runCalls).toHaveLength(0);

    runner.runResult.stdout = JSON.stringify({
      models: [
        { slug: "visible", display_name: "Visible", visibility: "list" },
        { slug: "hidden", visibility: "hide" },
      ],
    });
    await expect(
      manager.handlers.list_cli_models({
        cli: "codex",
        binaryPath: "/usr/local/bin/codex",
      }),
    ).resolves.toEqual([{ id: "visible", name: "Visible" }]);
    expect(runner.runCalls.at(-1)?.spec.args).toEqual([
      "debug",
      "models",
      "--bundled",
    ]);
  });

  it("Codexの一覧は、出力のmodel idをそのまま一覧にし、非表示の項目を除く", async () => {
    const { manager, runner } = createHarness();
    runner.runResult.stdout = JSON.stringify({
      models: [
        { slug: "openai/gpt-5", display_name: "gpt-5" },
        { slug: "anthropic/claude", display_name: "claude" },
        { slug: "invalid", visibility: "hide" },
      ],
    });
    await expect(
      manager.handlers.list_cli_models({
        cli: "codex",
        binaryPath: "/usr/local/bin/codex",
      }),
    ).resolves.toEqual([
      { id: "openai/gpt-5", name: "gpt-5" },
      { id: "anthropic/claude", name: "claude" },
    ]);
    expect(runner.runCalls.at(-1)?.spec.kind).toBe("codex");
  });

  it.each([null, "/usr/local/bin/opencode"])(
    "OpenCodeの一覧は実行ファイルを起動せず、空の一覧を返す（binaryPath: %s）",
    async (binaryPath) => {
      const { manager, runner, detectBinary, authorizeExecutable } =
        createHarness();
      runner.runResult.stdout = "openai/gpt-5\n";
      await expect(
        manager.handlers.list_cli_models({ cli: "opencode", binaryPath }),
      ).resolves.toEqual([]);
      expect(runner.runCalls).toHaveLength(0);
      expect(detectBinary).not.toHaveBeenCalled();
      expect(authorizeExecutable).not.toHaveBeenCalled();
    },
  );

  it.each([
    { model: "openai/gpt-5", binaryPath: "opencode" },
    { model: undefined, binaryPath: "opencode" },
    { model: "openai/gpt-5", binaryPath: "/usr/local/bin/opencode" },
    { model: undefined, binaryPath: "/usr/local/bin/opencode" },
  ])(
    "OpenCodeの送信は実行ファイルを起動せず、未対応の識別子で失敗する（model: $model, binaryPath: $binaryPath）",
    async ({ model, binaryPath }) => {
      const { manager, runner, events, detectBinary, authorizeExecutable } =
        createHarness();
      // 子が起動した時も終わるように、先に終えておく。
      runner.nextRunning.finish();
      await expect(
        manager.handlers.send_cli_chat_stream({
          streamId: "stream-opencode",
          payload: { cli: "opencode", binaryPath, model, prompt: "hello" },
        }),
      ).rejects.toMatchObject({ message: "CLI_OPENCODE_UNSUPPORTED" });
      expect(runner.startCalls).toHaveLength(0);
      expect(runner.runCalls).toHaveLength(0);
      expect(detectBinary).not.toHaveBeenCalled();
      expect(authorizeExecutable).not.toHaveBeenCalled();
      expect(events).toEqual([
        {
          channel: "cli:stream-error",
          payload: {
            streamId: "stream-opencode",
            message: "CLI_OPENCODE_UNSUPPORTED",
          },
        },
      ]);

      runner.nextRunning = new FakeRunningProcess();
      const started = new Promise<void>((resolve) => {
        const start = runner.start.bind(runner);
        vi.spyOn(runner, "start").mockImplementationOnce((spec) => {
          const running = start(spec);
          resolve();
          return running;
        });
      });
      const next = manager.handlers.send_cli_chat_stream({
        streamId: "stream-codex",
        payload: {
          cli: "codex",
          binaryPath: "/usr/local/bin/codex",
          prompt: "next",
        },
      });
      await Promise.race([started, next]);
      expect(runner.startCalls).toHaveLength(1);
      runner.nextRunning.finish();
      await expect(next).resolves.toBeNull();
    },
  );

  it("OpenCodeの送信は、先に中止されていた時は実行せず中止として終わる", async () => {
    const { manager, runner, events } = createHarness();
    await expect(
      manager.handlers.abort_cli_chat_stream({ streamId: "stream-opencode" }),
    ).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: false,
    });
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-opencode",
        payload: {
          cli: "opencode",
          binaryPath: "/usr/local/bin/opencode",
          prompt: "hello",
        },
      }),
    ).resolves.toBeNull();
    expect(runner.startCalls).toHaveLength(0);
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-opencode",
          stop_reason: "stopped",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
  });

  it.each(["claude", "codex"] as const)(
    "%s の共通起動場所が利用者の Codex home なら退避も起動もしない",
    async (cli) => {
      const base = chatBase();
      const cwd = path.join(base, "cli-chat-cwd");
      mkdirSync(cwd, { mode: 0o700 });
      writeFileSync(path.join(cwd, "config.toml"), 'model = "user"');
      writeFileSync(path.join(cwd, "auth.json"), "{}");
      const { manager, runner } = createHarness({
        chatLaunchBaseDir: base,
        env: { CODEX_HOME: cwd },
      });
      runner.nextRunning.finish();
      await expect(
        manager.handlers.send_cli_chat_stream({
          streamId: "stream-home",
          payload: { cli, prompt: "hello" },
        }),
      ).rejects.toThrow("Chat launch directory unavailable");
      expect(readdirSync(base)).toEqual(["cli-chat-cwd"]);
      expect(readFileSync(path.join(cwd, "config.toml"), "utf8")).toBe(
        'model = "user"',
      );
      expect(runner.runCalls).toHaveLength(0);
      expect(runner.startCalls).toHaveLength(0);
    },
  );

  it.each(["unset", "link"])("claude の起動場所: %s", async (mode) => {
    const dir = chatBase();
    if (mode === "link") {
      symlinkSync(chatBase(), path.join(dir, "cli-chat-cwd"), "junction");
    }
    const { manager, runner, events } = createHarness({
      chatLaunchBaseDir: mode === "link" ? dir : undefined,
    });
    runner.nextRunning.finish();
    const message = "Failed to spawn CLI: Chat launch directory unavailable";
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow(message);
    expect(runner.startCalls).toHaveLength(0);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: "stream-test", message },
      },
    ]);
  });

  it.each(["abort", "dispose", "deadline"])(
    "claude の起動場所の準備中に %s",
    async (mode) => {
      if (mode === "deadline") {
        vi.useFakeTimers();
        onTestFinished(() => {
          vi.useRealTimers();
        });
      }
      const { manager, runner, events } = createHarness();
      let resume!: (cwd: string) => void;
      const gate = new Promise<string>((resolve) => {
        resume = resolve;
      });
      const prepare = vi
        .spyOn(chatLaunchDirectory, "prepareChatLaunchDirectory")
        .mockReturnValueOnce(gate);
      onTestFinished(() => prepare.mockRestore());
      runner.nextRunning.finish();
      const streamId = "stream-test";
      const send = manager.handlers.send_cli_chat_stream({
        streamId,
        payload: { cli: "claude", prompt: "hello" },
      });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
      if (mode === "abort") {
        const abort = manager.handlers.abort_cli_chat_stream({ streamId });
        resume(chatBase());
        await expect(send).resolves.toBeNull();
        await expect(abort).resolves.toEqual({
          abortCommandAcknowledged: true,
          transportTerminationObserved: true,
        });
        expect(events).toMatchObject([
          {
            channel: "cli:stream-done",
            payload: { streamId, stop_reason: "stopped" },
          },
        ]);
      } else if (mode === "deadline") {
        vi.advanceTimersByTime(300_000);
        resume(chatBase());
        await expect(send).rejects.toThrow("CLI stream timed out");
      } else {
        manager.disposeAll();
        resume(chatBase());
        await expect(send).rejects.toThrow("CLI manager is disposed");
      }
      expect(runner.startCalls).toHaveLength(0);
    },
  );

  it.each([
    ["stderr", "", `network 429\n${diagnostic}\n`],
    ["stderr: 色の指定と空白", "", `\u001b[31m  ${diagnostic}  \u001b[0m`],
    ["stderr: Error の接頭辞と改行なし", "", `Error: ${diagnostic}`],
  ])("claude の起動時の診断: %s", async (_, stdout, stderr) => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(stdout);
    runner.nextRunning.stderr.write(stderr);
    runner.nextRunning.finish(1);
    const message = "CLI_CLAUDE_MANAGED_MCP";
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow(message);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: "stream-test", message },
      },
    ]);
    expect(runner.startCalls).toHaveLength(1);
  });

  it.each([
    [
      "stdout: 平文の行",
      `Error: ${diagnostic}\r\n`,
      "",
      "CLI `claude` exited with code 1",
    ],
    [
      "stdout: error の行",
      JSON.stringify({ type: "error", message: diagnostic }),
      "",
      "CLI `claude` exited with code 1",
    ],
    [
      "stderr: 行の後ろに文字",
      "",
      `${diagnostic} (retry)\n`,
      `CLI \`claude\` exited with code 1: ${diagnostic} (retry)`,
    ],
    [
      "stderr: 行の前に文字",
      "",
      `note ${diagnostic}\n`,
      `CLI \`claude\` exited with code 1: note ${diagnostic}`,
    ],
  ])(
    "claude の起動時の診断が行全体と一致しない: %s",
    async (_, stdout, stderr, message) => {
      const { manager, runner, events } = createHarness();
      runner.nextRunning.stdout.write(stdout);
      runner.nextRunning.stderr.write(stderr);
      runner.nextRunning.finish(1);
      await expect(
        manager.handlers.send_cli_chat_stream({
          streamId: "stream-test",
          payload: { cli: "claude", prompt: "hello" },
        }),
      ).rejects.toThrow(message);
      expect(events).toEqual([
        {
          channel: "cli:stream-error",
          payload: { streamId: "stream-test", message },
        },
      ]);
      expect(runner.startCalls).toHaveLength(1);
    },
  );

  it("claude の起動時の診断: stdout の is_error の result と判定の行の無い stderr", async () => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(
      JSON.stringify({ type: "result", is_error: true, result: diagnostic }),
    );
    runner.nextRunning.finish(1);
    const message = "CLI `claude` exited with code 1";
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow(message);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: "stream-test", message },
      },
    ]);
  });

  it("claude の起動時の診断: is_error の result と判定の行の無い stderr は一般の失敗の文に stderr を入れない", async () => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(
      JSON.stringify({ type: "result", is_error: true, result: diagnostic }),
    );
    runner.nextRunning.stderr.write("network 429\n");
    runner.nextRunning.finish(1);
    const message = "CLI `claude` exited with code 1";
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow(message);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: "stream-test", message },
      },
    ]);
  });

  it.each([undefined, "end_turn"])(
    "claude の本文と is_error は %s でも error で確定する",
    async (stop_reason) => {
      const { manager, runner, events } = createHarness();
      runner.nextRunning.stdout.write(
        [
          '{"type":"assistant","message":{"content":[{"type":"text","text":"answer"}]}}',
          JSON.stringify({
            type: "result",
            is_error: true,
            stop_reason,
            result: diagnostic,
          }),
          "",
        ].join("\n"),
      );
      runner.nextRunning.finish(1);
      await expect(
        manager.handlers.send_cli_chat_stream({
          streamId: "stream-test",
          payload: { cli: "claude", prompt: "hello" },
        }),
      ).resolves.toBeNull();
      expect(events).toMatchObject([
        { channel: "cli:stream-chunk", payload: { delta: "answer" } },
        {
          channel: "cli:stream-done",
          payload: { streamId: "stream-test", stop_reason: "error" },
        },
      ]);
    },
  );

  it("claude の is_error の result の後に停止されても成功の終端のまま", async () => {
    const { manager, runner, events } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-error-then-abort",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.stdout.write(
      `${JSON.stringify({ type: "result", is_error: true, result: diagnostic })}\n`,
    );
    const abort = manager.handlers.abort_cli_chat_stream({
      streamId: "stream-error-then-abort",
    });
    runner.nextRunning.finish(1);
    await expect(abort).resolves.toMatchObject({
      abortCommandAcknowledged: true,
    });
    await expect(send).resolves.toBeNull();
    expect(events).toMatchObject([
      {
        channel: "cli:stream-done",
        payload: { streamId: "stream-error-then-abort" },
      },
    ]);
  });

  it("claude の is_error の result と子の 0 終了は成功の終端のまま", async () => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(
      `${JSON.stringify({ type: "result", is_error: true, result: diagnostic })}\n`,
    );
    runner.nextRunning.finish(0);
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).resolves.toBeNull();
    expect(events).toMatchObject([
      { channel: "cli:stream-done", payload: { streamId: "stream-test" } },
    ]);
  });

  it("claude の起動時の診断: is_error の result の後でも判定の行が stderr にあれば専用の失敗", async () => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(
      `${JSON.stringify({ type: "result", is_error: true, result: "startup failed" })}\n`,
    );
    runner.nextRunning.stderr.write(`${diagnostic}\n`);
    runner.nextRunning.finish(1);
    const message = "CLI_CLAUDE_MANAGED_MCP";
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow(message);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: "stream-test", message },
      },
    ]);
  });

  it("claude の起動時の診断: 成功の result と判定の行の stderr", async () => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(
      `${JSON.stringify({ type: "result", is_error: false, result: "ok" })}\n`,
    );
    runner.nextRunning.stderr.write(`${diagnostic}\n`);
    runner.nextRunning.finish(1);
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).resolves.toBeNull();
    expect(events).toMatchObject([{ channel: "cli:stream-done" }]);
  });

  it.each([
    ["同じ chunk", [`${diagnostic}\n`]],
    [
      "行の途中で chunk が割れる",
      [diagnostic.slice(0, 30), `${diagnostic.slice(30)}\n`],
    ],
  ])(
    "claude の起動時の診断: 判定の行の後に上限を超える stderr が続く（%s）",
    async (_, chunks) => {
      const { manager, runner, events } = createHarness();
      for (const chunk of chunks) runner.nextRunning.stderr.write(chunk);
      for (let i = 0; i < 5; i += 1) {
        runner.nextRunning.stderr.write("x".repeat(16 * 1024));
      }
      runner.nextRunning.finish(1);
      const message = "CLI_CLAUDE_MANAGED_MCP";
      await expect(
        manager.handlers.send_cli_chat_stream({
          streamId: "stream-test",
          payload: { cli: "claude", prompt: "hello" },
        }),
      ).rejects.toThrow(message);
      expect(events).toEqual([
        {
          channel: "cli:stream-error",
          payload: { streamId: "stream-test", message },
        },
      ]);
    },
  );

  it("claude の起動時の診断: 複数行の入力と同じ内容の stderr", async () => {
    const prompt = [
      "[system]",
      "answer briefly.",
      "",
      "[user]",
      diagnostic,
    ].join("\n");
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stderr.write(prompt);
    runner.nextRunning.finish(1);
    const message = `CLI \`claude\` exited with code 1: ${prompt}`;
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt },
      }),
    ).rejects.toThrow(message);
    expect(events).toEqual([
      {
        channel: "cli:stream-error",
        payload: { streamId: "stream-test", message },
      },
    ]);
  });

  it.each(["file", "link"])(
    "claude の起動場所と実行ファイルの再確認: %s",
    async (mode) => {
      const base = chatBase();
      const cwd = path.join(base, "cli-chat-cwd");
      const runner = new FakeRunner();
      runner.runResult.stdout = "claude 1.2.3\n";
      const fake = fakeExecutableFile({ sha256: "sha-1", stat: fileStat(1n) });
      let confirm!: (allowed: boolean) => void;
      let calls = 0;
      const authorizeExecutable = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return true;
        return new Promise<boolean>((resolve) => {
          confirm = resolve;
        });
      });
      const manager = createCliAiManager(() => {}, {
        runner,
        platform: "linux",
        isFile: async () => true,
        realPath: async (candidate) => candidate,
        hashFile: fake.hashFile,
        statFile: fake.statFile,
        detectBinary: async () => "/usr/local/bin/claude",
        authorizeExecutable,
        forceKillAfterMs: 20,
        chatLaunchBaseDir: base,
      });
      await manager.handlers.test_cli_connection({ binaryPath: "/opt/claude" });
      fake.file.sha256 = "sha-2";
      fake.file.stat = fileStat(2n);
      const send = manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", binaryPath: "/opt/claude", prompt: "hello" },
      });
      await waitFor10s(() =>
        expect(authorizeExecutable).toHaveBeenCalledTimes(2),
      );
      rmSync(cwd, { recursive: true, force: true });
      if (mode === "file") {
        mkdirSync(cwd, { mode: 0o700 });
        writeFileSync(path.join(cwd, "sample.txt"), "data");
      } else {
        const target = path.join(base, "target");
        mkdirSync(target);
        symlinkSync(target, cwd, "junction");
      }
      runner.nextRunning.finish();
      confirm(true);
      if (mode === "file") {
        await expect(send).resolves.toBeNull();
        expect(runner.startCalls).toHaveLength(1);
        expect(runner.startCalls[0]?.cwd).toBe(cwd);
        expect(lstatSync(cwd).isSymbolicLink()).toBe(false);
        expect(readdirSync(cwd)).toEqual([]);
      } else {
        await expect(send).rejects.toThrow(
          "Failed to spawn CLI: Chat launch directory unavailable",
        );
        expect(runner.startCalls).toHaveLength(0);
      }
    },
  );

  const ownerCannotEnterSkip = !process.getuid || process.getuid() === 0;
  it.skipIf(ownerCannotEnterSkip)(
    "claude の起動場所: 所有者の実行の権限が無い空の場所も 0700 に絞って起動する",
    async () => {
      const base = chatBase();
      const cwd = path.join(base, "cli-chat-cwd");
      mkdirSync(cwd, { mode: 0o700 });
      chmodSync(cwd, 0o600);
      try {
        const { manager, runner } = createHarness({
          chatLaunchBaseDir: base,
        });
        runner.nextRunning.finish();
        await manager.handlers.send_cli_chat_stream({
          streamId: "stream-test",
          payload: { cli: "claude", prompt: "hello" },
        });
        expect(runner.startCalls.map((spec) => spec.cwd)).toEqual([cwd]);
        expect(lstatSync(cwd).mode & 0o777).toBe(0o700);
      } finally {
        chmodSync(cwd, 0o700);
      }
    },
  );

  it.each([
    ["claude", "", "unknown option --strict-mcp-config"],
    ["claude", JSON.stringify({ type: "user", message: diagnostic }), "other"],
    ["claude", "", `prompt: ${diagnostic}`],
    ["codex", "", diagnostic],
  ])("%s の終了時の診断 %s %s", async (cli, stdout, stderr) => {
    const { manager, runner } = createHarness();
    runner.nextRunning.stdout.write(stdout);
    runner.nextRunning.stderr.write(stderr);
    runner.nextRunning.finish(2);
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli, prompt: diagnostic },
      }),
    ).rejects.toThrow(`exited with code 2: ${stderr}`);
  });

  it("claude の正常終了時の診断", async () => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stderr.write(diagnostic);
    runner.nextRunning.finish();
    await manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: diagnostic },
    });
    expect(events).toMatchObject([{ channel: "cli:stream-done" }]);
  });

  it.each([0, 1])("claude の返答と終了コード %i", async (exitCode) => {
    const { manager, runner, events } = createHarness();
    runner.nextRunning.stdout.write(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: diagnostic }] },
      }),
    );
    runner.nextRunning.stderr.write(diagnostic);
    runner.nextRunning.finish(exitCode);
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    if (exitCode)
      await expect(send).rejects.toThrow(`exited with code 1: ${diagnostic}`);
    else await expect(send).resolves.toBeNull();
    expect(events[0]).toMatchObject({
      channel: "cli:stream-chunk",
      payload: { delta: diagnostic },
    });
  });

  it.each([
    [
      "claude",
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "本文" }] },
      },
    ],
    [
      "codex",
      { type: "item.completed", item: { type: "agent_message", text: "本文" } },
    ],
  ] as const)(
    "%s の本文の後に終端行なしで exit 0 なら missing_terminal",
    async (cli, chunk) => {
      const { manager, runner, events } = createHarness();
      runner.nextRunning.stdout.write(`${JSON.stringify(chunk)}\n`);
      runner.nextRunning.finish(0);
      await manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli, prompt: "hello" },
      });
      expect(events).toMatchObject([
        { channel: "cli:stream-chunk", payload: { delta: "本文" } },
        {
          channel: "cli:stream-done",
          payload: { stop_reason: "missing_terminal" },
        },
      ]);
    },
  );

  it("streamはchunkを配信し、adapter Doneを終端で一度だけemitする", async () => {
    const chatLaunchBaseDir = chatBase();
    const { manager, runner, events } = createHarness({ chatLaunchBaseDir });
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: {
        cli: "claude",
        binaryPath: "/usr/local/bin/claude",
        model: "sonnet",
        prompt: "hello",
      },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    expect(runner.startCalls[0]).toStrictEqual({
      ...buildCliInvocation("claude", "/usr/local/bin/claude", {
        model: "sonnet",
        prompt: "hello",
      }),
      cwd: path.join(chatLaunchBaseDir, "cli-chat-cwd"),
    });
    runner.nextRunning.stdout.write(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}\n',
    );
    runner.nextRunning.stdout.write(
      '{"type":"result","usage":{"input_tokens":3,"output_tokens":1},"stop_reason":"end_turn"}\n',
    );
    runner.nextRunning.finish();
    await expect(send).resolves.toBeNull();

    expect(events).toEqual([
      {
        channel: "cli:stream-chunk",
        payload: {
          streamId: "stream-test",
          delta: "Hello",
          block_type: "text",
        },
      },
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-test",
          stop_reason: "end_turn",
          input_tokens: 3,
          output_tokens: 1,
        },
      },
    ]);
  });

  it("streamIdをstrict検証し、mismatched binaryと並行2本目をevent誤配信なしで拒否する", async () => {
    const { manager, runner, events } = createHarness();
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "   ",
        payload: { cli: "codex", prompt: "missing correlation" },
      }),
    ).rejects.toThrow(/streamId.*non-empty/iu);
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: {
          cli: "claude",
          binaryPath: "/usr/bin/node",
          prompt: "console.log('pwned')",
        },
      }),
    ).rejects.toThrow(/does not match CLI kind/);
    expect(runner.startCalls).toHaveLength(0);

    const first = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "codex", prompt: "first" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-busy",
        payload: { cli: "codex", prompt: "second" },
      }),
    ).rejects.toThrow("CLI stream is already running");
    expect(events).toEqual([]);
    runner.nextRunning.stdout.write('{"type":"turn.completed"}\n');
    runner.nextRunning.finish();
    await first;
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-test",
          stop_reason: "end_turn",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
  });

  it("Codexの送信でもabortは対象childだけをTERMし、late deltaを旧IDのまま残してから次streamを分離する", async () => {
    const { manager, runner, events } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "codex", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));

    const abort = manager.handlers.abort_cli_chat_stream({
      streamId: "stream-test",
    });
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGTERM");
    runner.nextRunning.stdout.write(
      '{"type":"item.updated","item":{"id":"m1","item_type":"assistant_message","text":"late"}}\n',
    );
    runner.nextRunning.finish(null, "SIGTERM");
    await expect(abort).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: true,
    });
    await expect(send).resolves.toBeNull();
    runner.nextRunning = new FakeRunningProcess();
    const next = manager.handlers.send_cli_chat_stream({
      streamId: "stream-next",
      payload: { cli: "claude", prompt: "next" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(2));
    runner.nextRunning.stdout.write(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"next"}]}}\n',
    );
    runner.nextRunning.stdout.write('{"type":"result"}\n');
    runner.nextRunning.finish();
    await next;
    expect(events).toEqual([
      {
        channel: "cli:stream-chunk",
        payload: {
          streamId: "stream-test",
          delta: "late",
          block_type: "text",
        },
      },
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-test",
          stop_reason: "stopped",
          input_tokens: null,
          output_tokens: null,
        },
      },
      {
        channel: "cli:stream-chunk",
        payload: {
          streamId: "stream-next",
          delta: "next",
          block_type: "text",
        },
      },
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-next",
          stop_reason: "end_turn",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
  });

  it("OpenCode の step_finish 後の error は追加の text があるときだけ欠落にする", () => {
    const [terminal] = createCliLineAdapter("opencode").parseLine(
      '{"type":"step_finish","part":{"reason":"stop"}}',
    );
    if (terminal?.type !== "done") throw new Error("expected step_finish");
    for (const [late, expected] of [
      ["", "stop"],
      ['{"type":"text","part":{"text":""}}', "stop"],
      ['{"type":"text","part":{"text":"追加"}}', "missing_terminal"],
    ]) {
      const end = new CliStreamEnd();
      end.stopReason = terminal.stopReason;
      if (late) end.observeLateLine("opencode", late);
      expect(end.stopReason).toBe("stop");
      end.observeLateLine("opencode", '{"type":"error"}');
      expect(end.stopReason).toBe(expected);
    }
  });

  it.each([
    ["停止 → 追加本文 → error", 0, "end_turn"],
    ["追加本文 → 停止 → error", 1, "end_turn"],
    ["追加本文 → error → 停止", 2, "missing_terminal"],
  ] as const)("Claude の正常終端後に %s", async (_, before, expected) => {
    const { manager, runner, events } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-provider-first",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.stdout.write(
      '{"type":"result","usage":{"input_tokens":7,"output_tokens":3},"stop_reason":"end_turn"}\n',
    );

    const lines = [
      '{"type":"assistant","message":{"content":[{"type":"text","text":"late evidence"}]}}\n',
      '{"type":"result","usage":{"input_tokens":99,"output_tokens":99},"stop_reason":"error"}\n',
    ];
    const { stdout } = runner.nextRunning;
    for (const line of lines.slice(0, before)) stdout.write(line);
    const abort = manager.handlers.abort_cli_chat_stream({
      streamId: "stream-provider-first",
    });
    for (const line of lines.slice(before)) stdout.write(line);
    runner.nextRunning.finish(null, "SIGTERM");

    await expect(abort).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: true,
    });
    await expect(send).resolves.toBeNull();
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-provider-first",
          stop_reason: expected,
          input_tokens: 7,
          output_tokens: 3,
        },
      },
    ]);
  });

  it.each([
    [true, false, "end_turn", ["本文"]],
    [false, false, "stopped", ["本文", "追加"]],
    [true, true, "end_turn", ["本文"]],
    [false, true, "stopped", ["本文", "追加"]],
  ] as const)(
    "Codex の追加出力後に利用者が停止（正常終端済み: %s、通信エラー: %s）なら %s",
    async (terminalFirst, transportError, reason, deltas) => {
      const { manager, runner, events } = createHarness();
      const streamId = "stream-codex-stop";
      const send = manager.handlers.send_cli_chat_stream({
        streamId,
        payload: { cli: "codex", prompt: "hello" },
      });
      await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
      const { stdout } = runner.nextRunning;
      const terminal =
        '{"type":"turn.completed","usage":{"output_tokens":3}}\n';
      stdout.write(
        '{"type":"item.updated","item":{"type":"agent_message","delta":"本文"}}\n',
      );
      if (terminalFirst) stdout.write(terminal);
      stdout.write(
        '{"type":"item.updated","item":{"type":"agent_message","delta":"追加"}}\n',
      );

      // 読み取り失敗を catch する前に、同じターンで停止を知らせる。
      if (transportError) stdout.emit("error", new Error("connection reset"));
      const abort = manager.handlers.abort_cli_chat_stream({ streamId });
      if (!terminalFirst && !transportError) stdout.write(terminal);
      runner.nextRunning.finish(null, "SIGTERM");

      await expect(send).resolves.toBeNull();
      await expect(abort).resolves.toEqual({
        abortCommandAcknowledged: true,
        transportTerminationObserved: true,
      });
      expect(events).toEqual([
        ...deltas.map((delta) => ({
          channel: "cli:stream-chunk",
          payload: { streamId, delta, block_type: "text" },
        })),
        {
          channel: "cli:stream-done",
          payload: {
            streamId,
            stop_reason: reason,
            input_tokens: null,
            output_tokens: terminalFirst ? 3 : null,
          },
        },
      ]);
    },
  );

  it.each([
    ["claude", "", '{"type":"result","is_error":true}', 0, "end_turn"],
    [
      "claude",
      '{"type":"assistant","message":{"content":[{"type":"text","text":"late"}]}}',
      "",
      2,
      "missing_terminal",
    ],
    [
      "claude",
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"test"}]}}',
      '{"type":"result","is_error":true}',
      0,
      "missing_terminal",
    ],
    ["codex", "", '{"type":"error","message":"late"}', 1, "end_turn"],
    [
      "codex",
      '{"type":"item.updated","item":{"type":"reasoning","text":"late"}}',
      "",
      1,
      "end_turn",
    ],
    [
      "codex",
      '{"type":"item.completed","item":{"type":"agent_message","text":"late"}}',
      '{"type":"error","message":"failed"}',
      0,
      "missing_terminal",
    ],
    [
      "codex",
      '{"type":"item.started","item":{"type":"mcp_tool_call"}}',
      "",
      1,
      "missing_terminal",
    ],
  ] as const)(
    "%s が正常終端後に失敗したら、追加の本文・道具 %j があるときだけ欠落にする",
    async (cli, late, failure, exitCode, expected) => {
      const { manager, runner, events } = createHarness();
      const type = cli === "claude" ? "result" : "turn.completed";
      runner.nextRunning.stdout.write(
        [
          JSON.stringify({ type, usage: { output_tokens: 3 } }),
          late,
          failure,
          "",
        ].join("\n"),
      );
      runner.nextRunning.finish(exitCode);
      await expect(
        manager.handlers.send_cli_chat_stream({
          streamId: "stream-test",
          payload: { cli, prompt: "hello" },
        }),
      ).resolves.toBeNull();
      expect(events).toEqual([
        {
          channel: "cli:stream-done",
          payload: {
            streamId: "stream-test",
            stop_reason: expected,
            input_tokens: null,
            output_tokens: 3,
          },
        },
      ]);
    },
  );

  it("provider terminal後のnon-zero exitは成功terminalを上書きしない", async () => {
    const { manager, runner, events } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-provider-exit",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.stdout.write(
      '{"type":"result","usage":{"input_tokens":7,"output_tokens":3},"stop_reason":"end_turn"}\n',
    );
    runner.nextRunning.stderr.write("late process diagnostic");
    runner.nextRunning.finish(2);

    await expect(send).resolves.toBeNull();
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-provider-exit",
          stop_reason: "end_turn",
          input_tokens: 7,
          output_tokens: 3,
        },
      },
    ]);
  });

  it("provider terminal後のstdout limit失敗も成功terminalを上書きしない", async () => {
    const { manager, runner, events } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-provider-stdout-limit",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.stdout.write(
      '{"type":"result","usage":{"input_tokens":5,"output_tokens":2},"stop_reason":"end_turn"}\n',
    );
    runner.nextRunning.stdout.write("x".repeat(MAX_CLI_LINE_BYTES + 1));
    runner.nextRunning.finish(2);

    await expect(send).resolves.toBeNull();
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-provider-stdout-limit",
          stop_reason: "end_turn",
          input_tokens: 5,
          output_tokens: 2,
        },
      },
    ]);
  });

  it("spawn準備中のabortも失わず、childを起動せずstopped Doneにする", async () => {
    const events: EmittedEvent[] = [];
    const runner = new FakeRunner();
    let resolveIsFile!: (value: boolean) => void;
    const isFile = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveIsFile = resolve;
        }),
    );
    const manager = createCliAiManager(
      (channel, payload) => events.push({ channel, payload }),
      {
        runner,
        platform: "linux",
        statFile: noStatFile,
        isFile,
        realPath: async (candidate) => candidate,
        hashFile: stableHashFile,
        authorizeExecutable: async () => true,
        forceKillAfterMs: 20,
      },
    );

    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: {
        cli: "claude",
        binaryPath: "/usr/local/bin/claude",
        prompt: "hello",
      },
    });
    await waitFor10s(() => expect(isFile).toHaveBeenCalledOnce());
    const abort = manager.handlers.abort_cli_chat_stream({
      streamId: "stream-test",
    });
    resolveIsFile(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runner.startCalls).toHaveLength(0);
    await expect(send).resolves.toBeNull();
    await expect(abort).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: true,
    });
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-test",
          stop_reason: "stopped",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
  });

  it("abort-before-send tombstoneは同じstreamIdだけをzero-spawn stoppedにする", async () => {
    const { manager, runner, events } = createHarness();
    await expect(
      manager.handlers.abort_cli_chat_stream({ streamId: "stream-future" }),
    ).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: false,
    });

    await expect(
      manager.handlers.send_cli_chat_stream({
        streamId: "stream-future",
        payload: { cli: "claude", prompt: "must not spawn" },
      }),
    ).resolves.toBeNull();

    expect(runner.startCalls).toHaveLength(0);
    expect(events).toEqual([
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-future",
          stop_reason: "stopped",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
  });

  it("wrong streamId abortはactive runへ影響せず、completed IDのreceiptを再利用する", async () => {
    const { manager, runner, events } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-a",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));

    await expect(
      manager.handlers.abort_cli_chat_stream({ streamId: "stream-wrong" }),
    ).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: false,
    });
    expect(runner.nextRunning.terminate).not.toHaveBeenCalled();
    runner.nextRunning.stdout.write(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"A"}]}}\n',
    );
    runner.nextRunning.stdout.write('{"type":"result"}\n');
    runner.nextRunning.finish();
    await send;

    expect(events).toEqual([
      {
        channel: "cli:stream-chunk",
        payload: { streamId: "stream-a", delta: "A", block_type: "text" },
      },
      {
        channel: "cli:stream-done",
        payload: {
          streamId: "stream-a",
          stop_reason: "end_turn",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
    await expect(
      manager.handlers.abort_cli_chat_stream({ streamId: "stream-a" }),
    ).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: true,
    });
  });

  it("timeout fallbackだけのabort receiptはtransportTerminationObserved=false", async () => {
    const { manager, runner } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-timeout",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));

    await expect(
      manager.handlers.abort_cli_chat_stream({ streamId: "stream-timeout" }),
    ).resolves.toEqual({
      abortCommandAcknowledged: true,
      transportTerminationObserved: false,
    });
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGTERM");
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGKILL");

    runner.nextRunning.finish(null, "SIGKILL");
    await send;
  });

  it("spawn/非zero/巨大lineはerror eventとinvoke rejectの両方にする", async () => {
    const spawnHarness = createHarness();
    spawnHarness.runner.startError = new Error("ENOENT");
    await expect(
      spawnHarness.manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      }),
    ).rejects.toThrow("Failed to spawn CLI");
    expect(spawnHarness.events).toEqual([
      {
        channel: "cli:stream-error",
        payload: {
          streamId: "stream-test",
          message: expect.stringContaining("Failed to spawn CLI"),
        },
      },
    ]);

    const exitHarness = createHarness();
    const exiting = exitHarness.runner.nextRunning;
    exiting.stderr.once("resume", () => {
      exiting.stderr.write("fatal auth error");
      exiting.finish(2);
    });
    const failed = exitHarness.manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "codex", prompt: "hello" },
    });
    await expect(failed).rejects.toThrow(
      /exited with code 2.*fatal auth error/,
    );
    expect(exitHarness.runner.startCalls).toHaveLength(1);
    expect(exitHarness.events.at(-1)?.channel).toBe("cli:stream-error");

    const lineHarness = createHarness();
    const noisy = lineHarness.runner.nextRunning;
    noisy.stdout.once("resume", () => {
      noisy.stdout.write("x".repeat(MAX_CLI_LINE_BYTES + 1));
      noisy.finish();
    });
    const oversized = lineHarness.manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    await expect(oversized).rejects.toThrow("CLI stdout line exceeds limit");
    expect(lineHarness.runner.startCalls).toHaveLength(1);
    expect(lineHarness.events.at(-1)?.channel).toBe("cli:stream-error");
  });

  it("stream全体のbyte上限を超えたchildを停止してrejectする", async () => {
    const events: EmittedEvent[] = [];
    const runner = new FakeRunner();
    const manager = createCliAiManager(
      (channel, payload) => events.push({ channel, payload }),
      {
        runner,
        platform: "linux",
        statFile: noStatFile,
        isFile: async () => true,
        realPath: async (candidate) => candidate,
        detectBinary: async (kind) => `/usr/local/bin/${kind}`,
        hashFile: stableHashFile,
        authorizeExecutable: async () => true,
        chatLaunchBaseDir: chatBase(),
        maxStreamBytes: 64,
        maxStreamLines: 100,
        forceKillAfterMs: 20,
      },
    );
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.stdout.write("{}\n".repeat(32));
    runner.nextRunning.finish();

    await expect(send).rejects.toThrow("CLI stdout exceeds total byte limit");
    expect(events.at(-1)?.channel).toBe("cli:stream-error");
  });

  it("stream全体のline上限を超えたchildを停止してrejectする", async () => {
    const runner = new FakeRunner();
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      detectBinary: async (kind) => `/usr/local/bin/${kind}`,
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      maxStreamBytes: 1024,
      chatLaunchBaseDir: chatBase(),
      maxStreamLines: 2,
      forceKillAfterMs: 20,
    });
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    runner.nextRunning.stdout.write("{}\n{}\n{}\n");
    runner.nextRunning.finish();

    await expect(send).rejects.toThrow("CLI stdout exceeds line limit");
  });

  it("main側deadlineでhang childを停止してtimeoutとしてrejectする", async () => {
    // 期限は偽の時計で進める。実時計のままだと、起動の前のパス解決や照合が遅い時に期限が先に切れる。
    vi.useFakeTimers();
    try {
      const runner = new FakeRunner();
      // 子の起動を確かめる合図。runner.start の中で解決し、run の登録（同じ同期区間）の後で期限を進める。
      const started = new Promise<void>((resolve) => {
        const start = runner.start.bind(runner);
        vi.spyOn(runner, "start").mockImplementationOnce((spec) => {
          resolve();
          return start(spec);
        });
      });
      const manager = createCliAiManager(() => {}, {
        runner,
        platform: "linux",
        statFile: noStatFile,
        isFile: async () => true,
        realPath: async (candidate) => candidate,
        detectBinary: async (kind) => `/usr/local/bin/${kind}`,
        hashFile: stableHashFile,
        authorizeExecutable: async () => true,
        chatLaunchBaseDir: chatBase(),
        streamTimeoutMs: 20,
        forceKillAfterMs: 20,
      });
      const send = manager.handlers.send_cli_chat_stream({
        streamId: "stream-test",
        payload: { cli: "claude", prompt: "hello" },
      });
      await Promise.race([started, send]);
      vi.advanceTimersByTime(20);
      expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGTERM");
      runner.nextRunning.finish(null, "SIGTERM");

      await expect(send).rejects.toThrow("CLI stream timed out after 20ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("main側deadlineはpath解決時間も含み、期限後にchildを起動しない", async () => {
    const runner = new FakeRunner();
    let resolveRealPath!: (candidate: string) => void;
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async () =>
        new Promise<string>((resolve) => {
          resolveRealPath = resolve;
        }),
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      streamTimeoutMs: 20,
      forceKillAfterMs: 20,
    });
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: {
        cli: "claude",
        binaryPath: "/usr/local/bin/claude",
        prompt: "hello",
      },
    });
    const expectation = expect(send).rejects.toThrow(
      "CLI stream timed out after 20ms",
    );
    await waitFor10s(() => expect(resolveRealPath).toBeTypeOf("function"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    resolveRealPath("/usr/local/bin/claude");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runner.startCalls).toHaveLength(0);
    await expectation;
  });

  it("disposeAllはactive childを停止する", async () => {
    const { manager, runner } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));
    manager.disposeAll();
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGTERM");
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGKILL");
    expect(runner.disposeAll).toHaveBeenCalledOnce();
    runner.nextRunning.finish(null, "SIGTERM");
    await send;
  });

  it("disposeAll後はcapture系handlerもfail-closedにする", async () => {
    const { manager, runner } = createHarness();
    manager.disposeAll();

    await expect(
      manager.handlers.test_cli_connection({
        binaryPath: "/usr/local/bin/claude",
      }),
    ).rejects.toThrow("CLI manager is disposed");
    expect(runner.runCalls).toHaveLength(0);
  });

  it("profile egress quiescence cancels pending detection before spawn", async () => {
    const runner = new FakeRunner();
    let resolveDetection!: (value: string) => void;
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      detectBinary: async () =>
        new Promise<string>((resolve) => {
          resolveDetection = resolve;
        }),
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
    });
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(resolveDetection).toBeTypeOf("function"));

    const quiesce = manager.quiesceForProfileEgress();
    expect(runner.startCalls).toHaveLength(0);
    resolveDetection("/usr/local/bin/claude");

    await expect(send).rejects.toThrow("CLI manager is disposed");
    await quiesce;
    expect(runner.startCalls).toHaveLength(0);
  });

  it("profile egress quiescence awaits a direct detection handler", async () => {
    let resolveDetection!: (value: string) => void;
    const manager = createCliAiManager(() => {}, {
      runner: new FakeRunner(),
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      detectBinary: async () =>
        new Promise<string>((resolve) => {
          resolveDetection = resolve;
        }),
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
    });
    const detection = manager.handlers.detect_cli_binary({ cli: "claude" });
    await waitFor10s(() => expect(resolveDetection).toBeTypeOf("function"));

    let quiesced = false;
    const quiesce = manager.quiesceForProfileEgress().then(() => {
      quiesced = true;
    });
    expect(quiesced).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(quiesced).toBe(false);
    resolveDetection("/usr/local/bin/claude");

    await expect(detection).rejects.toThrow("CLI manager is disposed");
    await quiesce;
    expect(quiesced).toBe(true);
  });

  it("profile egress quiescence awaits active CLI transport termination", async () => {
    const { manager, runner } = createHarness();
    const send = manager.handlers.send_cli_chat_stream({
      streamId: "stream-test",
      payload: { cli: "claude", prompt: "hello" },
    });
    await waitFor10s(() => expect(runner.startCalls).toHaveLength(1));

    let quiesced = false;
    const quiesce = manager.quiesceForProfileEgress().then(() => {
      quiesced = true;
    });
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGTERM");
    expect(runner.nextRunning.terminate).toHaveBeenCalledWith("SIGKILL");
    await Promise.resolve();
    expect(quiesced).toBe(false);

    runner.nextRunning.finish(null, "SIGTERM");
    await expect(send).resolves.toBeNull();
    await quiesce;
    expect(quiesced).toBe(true);
  });

  it("profile egress quiescence awaits an in-flight capture command", async () => {
    let resolveRun!: (result: CliProcessResult) => void;
    const run = vi.fn(
      () =>
        new Promise<CliProcessResult>((resolve) => {
          resolveRun = resolve;
        }),
    );
    const disposeAll = vi.fn();
    const runner: CliProcessRunner = {
      run,
      start: () => {
        throw new Error("unexpected stream child");
      },
      disposeAll,
    };
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
    });
    const checking = manager.handlers.test_cli_connection({
      binaryPath: "/usr/local/bin/claude",
    });
    await waitFor10s(() => expect(run).toHaveBeenCalledOnce());

    const quiesce = manager.quiesceForProfileEgress();
    expect(disposeAll).toHaveBeenCalledOnce();
    resolveRun({ exitCode: 0, signal: null, stdout: "claude 1.0", stderr: "" });

    await expect(checking).resolves.toBe("claude 1.0");
    await quiesce;
  });

  it.each([
    ["4MiB output overflow", "CLI command output exceeds limit"],
    ["capture timeout", "CLI command timed out after 10000ms"],
  ])(
    "profile egress waits for the child close after an early %s capture rejection",
    async (_label, rejectionMessage) => {
      let resolveChildClose!: () => void;
      const childClosed = new Promise<void>((resolve) => {
        resolveChildClose = resolve;
      });
      const runner: CliProcessRunner = {
        run: vi.fn(async () => {
          throw new Error(rejectionMessage);
        }),
        start: () => {
          throw new Error("unexpected stream child");
        },
        disposeAll: vi.fn(),
        quiesceForProfileEgress: vi.fn(() => childClosed),
      };
      const manager = createCliAiManager(() => {}, {
        runner,
        platform: "linux",
        statFile: noStatFile,
        isFile: async () => true,
        realPath: async (candidate) => candidate,
        hashFile: stableHashFile,
        authorizeExecutable: async () => true,
        forceKillAfterMs: 20,
      });

      const capture = manager.handlers.test_cli_connection({
        binaryPath: "/usr/local/bin/claude",
      });
      await expect(capture).rejects.toThrow(rejectionMessage);

      let quiesced = false;
      const quiesce = manager.quiesceForProfileEgress().then(() => {
        quiesced = true;
      });
      await Promise.resolve();
      expect(quiesced).toBe(false);
      expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();

      resolveChildClose();
      await quiesce;
      expect(quiesced).toBe(true);
    },
  );

  it("fails profile egress closed when a captured child close is unconfirmed", async () => {
    const runner: CliProcessRunner = {
      run: vi.fn(async () => {
        throw new Error("CLI command output exceeds limit");
      }),
      start: () => {
        throw new Error("unexpected stream child");
      },
      disposeAll: vi.fn(),
      quiesceForProfileEgress: vi.fn(async () => {
        throw new Error("child close was not observed");
      }),
    };
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
    });
    const capture = manager.handlers.test_cli_connection({
      binaryPath: "/usr/local/bin/claude",
    });
    await expect(capture).rejects.toThrow("CLI command output exceeds limit");

    await expect(manager.quiesceForProfileEgress()).rejects.toThrow(
      "CLI egress transport did not quiesce",
    );
  });

  it("times out profile egress when a captured child never reports close", async () => {
    const childNeverCloses = new Promise<void>(() => {});
    const runner: CliProcessRunner = {
      run: vi.fn(async () => {
        throw new Error("CLI command timed out after 10000ms");
      }),
      start: () => {
        throw new Error("unexpected stream child");
      },
      disposeAll: vi.fn(),
      quiesceForProfileEgress: vi.fn(() => childNeverCloses),
    };
    const manager = createCliAiManager(() => {}, {
      runner,
      platform: "linux",
      statFile: noStatFile,
      isFile: async () => true,
      realPath: async (candidate) => candidate,
      hashFile: stableHashFile,
      authorizeExecutable: async () => true,
      forceKillAfterMs: 20,
    });
    const capture = manager.handlers.test_cli_connection({
      binaryPath: "/usr/local/bin/claude",
    });
    await expect(capture).rejects.toThrow(
      "CLI command timed out after 10000ms",
    );

    await expect(manager.quiesceForProfileEgress()).rejects.toThrow(
      "CLI egress transport did not quiesce",
    );
  });
});

describe("createNodeCliProcessRunner", () => {
  it("Codex の run と start で home を指定する", async () => {
    const runner = createNodeCliProcessRunner();
    const cwd = process.cwd();
    const codexHome = path.join(cwd, "codex-app-server");
    vi.stubEnv("CODEX_HOME", path.join(cwd, "source"));
    try {
      const spec: CliCommandSpec = {
        kind: "codex",
        executable: process.execPath,
        args: [
          "-e",
          "if (process.env.CODEX_HOME !== process.argv[1]) process.exitCode = 1",
          codexHome,
        ],
        codexHome,
        cwd,
      };
      const result = await runner.run(spec, {
        timeoutMs: 2_000,
        maxOutputBytes: 1024,
      });
      expect(result.exitCode).toBe(0);
      expect((await runner.start(spec).completion).exitCode).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      runner.disposeAll?.();
    }
  });

  it("中止を受けると、照会の子を止めて終了を待ってから返す", async () => {
    const runner = createNodeCliProcessRunner();
    const controller = new AbortController();
    const running = runner.run(
      {
        kind: "codex",
        executable: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: process.cwd(),
      },
      {
        timeoutMs: 10_000,
        maxOutputBytes: 1024,
        signal: controller.signal,
        // 締切は forceKillAfterMs × 2 + 250。Windows は製品の既定（2,000 → 締切 4,250 ms）に合わせる。
        forceKillAfterMs: process.platform === "win32" ? 2_000 : 500,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    const result = await running;
    if (process.platform === "win32") {
      // Windows は taskkill /F で木ごと強制終了するため、signal は立たず、終了コードは 0 以外になる。
      // 子の script は自分では終わらないので、0 で終わったなら止まっていないことになる。
      expect(result.exitCode !== 0 || result.signal !== null).toBe(true);
    } else {
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBe("SIGTERM");
    }
    runner.disposeAll?.();
  }, 10_000);

  it("事前に中止されていた指定は、子を起動せずに中止として返す", async () => {
    const runner = createNodeCliProcessRunner();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runner.run(
        {
          kind: "codex",
          executable: process.execPath,
          args: ["-e", "process.exitCode = 0"],
          cwd: process.cwd(),
        },
        {
          timeoutMs: 2_000,
          maxOutputBytes: 1024,
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow("CLI command was stopped");
    runner.disposeAll?.();
  });

  it.skipIf(process.platform === "win32")(
    "中止の後、終了が来なければ上限の時間で断る",
    async () => {
      const pidFile = path.join(chatBase(), "grandchild.pid");
      // 孫は別の process group にいて、中止が届かない。stdio を握るので、子の close は来ない。
      const script = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" });',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const runner = createNodeCliProcessRunner();
      const controller = new AbortController();
      const settled = runner
        .run(
          {
            kind: "codex",
            executable: process.execPath,
            args: ["-e", script],
            cwd: process.cwd(),
          },
          {
            timeoutMs: 10_000,
            maxOutputBytes: 1024,
            signal: controller.signal,
            forceKillAfterMs: 20,
          },
        )
        .catch((cause: unknown) => cause);
      let grandchild = 0;
      try {
        await vi.waitFor(
          () => {
            const text = readFileSync(pidFile, "utf8");
            expect(text).toMatch(/^\d+$/u);
            grandchild = Number(text);
          },
          { timeout: 5_000 },
        );
        controller.abort();
        await expect(settled).resolves.toEqual(
          new Error("CLI command termination was not confirmed"),
        );
      } finally {
        if (grandchild) {
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {
            // 既に終わっていれば、片付けは済んでいる。
          }
        }
        runner.disposeAll?.();
      }
    },
    10_000,
  );

  it("spec.env の CODEX_HOME は子の環境に渡さない", async () => {
    const runner = createNodeCliProcessRunner();
    const cwd = process.cwd();
    const result = await runner.run(
      {
        kind: "codex",
        executable: process.execPath,
        args: [
          "-e",
          "if (process.env.CODEX_HOME === process.cwd()) process.exitCode = 1",
        ],
        cwd,
        env: { CODEX_HOME: cwd },
      },
      { timeoutMs: 2_000, maxOutputBytes: 1024 },
    );
    expect(result.exitCode).toBe(0);
  });

  it("passes prompt input through stdin instead of argv", async () => {
    const runner = createNodeCliProcessRunner(process.platform);
    const result = await runner.run(
      {
        executable: process.execPath,
        kind: "claude",
        args: [
          "-e",
          "let s=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => s += c); process.stdin.on('end', () => process.stdout.write(s));",
        ],
        input: 'secret prompt "not in argv"',
      },
      { timeoutMs: 5_000, maxOutputBytes: 1024 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('secret prompt "not in argv"');
    runner.disposeAll?.();
  });

  it("does not inherit unrelated environment secrets", async () => {
    vi.stubEnv("GRIMODEX_UNRELATED_SECRET", "must-not-leak");
    try {
      const runner = createNodeCliProcessRunner(process.platform);
      const result = await runner.run(
        {
          executable: process.execPath,
          kind: "claude",
          args: [
            "-e",
            "process.stdout.write(process.env.GRIMODEX_UNRELATED_SECRET || 'absent')",
          ],
        },
        { timeoutMs: 5_000, maxOutputBytes: 1024 },
      );
      expect(result.stdout).toBe("absent");
      runner.disposeAll?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes only environment keys referenced by OpenCode config", async () => {
    vi.stubEnv(
      "OPENCODE_CONFIG_CONTENT",
      JSON.stringify({
        provider: {
          custom: {
            options: { apiKey: "{env:CUSTOM_LLM_TOKEN}" },
          },
        },
      }),
    );
    vi.stubEnv("CUSTOM_LLM_TOKEN", "allowed-token");
    vi.stubEnv("UNRELATED_PAYMENT_TOKEN", "must-not-leak");
    try {
      const runner = createNodeCliProcessRunner(process.platform);
      const result = await runner.run(
        {
          executable: process.execPath,
          kind: "opencode",
          args: [
            "-e",
            "process.stdout.write(JSON.stringify({ allowed: process.env.CUSTOM_LLM_TOKEN, unrelated: process.env.UNRELATED_PAYMENT_TOKEN }))",
          ],
        },
        { timeoutMs: 5_000, maxOutputBytes: 1024 },
      );
      expect(JSON.parse(result.stdout)).toEqual({ allowed: "allowed-token" });
      runner.disposeAll?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform === "win32")("claude.cmd の引数の列", async () => {
    const dir = chatBase();
    const shim = path.join(dir, "claude.cmd");
    writeFileSync(
      shim,
      `@"${process.execPath}" -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" -- %*\r\n`,
    );
    const spec = buildCliInvocation("claude", shim, {
      prompt: "hello",
      model: "sonnet",
    });
    const runner = createNodeCliProcessRunner();
    const result = await runner.run(
      { ...spec, cwd: dir },
      { timeoutMs: 5_000, maxOutputBytes: 1024 },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(spec.args);
  });

  it("Claudeの起動指定の環境変数は子processへ渡る", async () => {
    for (const key of Object.keys(claudeEnv)) vi.stubEnv(key, "0");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-a");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test-b");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const runner = createNodeCliProcessRunner(process.platform);
    const spec = buildCliInvocation("claude", process.execPath, {
      model: null,
      prompt: "hello",
    });
    const result = await runner.run(
      {
        ...spec,
        args: [
          "-e",
          "process.stdout.write(JSON.stringify(process.argv.slice(1).map(key => process.env[key])))",
          ...Object.keys(claudeEnv),
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
        ],
        input: undefined,
      },
      { timeoutMs: 5_000, maxOutputBytes: 1024 },
    );
    expect(JSON.parse(result.stdout)).toEqual([
      "1",
      "1",
      "1",
      "1",
      "test-a",
      "test-b",
    ]);
    runner.disposeAll?.();
  });

  it("passes environment keys referenced by an OpenCode config file", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "grimodex-opencode-env-"));
    const configPath = path.join(dir, "opencode.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        provider: {
          custom: {
            options: { apiKey: "{env:FILE_LLM_TOKEN}" },
          },
        },
      }),
    );
    vi.stubEnv("OPENCODE_CONFIG", configPath);
    vi.stubEnv("FILE_LLM_TOKEN", "file-token");
    try {
      const runner = createNodeCliProcessRunner(process.platform);
      const result = await runner.run(
        {
          executable: process.execPath,
          kind: "opencode",
          args: [
            "-e",
            "process.stdout.write(process.env.FILE_LLM_TOKEN || 'absent')",
          ],
        },
        { timeoutMs: 5_000, maxOutputBytes: 1024 },
      );
      expect(result.stdout).toBe("file-token");
      runner.disposeAll?.();
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spec.cwdをshellを介さずchildの作業ディレクトリへ渡す", async () => {
    const runner = createNodeCliProcessRunner(process.platform);
    const cwd = process.cwd();
    const result = await runner.run(
      {
        executable: process.execPath,
        args: ["-e", "process.stdout.write(process.cwd())"],
        cwd,
      },
      { timeoutMs: 5_000, maxOutputBytes: 1024 },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(cwd);
    runner.disposeAll?.();
  });

  it("disposeAllは実childを即時回収する", async () => {
    const runner = createNodeCliProcessRunner(process.platform);
    const running = runner.start({
      executable: process.execPath,
      args: [
        "-e",
        "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)",
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    if (!runner.disposeAll) {
      running.terminate("SIGKILL");
      await running.completion;
      throw new Error("CliProcessRunner.disposeAll is missing");
    }
    runner.disposeAll();
    const result = await running.completion;
    expect(result.exitCode !== 0 || result.signal !== null).toBe(true);
  }, 10_000);

  it("profile egress quiescence waits for an actual child close", async () => {
    const runner = createNodeCliProcessRunner(process.platform);
    const running = runner.start({
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 250)"],
    });
    await running.started;

    let quiesced = false;
    const quiesce = runner.quiesceForProfileEgress?.().then(() => {
      quiesced = true;
    });
    expect(quiesce).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(quiesced).toBe(false);

    await running.completion;
    await quiesce;
    expect(quiesced).toBe(true);
    runner.disposeAll?.();
  }, 10_000);

  it("disposeAll後のrun/startは新しいchildを起動しない", async () => {
    const runner = createNodeCliProcessRunner(process.platform);
    const spec: CliCommandSpec = {
      executable: process.execPath,
      args: ["-e", ""],
    };
    runner.disposeAll?.();

    let started: RunningCliProcess | null = null;
    let startError: unknown;
    try {
      started = runner.start(spec);
    } catch (cause) {
      startError = cause;
    }
    if (started) await started.completion;
    expect(startError).toEqual(
      expect.objectContaining({ message: "CLI process runner is disposed" }),
    );
    await expect(
      runner.run(spec, { timeoutMs: 1_000, maxOutputBytes: 1024 }),
    ).rejects.toThrow("CLI process runner is disposed");
  });
});

describe("detectCliBinaryMain", () => {
  it("固定Cli名だけをshell argvへ渡し、実在する検出pathだけ返す", async () => {
    const runner = new FakeRunner();
    runner.runResult.stdout = "/custom/bin/claude\n";
    await expect(
      detectCliBinaryMain("claude", {
        runner,
        platform: "linux",
        env: { HOME: "/home/test", PATH: "" },
        homeDir: "/home/test",
        isFile: async (candidate) => candidate === "/custom/bin/claude",
      }),
    ).resolves.toBe("/custom/bin/claude");
    expect(runner.runCalls[0]?.spec.args.at(-1)).toBe("command -v claude");
  });
});
