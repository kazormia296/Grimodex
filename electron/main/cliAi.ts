/**
 * CLI AI (Claude Code / Codex / OpenCode) の Electron main 実装。
 *
 * renderer からは既存 Tauri command 互換の5コマンドだけを受け、実行ファイル・argv・
 * process tree・NDJSON を main が管理する。prompt や model を shell 文字列へ連結しない。
 */
import { createReadStream, readFileSync, statSync, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import crossSpawn from "cross-spawn";

import { classifyStreamEnd } from "../shared/chatStreamEnd.js";
import type {
  CommandArgs,
  ShellCommandHandlers,
} from "../shared/ipcContract.js";
import { prepareChatLaunchDirectory } from "./chatLaunchDirectory.js";
import {
  createClaudeManagedMcpLineScanner,
  createCliLineAdapter,
  hasClaudeManagedMcpLine,
  type ClaudeManagedMcpLineScanner,
  type CliKind,
} from "./cliAdapters.js";
import { resolveUserCodexHome } from "./codexAppServer/isolatedHome.js";
import {
  prepareCodexChatLocation,
  readCodexChatSettings,
} from "./codexChatLaunch.js";
import {
  CODEX_FEATURES_UNVERIFIED,
  codexFeatureFlags,
} from "./codexFeatureFlags.js";
import { mastraOriginalEnv, mastraOriginalEnvValue } from "./mastraEnv.js";

export const MAX_CLI_LINE_BYTES = 1024 * 1024;
export const MAX_CLI_STREAM_BYTES = 64 * 1024 * 1024;
export const MAX_CLI_STREAM_LINES = 10_000;
export const MAX_CLI_EMITTED_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 64 * 1024;
const COMMAND_TIMEOUT_MS = 10_000;
const DETECT_PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_FORCE_KILL_AFTER_MS = 2_000;
const DEFAULT_STREAM_TIMEOUT_MS = 290_000;
const MAX_CLI_STREAM_TOMBSTONES = 256;

const CLI_KINDS = new Set<CliKind>(["claude", "codex", "opencode"]);

const OPENCODE_PERMISSION = JSON.stringify({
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

// Claude CLI は alias（opus／sonnet／haiku）を最新へ解決するので、日付なしの全 ID は並べず、
// 各 family の最新と、保存済みの設定との互換で残す ID だけを持つ。
const CLAUDE_MODELS = [
  { id: "opus", name: "Opus (latest alias)" },
  { id: "sonnet", name: "Sonnet (latest alias)" },
  { id: "haiku", name: "Haiku (latest alias)" },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { id: "claude-sonnet-4-5-20250929", name: "Claude Sonnet 4.5" },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" },
] as const;

export interface CliCommandSpec {
  executable: string;
  args: string[];
  /** CLI種別ごとの環境変数allowlistを選ぶための内部識別子。 */
  kind?: CliKind;
  codexHome?: string;
  /** allowlistへ追加する内部環境変数。任意のrenderer値は受け付けない。 */
  env?: NodeJS.ProcessEnv;
  /** 選択したproviderが必要とする追加の環境変数名。 */
  envKeys?: readonly string[];
  /** argvへ載せずstdinへ渡す機密入力。 */
  input?: string;
  /** shellを介さずchildへ渡す作業ディレクトリ。Vivliostyle入力をtempへ閉じる。 */
  cwd?: string;
}

export interface CliProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunningCliProcess {
  pid: number | null;
  stdout: Readable;
  stderr: Readable;
  /** OS が child の spawn 成功を通知した時点。旧 fake runner は省略可。 */
  started?: Promise<void>;
  completion: Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }>;
  terminate(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface CliProcessRunner {
  run(
    spec: CliCommandSpec,
    options: {
      timeoutMs: number;
      maxOutputBytes: number;
      /** 中止されると、子を止めて終了を待ってから返す。 */
      signal?: AbortSignal;
      /** 中止の後、SIGTERM から SIGKILL までの待ち（ミリ秒）。 */
      forceKillAfterMs?: number;
    },
  ): Promise<CliProcessResult>;
  start(spec: CliCommandSpec): RunningCliProcess;
  /** Electron終了時に、このrunnerが起動した全childを同期的に停止する。 */
  disposeAll?(): void;
  /** Main-only D2a barrier: await close for every spawned child. */
  quiesceForProfileEgress?(): Promise<void>;
}

export interface CliExecutableIdentity {
  sha256: string;
}

/**
 * 承認時に控える実行ファイルの stat。起動直前に完全一致するなら全文 SHA-256 を省く。
 * ctime は同じ権限の utimes でも戻せないので必ず含める（DR-M1-5）。
 */
export interface CliFileStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

/**
 * ctime が現在からこの範囲内（未来を含む）の stat は承認時に記録しない（racy-git 型の緩和。
 * DR-M1-6）。timestamp の粒度が粗いファイルシステム（FAT の 2 s など）を覆う長さ。
 */
const RACY_STAT_WINDOW_NS = 2_000_000_000n;

/** ユーザーが実行確認ダイアログを拒否した。detect_cli_binary だけが null（未検出）にする。 */
export class CliExecutableNotAuthorizedError extends Error {
  constructor(executable: string) {
    super(`CLI executable was not authorized: ${executable}`);
    this.name = "CliExecutableNotAuthorizedError";
  }
}

export interface CliDetectDependencies {
  runner: CliProcessRunner;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  isFile(candidate: string): Promise<boolean>;
  readDir?(candidate: string): Promise<Dirent[]>;
}

interface CliAiDependencies {
  runner?: CliProcessRunner;
  chatLaunchBaseDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isFile?: (candidate: string) => Promise<boolean>;
  realPath?: (candidate: string) => Promise<string>;
  readDir?: (candidate: string) => Promise<Dirent[]>;
  hashFile?: (candidate: string) => Promise<string | null>;
  /** 取得できない（null）ときは毎回全文 hash に落とす。 */
  statFile?: (candidate: string) => Promise<CliFileStat | null>;
  /** 現在時刻（ms）。承認直後の書換え（racy）を避ける判定にだけ使う。 */
  nowMs?: () => number;
  detectBinary?: (kind: CliKind) => Promise<string | null>;
  authorizeExecutable?: (
    kind: CliKind,
    executable: string,
    identity: CliExecutableIdentity,
  ) => Promise<boolean>;
  forceKillAfterMs?: number;
  streamTimeoutMs?: number;
  maxStreamBytes?: number;
  maxStreamLines?: number;
  maxEmittedBytes?: number;
}

interface ActiveRun {
  streamId: string;
  process: RunningCliProcess;
  aborted: boolean;
  timedOut: boolean;
  providerTerminalObserved: boolean;
  completed: boolean;
  forceKillTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
}

interface StreamLifecycle {
  abortRequested: boolean;
  /** 照会の子を止めるための受け口。中止と破棄の時に abort する。 */
  readonly abort: AbortController;
  readonly settled: Promise<boolean>;
  readonly resolveSettled: (transportTerminationObserved: boolean) => void;
}

export interface CliAiManager {
  handlers: ShellCommandHandlers;
  disposeAll(): void;
  /** Main-only D2a barrier: stop and await every admitted CLI stream. */
  quiesceForProfileEgress(): Promise<void>;
}

type Broadcast = (channel: string, payload: unknown) => void;

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`invalid args \`${name}\`: expected an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(
  value: unknown,
  name: string,
  allowEmpty = true,
): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new Error(`invalid args \`${name}\`: expected a string`);
  }
  return value;
}

function requireTrimmedNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value !== value.trim()) {
    throw new Error(
      `invalid args \`${name}\`: expected a trimmed non-empty string`,
    );
  }
  return value;
}

function optionalString(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return requireString(value, name);
}

function parseCliKind(value: unknown): CliKind {
  if (typeof value !== "string" || !CLI_KINDS.has(value as CliKind)) {
    throw new Error(`invalid CLI kind: ${String(value)}`);
  }
  return value as CliKind;
}

const BASE_CLI_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "SHELL",
  "ComSpec",
  "SystemRoot",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "COLORTERM",
  "CODEX_HOME",
] as const;

const CLI_ENV_KEYS: Record<CliKind, readonly string[]> = {
  // Credential stores are preferred; these are the only direct API keys that
  // each CLI is allowed to receive when the user explicitly configured one.
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
  opencode: [
    "OPENCODE_API_KEY",
    "OPENCODE_GO_API_KEY",
    "OPENCODE_ZEN_API_KEY",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_CONTENT",
  ],
};

const CLAUDE_CHAT_ENV = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
};

const SAFE_EXTRA_ENV_KEYS = new Set([
  ...Object.keys(CLAUDE_CHAT_ENV),
  "OPENCODE_PERMISSION",
]);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MAX_OPENCODE_CONFIG_BYTES = 1024 * 1024;

const OPENCODE_PROVIDER_ENV_KEYS: Record<string, readonly string[]> = {
  "amazon-bedrock": [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
  ],
  azure: [
    "AZURE_API_KEY",
    "AZURE_RESOURCE_NAME",
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_ENDPOINT",
    "AZURE_OPENAI_API_VERSION",
  ],
  "google-vertex": [
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_VERTEX_PROJECT",
    "GOOGLE_VERTEX_LOCATION",
  ],
  github: ["GITHUB_TOKEN", "GH_TOKEN"],
  cloudflare: [
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_API_KEY",
  ],
};

function extractEnvReferences(content: string): string[] {
  const keys = new Set<string>();
  for (const match of content.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
    keys.add(match[1]);
  }
  return [...keys];
}

function readOpenCodeConfig(candidate: string): string | null {
  try {
    const metadata = statSync(candidate);
    if (!metadata.isFile() || metadata.size > MAX_OPENCODE_CONFIG_BYTES) {
      return null;
    }
    return readFileSync(candidate, "utf8");
  } catch {
    return null;
  }
}

