import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import {
  COUNTS,
  exerciseSummary,
  summaryTraces,
} from "../shared/authorDeclarationOutputs.testSupport.js";
import { dispatchInvoke } from "../shared/ipcContract.js";
import {
  buildCliInvocation,
  createCliAiManager,
  createNodeCliProcessRunner,
} from "./cliAi.js";
import { createCodexAppServerManager } from "./codexAppServer/manager.js";
import { CodexAppServerProcess } from "./codexAppServer/process.js";

const probe = spawnSync(
  process.execPath,
  ["-e", "process.stdout.write('probe')"],
  { encoding: "utf8", timeout: 5000 },
);
const probeFailed =
  !!probe.error || probe.status !== 0 || probe.stdout !== "probe";
const test = it.skipIf(probeFailed && process.env.CI === undefined);
beforeEach(() => {
  if (probeFailed) {
    throw probe.error ?? new Error(`Node probe failed (${probe.status})`);
  }
});
const ECHO = `let stdin=''; process.stdin.setEncoding('utf8').on('data', c => stdin += c).on('end', () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), stdin })));`;

test.each([
  ["run", "arguments"],
  ["start", "arguments"],
  ["run", "stdin"],
  ["start", "stdin"],
] as const)(
  "keeps the summary out of the %s %s",
  async (method, channel) => {
    const runner = createNodeCliProcessRunner();
    const run = vi.spyOn(runner, "run");
    const start = vi.spyOn(runner, "start");
    const manager = createCliAiManager(vi.fn(), { runner });
    let stdout = "";
    try {
      await exerciseSummary("project-1", { shell: manager.handlers });
      expect(run).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(stdout).toBe("");
      const invocation = buildCliInvocation("claude", process.execPath, {
        model: "sample-model",
        prompt: "PROCESS-SAMPLE input",
      });
      const spec = {
        ...invocation,
        args: ["-e", ECHO, "--", ...invocation.args],
      };
      if (method === "run") {
        const result = await runner.run(spec, {
          timeoutMs: 15_000,
          maxOutputBytes: 64 * 1024,
        });
        expect(result.exitCode).toBe(0);
        stdout = result.stdout;
      } else {
        const child = runner.start(spec);
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
          stdout += chunk;
        });
        expect((await child.completion).exitCode).toBe(0);
      }
      expect(method === "run" ? run : start).toHaveBeenCalledOnce();
      const echo = JSON.parse(stdout);
      const text =
        channel === "arguments" ? JSON.stringify(echo.argv) : echo.stdin;
      expect(text).toContain(
        channel === "arguments" ? "sample-model" : "PROCESS-SAMPLE",
      );
      expect(summaryTraces(text, COUNTS)).toEqual([]);
    } finally {
      manager.disposeAll();
    }
  },
  20_000,
);

test("keeps the summary out of the app-server stdin", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "grim-process-"));
  const sourceCodexHomeDir = path.join(root, "source");
  await mkdir(sourceCodexHomeDir);
  await writeFile(path.join(sourceCodexHomeDir, "auth.json"), "{}");
  const home = { chatLaunchBaseDir: root, sourceCodexHomeDir };
  const lines: string[] = [];
  const fixture = fileURLToPath(
    new URL("../test-fixtures/fake-codex-app-server.mjs", import.meta.url),
  );
  const spawnServer = vi.fn(() => {
    const child = spawn(process.execPath, [fixture], {
      cwd: root,
      env: {},
      stdio: "pipe",
    });
    const write = child.stdin.write.bind(child.stdin);
    vi.spyOn(child.stdin, "write").mockImplementation((...args) => {
      lines.push(String(args[0]));
      return write(...args);
    });
    return child;
  });
  const manager = createCodexAppServerManager({
    ...home,
    createProcess: () =>
      new CodexAppServerProcess({
        ...home,
        codexHomeDir: path.join(root, "isolated"),
        runner: {
          run: async () => ({
            exitCode: 0,
            signal: null,
            stdout: "apps stable true",
            stderr: "",
          }),
          start: vi.fn(),
          disposeAll: vi.fn(),
          quiesceForProfileEgress: vi.fn(async () => {}),
        },
        resolveExecutable: async () => process.execPath,
        realPath: async (candidate) => candidate,
        isFile: async () => true,
        hashFile: async () => "sha256",
        authorizeExecutable: async () => true,
        spawn: spawnServer as never,
      }),
    getWorkspacePath: async () => root,
    threadBindings: {
      get: async () => null,
      upsert: vi.fn(),
      advanceHistoryRevision: vi.fn(),
      delete: vi.fn(),
    },
  });
  try {
    await exerciseSummary("project-1", { shell: manager.handlers });
    expect(spawnServer).not.toHaveBeenCalled();
    expect(lines).toHaveLength(0);
    const result = await dispatchInvoke(
      "codex_app_start_turn",
      {
        projectId: "project-1",
        sessionId: "s1",
        expectedWorkspacePath: root,
        grimodexTurnId: "g1",
        clientUserMessageId: "user-1",
        contextPacket: "context",
        historyRevision: "r1",
        userMessage: "PROCESS-SAMPLE turn",
      },
      { backend: null, shell: manager.handlers },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: "started",
        codexTurnId: expect.stringMatching(/^fake-turn-/u),
      },
    });
    expect(spawnServer).toHaveBeenCalledOnce();
    expect(lines.find((line) => line.includes("turn/start"))).toContain(
      "PROCESS-SAMPLE",
    );
    expect(summaryTraces(lines.join("\n"), COUNTS)).toEqual([]);
  } finally {
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