function openCodeReferencedEnvKeys(cwd?: string): string[] {
  const keys = new Set<string>();
  const inlineConfig = mastraOriginalEnvValue("OPENCODE_CONFIG_CONTENT");
  if (inlineConfig) {
    for (const key of extractEnvReferences(inlineConfig)) keys.add(key);
  }

  const workingDirectory = cwd ?? process.cwd();
  const homeDirectory =
    mastraOriginalEnvValue("HOME") ?? mastraOriginalEnvValue("USERPROFILE");
  const xdgConfigDirectory =
    mastraOriginalEnvValue("XDG_CONFIG_HOME") ??
    (homeDirectory ? path.join(homeDirectory, ".config") : undefined);
  const explicitConfig = mastraOriginalEnvValue("OPENCODE_CONFIG");
  const configCandidates = [
    explicitConfig ? path.resolve(workingDirectory, explicitConfig) : undefined,
    xdgConfigDirectory
      ? path.join(xdgConfigDirectory, "opencode", "opencode.json")
      : undefined,
    xdgConfigDirectory
      ? path.join(xdgConfigDirectory, "opencode", "opencode.jsonc")
      : undefined,
    path.join(workingDirectory, "opencode.json"),
    path.join(workingDirectory, "opencode.jsonc"),
    path.join(workingDirectory, ".opencode", "opencode.json"),
    path.join(workingDirectory, ".opencode", "opencode.jsonc"),
  ];
  for (const candidate of configCandidates) {
    if (!candidate) continue;
    const content = readOpenCodeConfig(candidate);
    if (!content) continue;
    for (const key of extractEnvReferences(content)) keys.add(key);
  }
  return [...keys];
}

function openCodeProviderEnvKeys(model: string | null | undefined): string[] {
  if (!model) return [];
  const provider = model.split("/", 1)[0]?.trim().toLowerCase();
  if (!provider) return [];
  const prefix = provider.replace(/[^a-z0-9]+/gu, "_").toUpperCase();
  return [
    `${prefix}_API_KEY`,
    `${prefix}_TOKEN`,
    `${prefix}_BASE_URL`,
    `${prefix}_ENDPOINT`,
    `${prefix}_ACCOUNT_ID`,
    `${prefix}_PROJECT`,
    `${prefix}_REGION`,
    ...(OPENCODE_PROVIDER_ENV_KEYS[provider] ?? []),
  ];
}

function mergedEnv(
  kind: CliKind | undefined,
  extra: NodeJS.ProcessEnv | undefined,
  envKeys: readonly string[] | undefined,
  cwd: string | undefined,
): NodeJS.ProcessEnv {
  const keys = new Set<string>(BASE_CLI_ENV_KEYS);
  if (kind) {
    for (const key of CLI_ENV_KEYS[kind]) keys.add(key);
  }
  if (kind === "opencode") {
    for (const key of envKeys ?? []) {
      if (ENV_KEY_PATTERN.test(key)) keys.add(key);
    }
    for (const key of openCodeReferencedEnvKeys(cwd)) keys.add(key);
  }
  const environment: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = mastraOriginalEnvValue(key);
    if (value !== undefined) environment[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (SAFE_EXTRA_ENV_KEYS.has(key) && value !== undefined) {
        environment[key] = value;
      }
    }
  }
  return environment;
}

/**
 * App Serverを含むCLI系main managerが共有する環境allowlist。
 * rendererから任意の環境変数を受け取らず、既存CLI経路と同じ固定allowlistを使う。
 */
export function buildCliEnvironment(
  kind: CliKind,
  cwd?: string,
): NodeJS.ProcessEnv {
  return mergedEnv(kind, undefined, undefined, cwd);
}

function terminateChildTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  signal: "SIGTERM" | "SIGKILL",
): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill(signal);
    return;
  }

  if (platform === "win32") {
    // Windows には process group signal が無いため、固定 executable + argv で
    // 子孫を含めて終了する。shell は使わない。
    const killer = crossSpawn(
      "taskkill.exe",
      ["/PID", String(pid), "/T", "/F"],
      {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      },
    );
    killer.on("error", () => {
      child.kill("SIGKILL");
    });
    return;
  }

  try {
    // stream child は detached=true なので pgid == pid。
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

/**
 * app終了時用。detached childを残さないため、Unixはgroupへ同期的にKILLを送り、
 * Windowsはtaskkillの完了を待つ。通常abortの猶予付きTERMとは分ける。
 */
function forceTerminateChildTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill("SIGKILL");
    return;
  }

  if (platform === "win32") {
    const result = crossSpawn.sync(
      "taskkill.exe",
      ["/PID", String(pid), "/T", "/F"],
      {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0) {
      child.kill("SIGKILL");
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function commandEnv(spec: CliCommandSpec): NodeJS.ProcessEnv {
  const env = mergedEnv(spec.kind, spec.env, spec.envKeys, spec.cwd);
  if (spec.kind === "codex" && spec.codexHome) env.CODEX_HOME = spec.codexHome;
  return env;
}

export function createNodeCliProcessRunner(
  platform: NodeJS.Platform = process.platform,
): CliProcessRunner {
  const children = new Set<ChildProcess>();
  const childLifetimes = new Set<Promise<void>>();
  let quiescenceFlight: Promise<void> | null = null;
  let disposed = false;
  const track = (child: ChildProcess): void => {
    children.add(child);
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    childLifetimes.add(closed);
    child.once("close", () => {
      children.delete(child);
      resolveClosed();
      childLifetimes.delete(closed);
    });
  };

  return {
    run(spec, options) {
      if (disposed) {
        return Promise.reject(new Error("CLI process runner is disposed"));
      }
      return new Promise<CliProcessResult>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error("CLI command was stopped"));
          return;
        }
        let child: ChildProcess;
        try {
          const env = commandEnv(spec);
          child = crossSpawn(spec.executable, spec.args, {
            stdio: [
              spec.input === undefined ? "ignore" : "pipe",
              "pipe",
              "pipe",
            ],
            shell: false,
            windowsHide: true,
            detached: platform !== "win32",
            env,
            cwd: spec.cwd,
          });
        } catch (cause) {
          reject(toError(cause));
          return;
        }
        track(child);

        let settled = false;
        let totalBytes = 0;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];

        const stopTimers: ReturnType<typeof setTimeout>[] = [];
        const clearStop = (): void => {
          options.signal?.removeEventListener("abort", onAbort);
          for (const stopTimer of stopTimers) clearTimeout(stopTimer);
        };
        const onAbort = (): void => {
          // 中止: 子の木を SIGTERM で止め、終わらなければ forceKillAfterMs の後に SIGKILL にする。
          const forceAfterMs = options.forceKillAfterMs ?? 0;
          terminateChildTree(child, platform, "SIGTERM");
          stopTimers.push(
            setTimeout(() => {
              terminateChildTree(child, platform, "SIGKILL");
            }, forceAfterMs).unref(),
            setTimeout(
              () => {
                finishReject(
                  new Error("CLI command termination was not confirmed"),
                );
              },
              forceAfterMs * 2 + 250,
            ).unref(),
          );
        };
        const finishReject = (cause: unknown): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          clearStop();
          terminateChildTree(child, platform, "SIGKILL");
          reject(toError(cause));
        };
        const append = (target: Buffer[], chunk: Buffer | string): void => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buffer.length;
          if (totalBytes > options.maxOutputBytes) {
            finishReject(new Error("CLI command output exceeds limit"));
            return;
          }
          target.push(buffer);
        };

        child.stdout?.on("data", (chunk: Buffer | string) => {
          append(stdout, chunk);
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          append(stderr, chunk);
        });
        child.once("error", finishReject);
        child.once("close", (exitCode, signal) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          clearStop();
          resolve({
            exitCode,
            signal,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          });
        });

        if (spec.input !== undefined) {
          if (!child.stdin) {
            finishReject(new Error("CLI stdin is unavailable"));
          } else {
            child.stdin.once("error", finishReject);
            child.stdin.end(spec.input);
          }
        }

        timer = setTimeout(() => {
          finishReject(
            new Error(`CLI command timed out after ${options.timeoutMs}ms`),
          );
        }, options.timeoutMs);
        timer.unref();
        if (!settled) {
          options.signal?.addEventListener("abort", onAbort, { once: true });
          if (options.signal?.aborted) onAbort();
        }
      });
    },

    start(spec) {
      if (disposed) throw new Error("CLI process runner is disposed");
      const child = crossSpawn(spec.executable, spec.args, {
        stdio: [spec.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        detached: platform !== "win32",
        env: commandEnv(spec),
        cwd: spec.cwd,
      });
      track(child);
      if (!child.stdout || !child.stderr) {
        child.kill("SIGKILL");
        throw new Error("CLI child stdio missing");
      }
      if (spec.input !== undefined) {
        if (!child.stdin) {
          child.kill("SIGKILL");
          throw new Error("CLI stdin is unavailable");
        }
        child.stdin.once("error", () => {});
        child.stdin.end(spec.input);
      }

      const completion = new Promise<{
        exitCode: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        let settled = false;
        child.once("error", (cause) => {
          if (settled) return;
          settled = true;
          reject(cause);
        });
        child.once("close", (exitCode, signal) => {
          if (settled) return;
          settled = true;
          resolve({ exitCode, signal });
        });
      });
      const started = new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      // CLI stream は completion で spawn error を回収する一方、Vivliostyle
      // preview は started を await する。未参照側でも unhandled にしない。
      void started.catch(() => {});

      return {
        pid: child.pid ?? null,
        stdout: child.stdout,
        stderr: child.stderr,
        started,
        completion,
        terminate: (signal) => terminateChildTree(child, platform, signal),
      };
    },

    disposeAll() {
      if (disposed) return;
      disposed = true;
      for (const child of [...children]) {
        forceTerminateChildTree(child, platform);
      }
      children.clear();
    },

    quiesceForProfileEgress() {
      if (quiescenceFlight) return quiescenceFlight;
      // The manager closes admission before calling this method. Keep the
      // runner-side lifetime independent from capture Promise settlement:
      // output overflow/timeout may reject while the OS child is still alive.
      quiescenceFlight = Promise.allSettled([...childLifetimes])
        .then((results) => {
          const failure = results.find(
            (result) => result.status === "rejected",
          );
          if (failure) throw failure.reason;
        })
        .finally(() => {
          quiescenceFlight = null;
        });
      return quiescenceFlight;
    },
  };
}

function pathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function isAbsoluteForPlatform(
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  return pathApi(platform).isAbsolute(candidate);
}

function allowedLeafNames(kind: CliKind, platform: NodeJS.Platform): string[] {
  return platform === "win32"
    ? [kind, `${kind}.exe`, `${kind}.cmd`, `${kind}.bat`]
    : [kind];
}

function cliKindFromExecutable(
  raw: unknown,
  platform: NodeJS.Platform,
): CliKind {
  const executable = requireString(raw, "binaryPath", false).trim();
  const leaf = pathApi(platform).basename(executable).toLowerCase();
  for (const kind of CLI_KINDS) {
    if (allowedLeafNames(kind, platform).includes(leaf)) return kind;
  }
  throw new Error(
    "CLI executable must be claude, codex, or opencode (including native Windows shims)",
  );
}

function isWindowsNetworkPath(candidate: string): boolean {
  return candidate.replaceAll("/", "\\").startsWith("\\\\");
}

interface ValidatedCliExecutable {
  /** rendererへ返す／ユーザー設定に保存する、CLI名を保ったpath。 */
  requestedPath: string;
  /** symlinkを解決した、実際にspawn・authorizationするpath。 */
  executable: string;
}

interface AuthorizedCliExecutable extends ValidatedCliExecutable {
  /** SHA-256 approved by the user for this exact canonical executable. */
  sha256: string;
  /**
   * 承認時（hash の前後で一致したとき）の stat。null なら起動のたびに全文 hash する。
   * 同じ SHA-256 のまま stat だけ変わったときは、その場で取り直す。
   */
  stat: CliFileStat | null;
}

async function validateCliExecutable(
  raw: unknown,
  kind: CliKind | null,
  platform: NodeJS.Platform,
  isFile: (candidate: string) => Promise<boolean>,
  resolveRealPath: (candidate: string) => Promise<string>,
): Promise<ValidatedCliExecutable> {
  const executable = requireString(raw, "binaryPath", false).trim();
  if (executable.includes("\0")) {
    throw new Error("CLI executable contains a NUL byte");
  }

  const api = pathApi(platform);
  const leaf = api.basename(executable).toLowerCase();
  const allowed = kind
    ? allowedLeafNames(kind, platform)
    : (["claude", "codex", "opencode"] as CliKind[]).flatMap((item) =>
        allowedLeafNames(item, platform),
      );
  if (!allowed.includes(leaf)) {
    if (kind) {
      throw new Error(
        `CLI executable \`${leaf}\` does not match CLI kind \`${kind}\``,
      );
    }
    throw new Error(
      "CLI executable must be claude, codex, or opencode (including native Windows shims)",
    );
  }

  const containsSeparator =
    executable.includes("/") || executable.includes("\\");
  if (!containsSeparator) {
    return { requestedPath: executable, executable };
  }
  if (!isAbsoluteForPlatform(executable, platform)) {
    throw new Error("CLI executable path must be absolute");
  }
  if (platform === "win32" && isWindowsNetworkPath(executable)) {
    throw new Error("CLI executable cannot be loaded from a network path");
  }
  let canonical: string;
  try {
    canonical = await resolveRealPath(executable);
  } catch (cause) {
    throw new Error(`Failed to resolve CLI executable: ${executable}`, {
      cause,
    });
  }
  if (platform === "win32" && isWindowsNetworkPath(canonical)) {
    throw new Error("CLI executable cannot resolve to a network path");
  }
  if (!(await isFile(canonical))) {
    throw new Error(`CLI executable is not a regular file: ${canonical}`);
  }
  return { requestedPath: executable, executable: canonical };
}

export function buildCliInvocation(
  kind: CliKind,
  executable: string,
  options: { model?: string | null; prompt: string; codexFlags?: string[] },
): CliCommandSpec {
  const model = options.model;
  switch (kind) {
    case "claude": {
      const args = [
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
        JSON.stringify({ disableAllHooks: true, outputStyle: "default" }),
      ];
      if (model) args.push("--model", model);
      return {
        executable,
        kind,
        args,
        input: options.prompt,
        env: { ...CLAUDE_CHAT_ENV },
      };
    }
    case "codex": {
      const args = ["exec", "--json", "--sandbox", "read-only"];
      args.push("--skip-git-repo-check", "--ephemeral");
      args.push("--disable", "shell_tool", "--disable", "unified_exec");
      args.push("-c", "web_search=disabled", "-c", "analytics.enabled=false");
      args.push(...(options.codexFlags ?? []));
      if (model) args.push("--model", model);
      args.push("-");
      return { executable, kind, args, input: options.prompt };
    }
    case "opencode": {
      const args = ["--print-logs", "run", "--format", "json"];
      if (model) args.push("--model", model);
      return {
        executable,
        kind,
        args,
        input: options.prompt,
        env: { OPENCODE_PERMISSION },
        envKeys: openCodeProviderEnvKeys(model),
      };
    }
    default:
      throw new Error(`invalid CLI kind: ${String(kind)}`);
  }
}

async function defaultIsFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function defaultRealPath(candidate: string): Promise<string> {
  return realpath(candidate);
}

async function defaultReadDir(candidate: string): Promise<Dirent[]> {
  try {
    return await readdir(candidate, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function defaultStatFile(candidate: string): Promise<CliFileStat | null> {
  try {
    const value = await stat(candidate, { bigint: true });
    if (!value.isFile()) return null;
    return {
      dev: value.dev,
      ino: value.ino,
      size: value.size,
      mtimeNs: value.mtimeNs,
      ctimeNs: value.ctimeNs,
    };
  } catch {
    return null;
  }
}

function sameFileStat(a: CliFileStat, b: CliFileStat): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export async function defaultHashFile(
  candidate: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(candidate);
    stream.on("data", (chunk: string | Buffer) => hash.update(chunk));
    stream.once("error", () => resolve(null));
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

function firstOutputLine(stdout: string): string | null {
  const first = stdout.split(/\r?\n/u)[0]?.trim();
  return first ? first.replace(/^"|"$/gu, "") : null;
}

async function captureFirstLineForDetect(
  deps: CliDetectDependencies,
  spec: CliCommandSpec,
): Promise<string | null> {
  try {
    const result = await deps.runner.run(spec, {
      timeoutMs: DETECT_PROBE_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
    });
    if (result.exitCode !== 0) return null;
    return firstOutputLine(result.stdout);
  } catch {
    // detection は fail-soft。次の候補へ進む。
  }
  return null;
}

async function captureForDetect(
  deps: CliDetectDependencies,
  spec: CliCommandSpec,
): Promise<string | null> {
  const candidate = await captureFirstLineForDetect(deps, spec);
  return candidate && (await deps.isFile(candidate)) ? candidate : null;
}

async function findInPath(
  name: string,
  deps: CliDetectDependencies,
): Promise<string | null> {
  const delimiter = deps.platform === "win32" ? ";" : ":";
  const extensions =
    deps.platform === "win32"
      ? (deps.env.PATHEXT ?? ".EXE;.CMD;.BAT")
          .split(";")
          .filter(Boolean)
          .map((ext) => ext.toLowerCase())
      : [""];
  const api = pathApi(deps.platform);
  for (const dir of (deps.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = api.join(dir, `${name}${extension}`);
      if (await deps.isFile(candidate)) return candidate;
    }
  }
  return null;
}

async function findFileBfs(
  root: string,
  leaves: readonly string[],
  maxDepth: number,
  deps: CliDetectDependencies,
): Promise<string | null> {
  const readDir = deps.readDir ?? defaultReadDir;
  const api = pathApi(deps.platform);
  const wanted = new Set(
    leaves.map((leaf) =>
      deps.platform === "win32" ? leaf.toLowerCase() : leaf,
    ),
  );
  const queue: Array<{ dir: string; depth: number }> = [
    { dir: root, depth: 0 },
  ];
  let visited = 0;
  while (queue.length > 0 && visited < 10_000) {
    const current = queue.shift();
    if (!current) break;
    visited += 1;
    for (const entry of await readDir(current.dir)) {
      const entryName =
        deps.platform === "win32" ? entry.name.toLowerCase() : entry.name;
      const full = api.join(current.dir, entry.name);
      if (entry.isFile() && wanted.has(entryName)) return full;
      if (entry.isDirectory() && current.depth < maxDepth) {
        queue.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }
  return null;
}

function unixKnownCandidates(kind: CliKind, home: string): string[] {
  return [
    path.posix.join(home, ".local", "bin", kind),
    path.posix.join(home, ".volta", "bin", kind),
    path.posix.join(home, ".local", "share", "pnpm", kind),
    path.posix.join(home, "Library", "pnpm", kind),
    path.posix.join(home, ".nix-profile", "bin", kind),
    path.posix.join(home, ".asdf", "shims", kind),
    path.posix.join(home, ".local", "share", "mise", "shims", kind),
    path.posix.join(home, ".local", "share", "flatpak", "exports", "bin", kind),
    path.posix.join("/snap/bin", kind),
    path.posix.join("/var/lib/flatpak/exports/bin", kind),
    path.posix.join("/opt/homebrew/bin", kind),
    path.posix.join("/usr/local/bin", kind),
    path.posix.join("/usr/bin", kind),
    path.posix.join("/bin", kind),
  ];
}

async function detectUnixBinary(
  kind: CliKind,
  deps: CliDetectDependencies,
): Promise<string | null> {
  const fixedLookup = `command -v ${kind}`;
  const probes: CliCommandSpec[] = [
    { executable: "bash", args: ["-lc", fixedLookup] },
    { executable: "bash", args: ["-ilc", fixedLookup] },
    {
      executable: "bash",
      args: [
        "-lc",
        [
          'export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
          '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" 2>/dev/null || true',
          'export PATH="$HOME/.local/share/fnm:$HOME/.volta/bin:$HOME/.local/share/pnpm:$PATH"',
          'command -v fnm >/dev/null 2>&1 && eval "$(fnm env --shell bash 2>/dev/null)" || true',
          '[ -f "$HOME/.asdf/asdf.sh" ] && . "$HOME/.asdf/asdf.sh" 2>/dev/null || true',
          fixedLookup,
        ].join("\n"),
      ],
    },
    {
      executable: "zsh",
      args: [
        "-ilc",
        `test -r "$HOME/.zprofile" && . "$HOME/.zprofile" 2>/dev/null || true\n${fixedLookup}`,
      ],
    },
  ];
  for (const probe of probes) {
    const found = await captureForDetect(deps, probe);
    if (found) return found;
  }

  const inPath = await findInPath(kind, deps);
  if (inPath) return inPath;
  for (const candidate of unixKnownCandidates(kind, deps.homeDir)) {
    if (await deps.isFile(candidate)) return candidate;
  }

  const versionRoots = [
    path.posix.join(deps.homeDir, ".nvm", "versions", "node"),
    path.posix.join(deps.homeDir, ".local", "share", "fnm", "node-versions"),
    path.posix.join(deps.homeDir, ".asdf", "installs", "nodejs"),
    path.posix.join(
      deps.homeDir,
      ".local",
      "share",
      "mise",
      "installs",
      "node",
    ),
  ];
  for (const root of versionRoots) {
    const found = await findFileBfs(root, [kind], 5, deps);
    if (found) return found;
  }

  if (deps.platform === "darwin") {
    const appNames: Record<CliKind, string[]> = {
      claude: ["Claude", "Claude Code"],
      codex: ["Codex", "OpenAI Codex"],
      opencode: ["OpenCode", "opencode"],
    };
    for (const appsRoot of [
      "/Applications",
      path.posix.join(deps.homeDir, "Applications"),
    ]) {
      for (const appName of appNames[kind]) {
        const candidate = path.posix.join(
          appsRoot,
          `${appName}.app`,
          "Contents",
          "MacOS",
          kind,
        );
        if (await deps.isFile(candidate)) return candidate;
      }
    }
    const vendors: Record<CliKind, string[]> = {
      claude: ["Anthropic", "anthropic", "Claude", "claude"],
      codex: ["OpenAI", "openai", "Codex", "codex"],
      opencode: ["OpenCode", "opencode", "sst.opencode", "ai.opencode"],
    };
    for (const vendor of vendors[kind]) {
      const root = path.posix.join(
        deps.homeDir,
        "Library",
        "Application Support",
        vendor,
      );
      const found = await findFileBfs(root, [kind], 10, deps);
      if (found) return found;
    }
  }

  const npmPrefix = await captureFirstLineForDetect(deps, {
    executable: "npm",
    args: ["config", "get", "prefix"],
  });
  if (npmPrefix) {
    for (const candidate of [
      path.posix.join(npmPrefix, "bin", kind),
      path.posix.join(npmPrefix, kind),
    ]) {
      if (await deps.isFile(candidate)) return candidate;
    }
  }
  return null;
}

async function detectWindowsBinary(
  kind: CliKind,
  deps: CliDetectDependencies,
): Promise<string | null> {
  const fromWhere = await captureForDetect(deps, {
    executable: "where.exe",
    args: [kind],
  });
  if (fromWhere) return fromWhere;

  const fromPath = await findInPath(kind, deps);
  if (fromPath) return fromPath;

  const local = deps.env.LOCALAPPDATA ?? "";
  const roaming = deps.env.APPDATA ?? "";
  const api = path.win32;
  const leaves = [`${kind}.exe`, `${kind}.cmd`, kind];
  const direct = [
    api.join(deps.homeDir, ".local", "bin", `${kind}.exe`),
    api.join(deps.homeDir, ".local", "bin", kind),
    api.join(deps.homeDir, "scoop", "shims", `${kind}.exe`),
    local ? api.join(local, "Microsoft", "WindowsApps", `${kind}.exe`) : "",
    roaming ? api.join(roaming, "npm", `${kind}.cmd`) : "",
  ].filter(Boolean);
  for (const candidate of direct) {
    if (await deps.isFile(candidate)) return candidate;
  }

  if (local) {
    const vendorRoots: Record<CliKind, string[]> = {
      claude: ["Anthropic", "anthropic", "Claude", "claude"],
      codex: ["OpenAI", "openai", "Codex", "codex"],
      opencode: ["OpenCode", "opencode", "sst", "anomalyco"],
    };
    for (const rootName of vendorRoots[kind]) {
      const found = await findFileBfs(
        api.join(local, rootName),
        leaves,
        12,
        deps,
      );
      if (found) return found;
    }
    const programs = await findFileBfs(
      api.join(local, "Programs"),
      leaves,
      3,
      deps,
    );
    if (programs) return programs;
  }

  const escapedKind = kind.replaceAll("'", "''");
  const fromPowershell = await captureForDetect(deps, {
    executable: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $s=(Get-Command '${escapedKind}' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source); if(-not $s){exit 1}; [Console]::Out.Write($s)`,
    ],
  });
  if (fromPowershell) return fromPowershell;

  const npmPrefix = await captureFirstLineForDetect(deps, {
    executable: "npm",
    args: ["config", "get", "prefix"],
  });
  if (npmPrefix) {
    for (const leaf of leaves) {
      for (const candidate of [
        api.join(npmPrefix, leaf),
        api.join(npmPrefix, "bin", leaf),
      ]) {
        if (await deps.isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

export async function detectCliBinaryMain(
  kindValue: CliKind,
  partialDeps: CliDetectDependencies,
): Promise<string | null> {
  const kind = parseCliKind(kindValue);
  return partialDeps.platform === "win32"
    ? detectWindowsBinary(kind, partialDeps)
    : detectUnixBinary(kind, partialDeps);
}

function parseCodexModels(raw: string): Array<{ id: string; name: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim()) as unknown;
  } catch (cause) {
    throw new Error("Failed to parse Codex models JSON", { cause });
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { models?: unknown }).models)
  ) {
    throw new Error("Failed to parse Codex models JSON: missing models array");
  }
  return (parsed as { models: unknown[] }).models.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const model = entry as Record<string, unknown>;
    if (typeof model.slug !== "string") return [];
    if (typeof model.visibility === "string" && model.visibility !== "list") {
      return [];
    }
    return [
      {
        id: model.slug,
        name:
          typeof model.display_name === "string"
            ? model.display_name
            : model.slug,
      },
    ];
  });
}

async function collectStderrTail(
  stream: Readable,
  maxBytes: number,
  lineScanner: ClaudeManagedMcpLineScanner | null,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let tail = Buffer.alloc(0);
    stream.on("data", (chunk: Buffer | string) => {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      lineScanner?.push(next);
      tail = Buffer.concat([tail, next]);
      if (tail.length > maxBytes) tail = tail.subarray(tail.length - maxBytes);
    });
    stream.once("end", () => {
      lineScanner?.finish();
      resolve(tail.toString("utf8"));
    });
    stream.once("error", reject);
  });
}

export class CliStreamEnd {
  // exit 0 だけでは、返答の終端行まで読めたとは限らない。
  stopReason = "missing_terminal";
  private lateOutput = false;

  observeLateLine(kind: CliKind, line: string): void {
    if (classifyStreamEnd(this.stopReason) !== "normal") return;
    const event = lateCliEvent(kind, line);
    if (event === "output") this.lateOutput = true;
    if (event === "failure") this.onFailure();
  }

  onFailure(): void {
    if (this.lateOutput) this.stopReason = "missing_terminal";
  }
}

// 終端後は本文に変換しない。特に Codex の error 行は診断であり追加の本文ではない。
function lateCliEvent(
  kind: CliKind,
  line: string,
): "output" | "failure" | undefined {
  try {
    const event = requireRecord(JSON.parse(line), "event");
    if (event.type === "error" || event.type === "turn.failed") {
      return "failure";
    }
    if (kind === "claude") {
      if (
        event.type === "result" &&
        (event.is_error === true || event.stop_reason === "error")
      ) {
        return "failure";
      }
      if (event.type !== "assistant") return;
      const { content } = requireRecord(event.message, "message");
      if (
        Array.isArray(content) &&
        content.some(
          (block) =>
            block?.type === "tool_use" ||
            (block?.type === "text" &&
              typeof block.text === "string" &&
              block.text),
        )
      ) {
        return "output";
      }
    } else if (kind === "opencode" && event.type === "text") {
      const { text } = requireRecord(event.part, "part");
      if (typeof text === "string" && text) return "output";
    } else if (
      kind === "codex" &&
      typeof event.type === "string" &&
      event.type.startsWith("item.")
    ) {
      const item = requireRecord(event.item, "item");
      const type = item.item_type ?? item.type;
      if (type === "agent_message" || type === "assistant_message") {
        if (typeof item.text === "string" && item.text) return "output";
        if (typeof item.delta === "string" && item.delta) return "output";
      } else if (
        type === "mcp_tool_call" ||
        type === "function_call" ||
        type === "tool_call" ||
        type === "command_execution"
      ) {
        return "output";
      }
    }
  } catch {
    // JSON でない診断や壊れた行は従来どおり無視する。
  }
}

async function consumeLines(
  stream: Readable,
  onLine: (line: string) => void,
  maxLineBytes: number,
  maxTotalBytes: number,
  maxLines: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let totalBytes = 0;
    let lineCount = 0;
    let settled = false;

    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    const fail = (cause: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(toError(cause));
    };
    const deliver = (line: string): void => {
      lineCount += 1;
      if (lineCount > maxLines) {
        throw new Error("CLI stdout exceeds line limit");
      }
      const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (Buffer.byteLength(normalized, "utf8") > maxLineBytes) {
        throw new Error("CLI stdout line exceeds limit");
      }
      if (normalized.length > 0) onLine(normalized);
    };
    const drain = (final: boolean): void => {
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        deliver(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (Buffer.byteLength(pending, "utf8") > maxLineBytes) {
        throw new Error("CLI stdout line exceeds limit");
      }
      if (final && pending.length > 0) {
        deliver(pending);
        pending = "";
      }
    };
    function onData(chunk: Buffer | string): void {
      try {
        const chunkBytes = Buffer.isBuffer(chunk)
          ? chunk.length
          : Buffer.byteLength(chunk, "utf8");
        totalBytes += chunkBytes;
        if (totalBytes > maxTotalBytes) {
          throw new Error("CLI stdout exceeds total byte limit");
        }
        pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
        drain(false);
      } catch (cause) {
        fail(cause);
      }
    }
    function onEnd(): void {
      if (settled) return;
      try {
        pending += decoder.end();
        drain(true);
        settled = true;
        cleanup();
        resolve();
      } catch (cause) {
        fail(cause);
      }
    }
    function onError(cause: unknown): void {
      fail(cause);
    }

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

function runErrorMessage(
  executable: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): string {
  const leaf = path.basename(executable);
  const status =
    exitCode !== null
      ? `exited with code ${exitCode}`
      : `terminated by signal ${signal ?? "unknown"}`;
  const detail = stderr.trim();
  return `CLI \`${leaf}\` ${status}${detail ? `: ${detail}` : ""}`;
}

async function runCapturedChecked(
  runner: CliProcessRunner,
  spec: CliCommandSpec,
): Promise<CliProcessResult> {
  let result: CliProcessResult;
  try {
    result = await runner.run(spec, {
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxOutputBytes: MAX_CAPTURE_OUTPUT_BYTES,
    });
  } catch (cause) {
    throw new Error(`Failed to spawn CLI command: ${toError(cause).message}`, {
      cause,
    });
  }
  if (result.exitCode !== 0) {
    throw new Error(
      runErrorMessage(
        spec.executable,
        result.exitCode,
        result.signal,
        result.stderr.slice(-MAX_STDERR_TAIL_BYTES),
      ),
    );
  }
  return result;
}

export function createCliAiManager(
  broadcast: Broadcast,
  supplied: CliAiDependencies = {},
): CliAiManager {
  const platform = supplied.platform ?? process.platform;
  // 使う時点で引く（構築時に写しを撮ると、後の process.env の変更が見えなくなる）。固定前の env の写し（MP-3a、DR-MP3-9）。
  const currentEnv = (): NodeJS.ProcessEnv =>
    supplied.env ?? mastraOriginalEnv();
  const homeDir = supplied.homeDir ?? os.homedir();
  const isFile = supplied.isFile ?? defaultIsFile;
  const resolveRealPath = supplied.realPath ?? defaultRealPath;
  const readDir = supplied.readDir ?? defaultReadDir;
  const hashFile = supplied.hashFile ?? defaultHashFile;
  const statFile = supplied.statFile ?? defaultStatFile;
  const nowMs = supplied.nowMs ?? Date.now;
  const runner = supplied.runner ?? createNodeCliProcessRunner(platform);
  const runnerOperations = new Set<Promise<unknown>>();
  const trackRunnerOperation = <T>(operation: Promise<T>): Promise<T> => {
    runnerOperations.add(operation);
    void operation.then(
      () => runnerOperations.delete(operation),
      () => runnerOperations.delete(operation),
    );
    return operation;
  };
  const handlerOperations = new Set<Promise<unknown>>();
  const trackHandlerOperation = <T>(operation: Promise<T>): Promise<T> => {
    handlerOperations.add(operation);
    void operation.then(
      () => handlerOperations.delete(operation),
      () => handlerOperations.delete(operation),
    );
    return operation;
  };
  const trackedRunner: CliProcessRunner = {
    run: (spec, options) => {
      let operation: Promise<CliProcessResult>;
      try {
        operation = runner.run(spec, options);
      } catch (error) {
        operation = Promise.reject(error);
      }
      return trackRunnerOperation(operation);
    },
    start: (spec) => runner.start(spec),
    disposeAll: () => runner.disposeAll?.(),
    quiesceForProfileEgress: () =>
      runner.quiesceForProfileEgress?.() ?? Promise.resolve(),
  };
  const detectBinary =
    supplied.detectBinary ??
    ((kind: CliKind) =>
      detectCliBinaryMain(kind, {
        runner: trackedRunner,
        platform,
        env: currentEnv(),
        homeDir,
        isFile,
        readDir,
      }));
  const forceKillAfterMs =
    supplied.forceKillAfterMs ?? DEFAULT_FORCE_KILL_AFTER_MS;
  const streamTimeoutMs = supplied.streamTimeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  const maxStreamBytes = supplied.maxStreamBytes ?? MAX_CLI_STREAM_BYTES;
  const maxStreamLines = supplied.maxStreamLines ?? MAX_CLI_STREAM_LINES;
  const maxEmittedBytes = supplied.maxEmittedBytes ?? MAX_CLI_EMITTED_BYTES;
  const authorizeExecutable =
    supplied.authorizeExecutable ?? (async () => false);
  for (const [name, value] of [
    ["forceKillAfterMs", forceKillAfterMs],
    ["streamTimeoutMs", streamTimeoutMs],
    ["maxStreamBytes", maxStreamBytes],
    ["maxStreamLines", maxStreamLines],
    ["maxEmittedBytes", maxEmittedBytes],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
  }

  let disposed = false;
  const ensureNotDisposed = (): void => {
    if (disposed) throw new Error("CLI manager is disposed");
  };

  // rendererは任意pathを信頼済みにできない。mainが検出したpathか、Electronの
  // native確認を通った canonical path + SHA-256 だけを保持する。
  // cache hit 時も spawn 直前に同じ identity か再検証する。
  const authorizedExecutables = new Map<
    CliKind,
    Map<string, AuthorizedCliExecutable>
  >();
  const detectedExecutables = new Map<CliKind, AuthorizedCliExecutable>();
  // PATH 検出で承認済みの (kind, canonical path)。detect の refresh が detectedExecutables を
  // 捨てても、同じ identity なら OS ダイアログを出し直さない（DR-M1-2）。memory のみ・
  // custom path の authorizedExecutables とは混ぜない。
  const approvedDetections = new Map<
    CliKind,
    Map<string, AuthorizedCliExecutable>
  >();
  const pendingDetectApprovals = new Map<
    string,
    Promise<AuthorizedCliExecutable>
  >();
  const detectionGenerations = new Map<CliKind, number>();
  const rememberDetectedApproval = (
    kind: CliKind,
    executable: AuthorizedCliExecutable,
  ): void => {
    const approved =
      approvedDetections.get(kind) ??
      new Map<string, AuthorizedCliExecutable>();
    approved.set(executable.executable, executable);
    approvedDetections.set(kind, approved);
  };
  const forgetDetectedApproval = (kind: CliKind, canonical: string): void => {
    const approved = approvedDetections.get(kind);
    if (!approved) return;
    approved.delete(canonical);
    if (approved.size === 0) approvedDetections.delete(kind);
  };
  const trustAuthorizedExecutable = (
    kind: CliKind,
    executable: AuthorizedCliExecutable,
  ): void => {
    const trusted =
      authorizedExecutables.get(kind) ??
      new Map<string, AuthorizedCliExecutable>();
    // Windowsでもcase-sensitive directoryを有効化できるためlowercaseしない。
    trusted.set(executable.executable, executable);
    authorizedExecutables.set(kind, trusted);
  };
  const trustedExecutable = (
    kind: CliKind,
    executable: string,
  ): AuthorizedCliExecutable | null => {
    const detected = detectedExecutables.get(kind);
    if (detected?.executable === executable) return detected;
    return authorizedExecutables.get(kind)?.get(executable) ?? null;
  };
  const invalidateChangedRequestedPath = (
    kind: CliKind,
    validated: ValidatedCliExecutable,
  ): void => {
    const detected = detectedExecutables.get(kind);
    if (
      detected?.requestedPath === validated.requestedPath &&
      detected.executable !== validated.executable
    ) {
      detectedExecutables.delete(kind);
    }
    const approved = approvedDetections.get(kind);
    if (approved) {
      for (const [canonical, executable] of approved) {
        if (
          executable.requestedPath === validated.requestedPath &&
          executable.executable !== validated.executable
        ) {
          approved.delete(canonical);
        }
      }
      if (approved.size === 0) approvedDetections.delete(kind);
    }
    const trusted = authorizedExecutables.get(kind);
    if (!trusted) return;
    for (const [canonical, executable] of trusted) {
      if (
        executable.requestedPath === validated.requestedPath &&
        executable.executable !== validated.executable
      ) {
        trusted.delete(canonical);
      }
    }
    if (trusted.size === 0) authorizedExecutables.delete(kind);
  };
  const fingerprintExecutable = async (
    validated: ValidatedCliExecutable,
  ): Promise<AuthorizedCliExecutable> => {
    // stat → 全文 hash → stat。前後が一致したときだけ stat を控える（DR-M1-5）。
    // 一致しなければ承認した hash と別の中身の stat を覚えかねないので、null にして
    // 以後は毎回全文 hash に落とす。
    const before = await statFile(validated.executable);
    const sha256 = await hashFile(validated.executable);
    if (!sha256) {
      throw new Error(
        `CLI executable could not be fingerprinted: ${validated.executable}`,
      );
    }
    const after = before ? await statFile(validated.executable) : null;
    // 承認の直前に書かれたファイルは、timestamp の粒度の中での書換えを stat で見分けられない
    // （racy-git 型）。ctime が現在に近いうちは stat を記録せず、全文 hash に落とす。
    // 時計の先走り（ctime が未来）も同じく記録しない。以後の照合で同じ SHA-256 を確認した
    // 時点で窓の外なら、そこで stat を取り直す。
    const stable =
      before !== null &&
      after !== null &&
      sameFileStat(before, after) &&
      BigInt(nowMs()) * 1_000_000n - after.ctimeNs >= RACY_STAT_WINDOW_NS;
    const stat = stable ? after : null;
    return { ...validated, sha256, stat };
  };
  const authorizeValidatedExecutable = async (
    kind: CliKind,
    validated: ValidatedCliExecutable,
  ): Promise<AuthorizedCliExecutable> => {
    const executable = await fingerprintExecutable(validated);
    ensureNotDisposed();
    if (
      !(await authorizeExecutable(kind, executable.executable, {
        sha256: executable.sha256,
      }))
    ) {
      throw new CliExecutableNotAuthorizedError(executable.executable);
    }
    return executable;
  };
  const refreshExecutableIdentity = async (
    executable: AuthorizedCliExecutable,
  ): Promise<AuthorizedCliExecutable> => {
    const canonical = await resolveRealPath(executable.executable);
    if (platform === "win32" && isWindowsNetworkPath(canonical)) {
      throw new Error("CLI executable cannot resolve to a network path");
    }
    if (!(await isFile(canonical))) {
      throw new Error(`CLI executable is not a regular file: ${canonical}`);
    }
    return fingerprintExecutable({
      requestedPath: executable.requestedPath,
      executable: canonical,
    });
  };
  /**
   * 承認済みの identity が今も同じかを確かめる（detect の再実行と起動直前で共通。DR-M1-5）。
   * canonical path・regular file・network path の検査は常に行い、path が同じで stat が
   * 承認時と完全一致するときだけ全文 hash を省く。stat が取れない・記録が無い・不一致なら
   * 全文 hash に落とし、SHA-256 が同じなら stat だけ取り直す（ダイアログは出さない）。
   */
  const checkExecutableIdentity = async (
    authorized: AuthorizedCliExecutable,
  ): Promise<
    { unchanged: true } | { unchanged: false; current: AuthorizedCliExecutable }
  > => {
    const canonical = await resolveRealPath(authorized.executable);
    if (platform === "win32" && isWindowsNetworkPath(canonical)) {
      throw new Error("CLI executable cannot resolve to a network path");
    }
    if (!(await isFile(canonical))) {
      throw new Error(`CLI executable is not a regular file: ${canonical}`);
    }
    const samePath = canonical === authorized.executable;
    if (samePath && authorized.stat) {
      const now = await statFile(canonical);
      if (now && sameFileStat(now, authorized.stat)) return { unchanged: true };
    }
    const current = await fingerprintExecutable({
      requestedPath: authorized.requestedPath,
      executable: canonical,
    });
    if (samePath && current.sha256 === authorized.sha256) {
      authorized.stat = current.stat;
      return { unchanged: true };
    }
    return { unchanged: false, current };
  };
  const detectAndTrust = async (
    kind: CliKind,
    refresh = false,
  ): Promise<AuthorizedCliExecutable | null> => {
    ensureNotDisposed();
    if (!refresh) {
      const cached = detectedExecutables.get(kind);
      if (cached) return cached;
    }
    const generation = (detectionGenerations.get(kind) ?? 0) + 1;
    detectionGenerations.set(kind, generation);
    if (refresh) detectedExecutables.delete(kind);
    const latestResult = (): AuthorizedCliExecutable | null =>
      detectedExecutables.get(kind) ?? null;
    const isLatest = (): boolean =>
      detectionGenerations.get(kind) === generation;

    const found = await detectBinary(kind);
    ensureNotDisposed();
    if (!isLatest()) return latestResult();
    if (!found) {
      detectedExecutables.delete(kind);
      return null;
    }
    const validated = await validateCliExecutable(
      found,
      kind,
      platform,
      isFile,
      resolveRealPath,
    );
    ensureNotDisposed();
    if (!isLatest()) return latestResult();

    // 同じ (kind, canonical path) の承認ダイアログが出ている間は、その結果を待つ。
    const approvalKey = `${kind}\0${validated.executable}`;
    const pending = pendingDetectApprovals.get(approvalKey);
    if (pending) {
      // 拒否は待ち側も同じ結果にする（並行した load と save でダイアログを出し直さない）。
      // 拒否以外の失敗は待ち側の判断に影響させず、下で自分の承認に進む。
      let denied: CliExecutableNotAuthorizedError | null = null;
      try {
        await pending;
      } catch (error) {
        if (error instanceof CliExecutableNotAuthorizedError) denied = error;
      }
      ensureNotDisposed();
      if (!isLatest()) return latestResult();
      if (denied) throw denied;
    }

    // この session で承認済みの同じ identity なら、ダイアログを出し直さない（DR-M1-3）。
    const remembered = approvedDetections.get(kind)?.get(validated.executable);
    if (remembered) {
      const check = await checkExecutableIdentity(remembered);
      ensureNotDisposed();
      if (!isLatest()) return latestResult();
      if (check.unchanged) {
        // 別の PATH 名で同じ canonical に着いたときは requestedPath だけ差し替える。
        const record =
          remembered.requestedPath === validated.requestedPath
            ? remembered
            : { ...remembered, requestedPath: validated.requestedPath };
        rememberDetectedApproval(kind, record);
        detectedExecutables.set(kind, record);
        return record;
      }
      // 中身が変わった承認は無効。下で承認を取り直す。
      forgetDetectedApproval(kind, validated.executable);
    }

    const approval = authorizeValidatedExecutable(kind, validated);
    pendingDetectApprovals.set(approvalKey, approval);
    let authorized: AuthorizedCliExecutable;
    try {
      authorized = await approval;
    } finally {
      if (pendingDetectApprovals.get(approvalKey) === approval) {
        pendingDetectApprovals.delete(approvalKey);
      }
    }
    ensureNotDisposed();
    // 並行した検出で最新でない側の承認も、許可された事実は捨てない（再ダイアログを避ける）。
    rememberDetectedApproval(kind, authorized);
    if (!isLatest()) return latestResult();
    detectedExecutables.set(kind, authorized);
    return authorized;
  };
  const resolveExecutable = async (
    kind: CliKind,
    raw: unknown,
  ): Promise<AuthorizedCliExecutable> => {
    ensureNotDisposed();
    const candidate = requireString(raw, "binaryPath", false).trim();
    const containsSeparator =
      candidate.includes("/") || candidate.includes("\\");
    if (!containsSeparator) {
      const candidateKind = cliKindFromExecutable(candidate, platform);
      if (candidateKind !== kind) {
        throw new Error(`CLI executable does not match CLI kind \`${kind}\``);
      }
      const detected = await detectAndTrust(kind);
      ensureNotDisposed();
      if (!detected) throw new Error(`CLI executable not found: ${kind}`);
      return detected;
    }

    const validated = await validateCliExecutable(
      candidate,
      kind,
      platform,
      isFile,
      resolveRealPath,
    );
    ensureNotDisposed();
    invalidateChangedRequestedPath(kind, validated);
    const trusted = trustedExecutable(kind, validated.executable);
    if (trusted) return trusted;
    const authorized = await authorizeValidatedExecutable(kind, validated);
    ensureNotDisposed();
    trustAuthorizedExecutable(kind, authorized);
    return authorized;
  };
  const prepareExecutableForSpawn = async (
    kind: CliKind,
    authorized: AuthorizedCliExecutable,
    allowReauthorization = true,
  ): Promise<AuthorizedCliExecutable> => {
    const wasDetected = detectedExecutables.get(kind) === authorized;
    const wasExplicit =
      authorizedExecutables.get(kind)?.get(authorized.executable) ===
      authorized;
    const invalidate = (): void => {
      if (detectedExecutables.get(kind) === authorized) {
        detectedExecutables.delete(kind);
      }
      const trusted = authorizedExecutables.get(kind);
      if (trusted?.get(authorized.executable) === authorized) {
        trusted.delete(authorized.executable);
        if (trusted.size === 0) authorizedExecutables.delete(kind);
      }
      forgetDetectedApproval(kind, authorized.executable);
    };

    let check: Awaited<ReturnType<typeof checkExecutableIdentity>>;
    try {
      check = await checkExecutableIdentity(authorized);
    } catch (cause) {
      invalidate();
      throw new Error("CLI executable changed after authorization", { cause });
    }
    ensureNotDisposed();

    // stat が承認時と同じ（または SHA-256 が同じ）なら、承認は有効のまま。
    if (check.unchanged) return authorized;
    const current = check.current;

    // A path or content change invalidates the old consent. Re-confirm the new
    // canonical identity, then check it once more after the dialog and
    // immediately before spawn.
    invalidate();
    if (!allowReauthorization) {
      throw new Error("CLI executable changed after authorization");
    }
    if (
      !(await authorizeExecutable(kind, current.executable, {
        sha256: current.sha256,
      }))
    ) {
      throw new CliExecutableNotAuthorizedError(current.executable);
    }
    ensureNotDisposed();

    let confirmed: AuthorizedCliExecutable;
    try {
      confirmed = await refreshExecutableIdentity(current);
    } catch (cause) {
      throw new Error("CLI executable changed after authorization", { cause });
    }
    if (
      confirmed.executable !== current.executable ||
      confirmed.sha256 !== current.sha256
    ) {
      throw new Error("CLI executable changed after authorization");
    }
    ensureNotDisposed();

    if (wasDetected) {
      detectedExecutables.set(kind, confirmed);
      rememberDetectedApproval(kind, confirmed);
    }
    if (wasExplicit) trustAuthorizedExecutable(kind, confirmed);
    return confirmed;
  };

  let active: ActiveRun | null = null;
  let busy = false;
  let quiescenceFlight: Promise<void> | null = null;
  const pendingAbortIds = new Set<string>();
  const lifecycles = new Map<string, StreamLifecycle>();
  const completedAbortReceipts = new Map<string, boolean>();

  const addBoundedSet = (target: Set<string>, value: string): void => {
    target.delete(value);
    target.add(value);
    while (target.size > MAX_CLI_STREAM_TOMBSTONES) {
      const oldest = target.values().next().value as string | undefined;
      if (oldest === undefined) break;
      target.delete(oldest);
    }
  };
  const addCompletedReceipt = (
    streamId: string,
    transportTerminationObserved: boolean,
  ): void => {
    completedAbortReceipts.delete(streamId);
    completedAbortReceipts.set(streamId, transportTerminationObserved);
    while (completedAbortReceipts.size > MAX_CLI_STREAM_TOMBSTONES) {
      const oldest = completedAbortReceipts.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      completedAbortReceipts.delete(oldest);
    }
  };
  const emitError = (streamId: string, error: Error): void => {
    broadcast("cli:stream-error", { streamId, message: error.message });
  };
  const emitStopped = (streamId: string): void => {
    broadcast("cli:stream-done", {
      streamId,
      stop_reason: "stopped",
      input_tokens: null,
      output_tokens: null,
    });
  };
  const requestStop = (run: ActiveRun, aborted: boolean): void => {
    if (aborted) run.aborted = true;
    if (run.completed) return;
    run.process.terminate("SIGTERM");
    if (run.forceKillTimer === null) {
      run.forceKillTimer = setTimeout(() => {
        run.process.terminate("SIGKILL");
      }, forceKillAfterMs);
      run.forceKillTimer.unref();
    }
  };
  const clearStopTimer = (run: ActiveRun): void => {
    if (run.forceKillTimer !== null) {
      clearTimeout(run.forceKillTimer);
      run.forceKillTimer = null;
    }
  };
  const clearDeadlineTimer = (run: ActiveRun): void => {
    if (run.deadlineTimer !== null) {
      clearTimeout(run.deadlineTimer);
      run.deadlineTimer = null;
    }
  };
  const clearRunTimers = (run: ActiveRun): void => {
    clearStopTimer(run);
    clearDeadlineTimer(run);
  };
  const waitForStopped = async (run: ActiveRun): Promise<boolean> => {
    if (run.completed) return true;
    let fallback: ReturnType<typeof setTimeout> | null = null;
    const stopped = await Promise.race([
      run.process.completion.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        fallback = setTimeout(() => resolve(false), forceKillAfterMs + 250);
        fallback.unref();
      }),
    ]);
    if (fallback) clearTimeout(fallback);
    return stopped;
  };
  const waitForLifecycle = async (
    lifecycle: StreamLifecycle,
  ): Promise<boolean> => {
    let fallback: ReturnType<typeof setTimeout> | null = null;
    const settled = await Promise.race([
      lifecycle.settled,
      new Promise<false>((resolve) => {
        fallback = setTimeout(() => resolve(false), forceKillAfterMs + 250);
        fallback.unref();
      }),
    ]);
    if (fallback) clearTimeout(fallback);
    return settled;
  };
  const waitForRunnerOperation = async (
    operation: Promise<unknown>,
  ): Promise<boolean> => {
    let fallback: ReturnType<typeof setTimeout> | null = null;
    const settled = await Promise.race([
      operation.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        fallback = setTimeout(() => resolve(false), forceKillAfterMs + 250);
        fallback.unref();
      }),
    ]);
    if (fallback) clearTimeout(fallback);
    return settled;
  };
  const waitForRunnerQuiescence = async (
    operation: Promise<void>,
  ): Promise<boolean> => {
    let fallback: ReturnType<typeof setTimeout> | null = null;
    const settled = await Promise.race([
      operation.then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        fallback = setTimeout(() => resolve(false), forceKillAfterMs + 250);
        fallback.unref();
      }),
    ]);
    if (fallback) clearTimeout(fallback);
    return settled;
  };

  const sendCliStream = async (args: CommandArgs): Promise<null> => {
    const streamId = requireTrimmedNonEmptyString(args.streamId, "streamId");
    if (disposed) throw new Error("CLI manager is disposed");
    if (busy) throw new Error("CLI stream is already running");
    busy = true;
    completedAbortReceipts.delete(streamId);
    let resolveLifecycle!: (transportTerminationObserved: boolean) => void;
    const pendingAbortRequested = pendingAbortIds.delete(streamId);
    const lifecycleAbort = new AbortController();
    if (pendingAbortRequested) lifecycleAbort.abort();
    const lifecycle: StreamLifecycle = {
      abortRequested: pendingAbortRequested,
      abort: lifecycleAbort,
      settled: new Promise<boolean>((resolve) => {
        resolveLifecycle = resolve;
      }),
      resolveSettled: (transportTerminationObserved) => {
        resolveLifecycle(transportTerminationObserved);
      },
    };
    lifecycles.set(streamId, lifecycle);
    let run: ActiveRun | null = null;
    let deadlineExpired = false;
    const deadlineTimer = setTimeout(() => {
      deadlineExpired = true;
      // 起動の前の照会の子も、期限で止める（起動の後は、下の run の停止で止まる）。
      lifecycle.abort.abort();
      if (!run || run.completed) return;
      run.timedOut = true;
      requestStop(run, false);
    }, streamTimeoutMs);
    deadlineTimer.unref();

    try {
      const payload = requireRecord(args.payload, "payload");
      const kind = parseCliKind(payload.cli);
      const prompt = requireString(payload.prompt, "payload.prompt");
      const model = optionalString(payload.model, "payload.model");
      const rawBinary =
        optionalString(payload.binaryPath, "payload.binaryPath") ?? kind;
      if (lifecycle.abortRequested) {
        emitStopped(streamId);
        return null;
      }
      if (kind === "opencode") {
        const error = new Error("CLI_OPENCODE_UNSUPPORTED");
        emitError(streamId, error);
        throw error;
      }
      const shouldStop = (): boolean => {
        ensureNotDisposed();
        if (deadlineExpired) {
          throw new Error(`CLI stream timed out after ${streamTimeoutMs}ms`);
        }
        if (!lifecycle.abortRequested) return false;
        emitStopped(streamId);
        return true;
      };
      const stopped = () =>
        disposed || deadlineExpired || lifecycle.abortRequested;
      // 承認の前は、設定の読込と拒否だけ。起動場所と認証の写しは承認の後に作る。
      const codexSettings =
        kind === "codex"
          ? await readCodexChatSettings(
              supplied.chatLaunchBaseDir,
              resolveUserCodexHome(supplied.env, homeDir),
              platform,
              model,
              stopped,
            ).catch(() => undefined)
          : undefined;
      if (shouldStop()) return null;
      if (
        typeof codexSettings === "string" ||
        (kind === "codex" && !codexSettings)
      ) {
        const error = new Error(
          codexSettings ??
            "Failed to spawn CLI: Chat launch directory unavailable",
        );
        emitError(streamId, error);
        throw error;
      }
      const authorized = await resolveExecutable(kind, rawBinary);
      if (shouldStop()) return null;
      const ready = await prepareExecutableForSpawn(kind, authorized);
      if (shouldStop()) return null;
      const codex =
        kind === "codex" && codexSettings && typeof codexSettings !== "string"
          ? await prepareCodexChatLocation(
              supplied.chatLaunchBaseDir,
              resolveUserCodexHome(supplied.env, homeDir),
              codexSettings,
              stopped,
            ).catch(() => undefined)
          : undefined;
      if (shouldStop()) return null;
      if (typeof codex === "string" || (kind === "codex" && !codex)) {
        const error = new Error(
          codex ?? "Failed to spawn CLI: Chat launch directory unavailable",
        );
        emitError(streamId, error);
        throw error;
      }
      let cwd: string | undefined;
      if (kind === "claude") {
        if (supplied.chatLaunchBaseDir) {
          cwd = await prepareChatLaunchDirectory(
            supplied.chatLaunchBaseDir,
            resolveUserCodexHome(supplied.env, homeDir),
            stopped,
          ).catch(() => undefined);
          if (shouldStop()) return null;
        }
        if (!cwd) {
          const error = new Error(
            "Failed to spawn CLI: Chat launch directory unavailable",
          );
          emitError(streamId, error);
          throw error;
        }
      }
      let codexFlags: string[] | undefined;
      if (codex) {
        const recheck = () => prepareExecutableForSpawn(kind, ready, false);
        codexFlags = await codexFeatureFlags(trackedRunner, ready.executable, {
          ...codex.location,
          stopped,
          recheck,
          signal: lifecycle.abort.signal,
          forceKillAfterMs,
        }).catch((cause: unknown) => {
          // 確かめられなかった断りは、画面に識別子を出してから投げ直す。
          if (
            cause instanceof Error &&
            cause.message === CODEX_FEATURES_UNVERIFIED
          ) {
            emitError(streamId, cause);
          }
          throw cause;
        });
        if (shouldStop()) return null;
        await recheck();
        if (shouldStop()) return null;
        if (codex.effort)
          codexFlags.push("-c", `model_reasoning_effort=${codex.effort}`);
      }
      const spec = buildCliInvocation(kind, ready.executable, {
        model: model ?? codex?.model,
        prompt,
        codexFlags,
      });
      if (cwd) spec.cwd = cwd;

      let running: RunningCliProcess;
      try {
        if (codex) Object.assign(spec, codex.location);
        running = runner.start(spec);
      } catch (cause) {
        const error = new Error(
          `Failed to spawn CLI: ${toError(cause).message}`,
          { cause },
        );
        emitError(streamId, error);
        throw error;
      }
      run = {
        streamId,
        process: running,
        aborted: false,
        timedOut: false,
        providerTerminalObserved: false,
        completed: false,
        forceKillTimer: null,
        deadlineTimer,
      };
      active = run;
      void running.completion.then(
        () => {
          if (run) {
            run.completed = true;
            clearRunTimers(run);
          }
        },
        () => {
          if (run) {
            run.completed = true;
            clearRunTimers(run);
          }
        },
      );

      const adapter = createCliLineAdapter(kind);
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      const end = new CliStreamEnd();
      let emittedBytes = 0;
      let terminalIsError = false;
      const emitProviderDone = (): void => {
        broadcast("cli:stream-done", {
          streamId,
          stop_reason: end.stopReason,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
        });
      };

      const stdoutDone = consumeLines(
        running.stdout,
        (line) => {
          if (run?.timedOut) return;
          if (run?.providerTerminalObserved) {
            if (!run.aborted) end.observeLateLine(kind, line);
            return;
          }
          for (const event of adapter.parseLine(line)) {
            if (run?.providerTerminalObserved) break;
            if (event.type === "done") {
              if (event.inputTokens !== null) inputTokens = event.inputTokens;
              if (event.outputTokens !== null)
                outputTokens = event.outputTokens;
              if (event.stopReason) end.stopReason = event.stopReason;
              // The first provider terminal wins only when observed before a
              // local abort. A terminal received after abort does not replace
              // the locally observed stopped outcome.
              if (run && !run.aborted) {
                run.providerTerminalObserved = true;
                terminalIsError = event.isError === true;
              }
              continue;
            }
            emittedBytes += Buffer.byteLength(event.delta, "utf8");
            if (emittedBytes > maxEmittedBytes) {
              throw new Error("CLI stream exceeds emitted byte limit");
            }
            const blockType = event.type === "thinking" ? "thinking" : "text";
            broadcast("cli:stream-chunk", {
              streamId,
              delta: event.delta,
              block_type: blockType,
            });
          }
        },
        MAX_CLI_LINE_BYTES,
        maxStreamBytes,
        maxStreamLines,
      );
      const stderrLine =
        kind === "claude" ? createClaudeManagedMcpLineScanner() : null;
      const promptEchoesLine =
        kind === "claude" && hasClaudeManagedMcpLine(prompt);
      const stderrDone = collectStderrTail(
        running.stderr,
        MAX_STDERR_TAIL_BYTES,
        stderrLine,
      );

      let managedStartupFailure = false;
      let terminalErrorFailure = false;
      try {
        const [result, , stderr] = await Promise.all([
          running.completion,
          stdoutDone,
          stderrDone,
        ]);
        clearRunTimers(run);
        managedStartupFailure =
          kind === "claude" &&
          emittedBytes === 0 &&
          (!run.providerTerminalObserved || terminalIsError) &&
          stderrLine !== null &&
          stderrLine.matched &&
          !promptEchoesLine &&
          result.exitCode !== 0 &&
          !run.aborted &&
          !run.timedOut;
        if (managedStartupFailure) throw new Error("CLI_CLAUDE_MANAGED_MCP");
        // 返答が無く is_error の終端の後に子が 0 以外で終わった claude は、一般の失敗にする。
        terminalErrorFailure =
          kind === "claude" &&
          emittedBytes === 0 &&
          terminalIsError &&
          result.exitCode !== 0 &&
          !run.aborted &&
          !run.timedOut;
        if (terminalErrorFailure) {
          // 新しい失敗の文は stderr の末尾を入れない（画面・保存に残さない）。
          throw new Error(
            runErrorMessage(
              spec.executable,
              result.exitCode,
              result.signal,
              "",
            ),
          );
        }
        if (run.providerTerminalObserved) {
          if (!run.aborted && (run.timedOut || result.exitCode !== 0))
            end.onFailure();
          emitProviderDone();
          return null;
        }
        if (run.timedOut) {
          throw new Error(`CLI stream timed out after ${streamTimeoutMs}ms`);
        }
        if (run.aborted && !run.providerTerminalObserved) {
          emitStopped(streamId);
          return null;
        }
        if (result.exitCode !== 0 && end.stopReason !== "error") {
          throw new Error(
            runErrorMessage(
              spec.executable,
              result.exitCode,
              result.signal,
              stderr,
            ),
          );
        }
        emitProviderDone();
        return null;
      } catch (cause) {
        if (
          run.providerTerminalObserved &&
          !managedStartupFailure &&
          !terminalErrorFailure
        ) {
          if (!run.aborted) end.onFailure();
          requestStop(run, false);
          await waitForStopped(run);
          emitProviderDone();
          return null;
        }
        if (run.aborted && !run.timedOut) {
          await waitForStopped(run);
          if (run.providerTerminalObserved) {
            emitProviderDone();
          } else {
            emitStopped(streamId);
          }
          return null;
        }
        requestStop(run, false);
        await waitForStopped(run);
        const error = toError(cause);
        emitError(streamId, error);
        throw error;
      }
    } finally {
      if (run) {
        clearRunTimers(run);
      } else {
        clearTimeout(deadlineTimer);
      }
      if (active === run) active = null;
      busy = false;
      const transportTerminationObserved = run?.completed ?? true;
      addCompletedReceipt(streamId, transportTerminationObserved);
      if (lifecycles.get(streamId) === lifecycle) {
        lifecycles.delete(streamId);
      }
      lifecycle.resolveSettled(transportTerminationObserved);
    }
  };

  const trackedHandler =
    <T>(
      handler: (args: CommandArgs) => Promise<T>,
    ): ((args: CommandArgs) => Promise<T>) =>
    (args) =>
      trackHandlerOperation(handler(args));

  const handlers: ShellCommandHandlers = {
    detect_cli_binary: trackedHandler(async (args) => {
      ensureNotDisposed();
      const kind = parseCliKind(args.cli);
      try {
        const detected = await detectAndTrust(kind, true);
        return detected?.requestedPath ?? null;
      } catch (error) {
        // 実行確認ダイアログの拒否は「未検出」と同じ扱いにする（設定の読込を失敗させない。
        // DR-M1-4）。SHA-256 を取れないなどの失敗は拒否ではないので投げ直す。
        if (error instanceof CliExecutableNotAuthorizedError) {
          return detectedExecutables.get(kind)?.requestedPath ?? null;
        }
        throw error;
      }
    }),

    test_cli_connection: trackedHandler(async (args) => {
      ensureNotDisposed();
      const kind = cliKindFromExecutable(args.binaryPath, platform);
      const authorized = await resolveExecutable(kind, args.binaryPath);
      const { executable } = await prepareExecutableForSpawn(kind, authorized);
      const result = await runCapturedChecked(trackedRunner, {
        executable,
        args: ["--version"],
      });
      return result.stdout.trim();
    }),

    list_cli_models: trackedHandler(async (args) => {
      ensureNotDisposed();
      const kind = parseCliKind(args.cli);
      if (kind === "claude") {
        return CLAUDE_MODELS.map((model) => ({ ...model }));
      }
      if (kind === "opencode") {
        return [];
      }
      const rawBinary = optionalString(args.binaryPath, "binaryPath") ?? kind;
      const authorized = await resolveExecutable(kind, rawBinary);
      const { executable } = await prepareExecutableForSpawn(kind, authorized);
      const spec: CliCommandSpec = {
        executable,
        kind,
        args: ["debug", "models", "--bundled"],
      };
      const result = await runCapturedChecked(trackedRunner, spec);
      return parseCodexModels(result.stdout);
    }),

    send_cli_chat_stream: trackedHandler(sendCliStream),

    abort_cli_chat_stream: trackedHandler(async (args) => {
      ensureNotDisposed();
      const streamId = requireTrimmedNonEmptyString(args.streamId, "streamId");
      const lifecycle = lifecycles.get(streamId);
      const completed = completedAbortReceipts.get(streamId);
      if (completed !== undefined && !lifecycle) {
        return {
          abortCommandAcknowledged: true,
          transportTerminationObserved: completed,
        };
      }
      if (lifecycle) {
        lifecycle.abortRequested = true;
        lifecycle.abort.abort();
      }
      const matchingRun =
        active?.streamId === streamId && !active.completed ? active : null;
      if (!matchingRun) {
        if (!lifecycle) {
          addBoundedSet(pendingAbortIds, streamId);
          return {
            abortCommandAcknowledged: true,
            transportTerminationObserved: false,
          };
        }
        return {
          abortCommandAcknowledged: true,
          transportTerminationObserved: await waitForLifecycle(lifecycle),
        };
      }
      requestStop(matchingRun, true);
      const processStopped = await waitForStopped(matchingRun);
      const lifecycleStopped =
        processStopped && lifecycle ? await waitForLifecycle(lifecycle) : false;
      return {
        abortCommandAcknowledged: true,
        transportTerminationObserved: processStopped && lifecycleStopped,
      };
    }),
  };

  const disposeAllNow = (): void => {
    if (disposed) return;
    disposed = true;
    for (const lifecycle of lifecycles.values()) {
      lifecycle.abortRequested = true;
      lifecycle.abort.abort();
    }
    if (active && !active.completed) {
      active.aborted = true;
      active.process.terminate("SIGTERM");
      active.process.terminate("SIGKILL");
      clearRunTimers(active);
    }
    runner.disposeAll?.();
  };

  const quiesceForProfileEgress = (): Promise<void> => {
    if (quiescenceFlight) return quiescenceFlight;
    const activeLifecycles = [...lifecycles.values()];
    const activeRunnerOperations = [...runnerOperations];
    const activeHandlerOperations = [...handlerOperations];
    quiescenceFlight = (async () => {
      // Mark the manager closed before awaiting anything. A handler admitted
      // before activation can finish its current await, but its next
      // ensureNotDisposed check prevents a child spawn after this point.
      let disposeError: unknown = null;
      try {
        disposeAllNow();
      } catch (error) {
        disposeError = error;
      }
      let runnerQuiescence: Promise<boolean>;
      try {
        runnerQuiescence = trackedRunner.quiesceForProfileEgress
          ? waitForRunnerQuiescence(
              trackedRunner.quiesceForProfileEgress(),
            )
          : Promise.resolve(true);
      } catch {
        runnerQuiescence = Promise.resolve(false);
      }
      const [
        stopped,
        commandsSettled,
        handlersSettled,
        runnerQuiesced,
      ] = await Promise.all([
        Promise.all(
          activeLifecycles.map((lifecycle) => waitForLifecycle(lifecycle)),
        ),
        Promise.all(
          activeRunnerOperations.map((operation) =>
            waitForRunnerOperation(operation),
          ),
        ),
        Promise.all(
          activeHandlerOperations.map((operation) =>
            waitForRunnerOperation(operation),
          ),
        ),
        runnerQuiescence,
      ]);
      if (disposeError) throw toError(disposeError);
      if (
        stopped.some((value) => !value) ||
        commandsSettled.some((value) => !value) ||
        handlersSettled.some((value) => !value) ||
        !runnerQuiesced
      ) {
        throw new Error("CLI egress transport did not quiesce");
      }
    })().finally(() => {
      quiescenceFlight = null;
    });
    return quiescenceFlight;
  };

  return {
    handlers,
    disposeAll: disposeAllNow,
    quiesceForProfileEgress,
  };
}
