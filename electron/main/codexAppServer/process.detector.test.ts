import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const temporaryRoots: string[] = [];

async function temporaryHomeOptions() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-codex-detector-"),
  );
  temporaryRoots.push(root);
  const sourceCodexHomeDir = path.join(root, "source-codex-home");
  await mkdir(sourceCodexHomeDir);
  await writeFile(path.join(sourceCodexHomeDir, "auth.json"), "{}");
  return {
    chatLaunchBaseDir: root,
    codexHomeDir: path.join(root, "isolated-codex-home"),
    sourceCodexHomeDir,
  };
}

const mocks = vi.hoisted(() => ({
  createNodeCliProcessRunner: vi.fn(),
  detectCliBinaryMain: vi.fn(),
}));

vi.mock("../cliAi.js", async () => {
  const actual =
    await vi.importActual<typeof import("../cliAi.js")>("../cliAi.js");
  return {
    ...actual,
    createNodeCliProcessRunner: mocks.createNodeCliProcessRunner,
    detectCliBinaryMain: mocks.detectCliBinaryMain,
  };
});

function createRunner(quiesceForProfileEgress: () => Promise<void>) {
  return {
    disposeAll: vi.fn(),
    quiesceForProfileEgress: vi.fn(quiesceForProfileEgress),
  };
}

describe("Codex default executable detector lifecycle", () => {
  afterEach(async () => {
    vi.clearAllMocks();
    mocks.createNodeCliProcessRunner.mockReset();
    await Promise.all(
      temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })),
    );
  });

  it("注入した runner は最初の検出で使い切り、再起動では新しい runner を作る", async () => {
    const injected = {
      ...createRunner(async () => {}),
      run: vi.fn(),
      start: vi.fn(),
    };
    const features = {
      ...createRunner(async () => {}),
      run: vi.fn(async () => ({
        exitCode: 0,
        stdout: "view_image stable true",
      })),
    };
    const restartedDetector = {
      ...createRunner(async () => {}),
      run: vi.fn(),
      start: vi.fn(),
    };
    const restartedFeatures = {
      ...createRunner(async () => {}),
      run: vi.fn(async () => ({
        exitCode: 0,
        stdout: "view_image stable true",
      })),
    };
    mocks.createNodeCliProcessRunner
      .mockReturnValueOnce(features)
      .mockReturnValueOnce(restartedDetector)
      .mockReturnValueOnce(restartedFeatures);
    mocks.detectCliBinaryMain.mockResolvedValue("/opt/codex");
    const spawn = vi.fn(() => {
      throw new Error("test spawn");
    });
    const { CodexAppServerProcess } = await import("./process.js");
    const server = new CodexAppServerProcess({
      ...(await temporaryHomeOptions()),
      runner: injected,
      realPath: async (candidate) => candidate,
      isFile: async () => true,
      hashFile: async () => "sha256",
      authorizeExecutable: async () => true,
      spawn: spawn as never,
    });
    await expect(server.start()).rejects.toThrow("test spawn");
    await expect(server.start()).rejects.toThrow("test spawn");
    expect(mocks.detectCliBinaryMain).toHaveBeenNthCalledWith(
      1,
      "codex",
      expect.objectContaining({ runner: injected }),
    );
    expect(mocks.detectCliBinaryMain).toHaveBeenNthCalledWith(
      2,
      "codex",
      expect.objectContaining({ runner: restartedDetector }),
    );
    expect(injected.disposeAll).toHaveBeenCalledOnce();
    expect(restartedDetector.disposeAll).toHaveBeenCalledOnce();
    expect(features.run).toHaveBeenCalledOnce();
    expect(restartedFeatures.run).toHaveBeenCalledOnce();
    expect(mocks.createNodeCliProcessRunner).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    "検出の後は一覧用の runner を使う (検出用の指定: %s)",
    async (supplied) => {
      const detector = {
        ...createRunner(async () => {}),
        run: vi.fn(),
        start: vi.fn(),
      };
      const features = {
        ...createRunner(async () => {}),
        run: vi.fn(async () => ({
          exitCode: 0,
          stdout: "view_image stable true",
        })),
      };
      if (!supplied)
        mocks.createNodeCliProcessRunner.mockReturnValueOnce(detector);
      mocks.createNodeCliProcessRunner.mockReturnValueOnce(features);
      mocks.detectCliBinaryMain.mockResolvedValue("/opt/codex");
      const spawn = vi.fn(() => {
        throw new Error("test spawn");
      });
      const { CodexAppServerProcess } = await import("./process.js");
      const server = new CodexAppServerProcess({
        ...(await temporaryHomeOptions()),
        runner: supplied ? detector : undefined,
        realPath: async (candidate) => candidate,
        isFile: async () => true,
        hashFile: async () => "sha256",
        authorizeExecutable: async () => true,
        spawn: spawn as never,
      });
      await expect(server.start()).rejects.toThrow("test spawn");
      expect(mocks.detectCliBinaryMain).toHaveBeenCalledWith(
        "codex",
        expect.objectContaining({ runner: detector }),
      );
      expect(detector.disposeAll).toHaveBeenCalledOnce();
      expect(detector.quiesceForProfileEgress).toHaveBeenCalledOnce();
      expect(detector.run).not.toHaveBeenCalled();
      expect(features.run).toHaveBeenCalledOnce();
      expect(features.disposeAll).toHaveBeenCalledOnce();
      expect(features.quiesceForProfileEgress).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledWith(
        "/opt/codex",
        [
          "app-server",
          "--strict-config",
          "--disable",
          "view_image",
          "--listen",
          "stdio://",
        ],
        expect.anything(),
      );
    },
  );

  it("一覧取得後の終了確認にも期限を設ける", async () => {
    const runner = {
      ...createRunner(() => new Promise<void>(() => {})),
      run: vi.fn().mockRejectedValue(new Error("timed out")),
      start: vi.fn(),
    };
    const spawn = vi.fn();
    const { CodexAppServerProcess, CodexAppServerTerminationUnconfirmedError } =
      await import("./process.js");
    const server = new CodexAppServerProcess({
      ...(await temporaryHomeOptions()),
      resolveExecutable: async () => "/opt/codex",
      realPath: async (candidate) => candidate,
      isFile: async () => true,
      hashFile: async () => "sha256",
      authorizeExecutable: async () => true,
      forceKillAfterMs: 1,
      runner,
      spawn: spawn as never,
    });
    await expect(server.start()).rejects.toBeInstanceOf(
      CodexAppServerTerminationUnconfirmedError,
    );
    expect(runner.disposeAll).toHaveBeenCalledOnce();
    expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("waits for the detector runner child close after an early rejection", async () => {
    let resolveChildClose!: () => void;
    const childClosed = new Promise<void>((resolve) => {
      resolveChildClose = resolve;
    });
    const runner = createRunner(() => childClosed);
    mocks.createNodeCliProcessRunner.mockReturnValue(runner);
    mocks.detectCliBinaryMain.mockRejectedValue(
      new Error("detector probe failed"),
    );

    const { CodexAppServerProcess } = await import("./process.js");
    const process = new CodexAppServerProcess({
      authorizeExecutable: async () => true,
      ...(await temporaryHomeOptions()),
    });
    let settled = false;
    const starting = process.start().finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(runner.disposeAll).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    resolveChildClose();
    await expect(starting).rejects.toThrow("detector probe failed");
    expect(settled).toBe(true);
  });

  it("propagates a detector runner close-barrier failure", async () => {
    const runner = createRunner(async () => {
      throw new Error("detector child close was not observed");
    });
    mocks.createNodeCliProcessRunner.mockReturnValue(runner);
    mocks.detectCliBinaryMain.mockResolvedValue(null);

    const { CodexAppServerProcess, CodexAppServerTerminationUnconfirmedError } =
      await import("./process.js");
    const process = new CodexAppServerProcess({
      authorizeExecutable: async () => true,
      ...(await temporaryHomeOptions()),
    });

    await expect(process.start()).rejects.toBeInstanceOf(
      CodexAppServerTerminationUnconfirmedError,
    );
    expect(runner.disposeAll).toHaveBeenCalledOnce();
    expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
  });

  it("awaits the close barrier when disposeAll throws and preserves both causes", async () => {
    let rejectChildClose!: (cause: Error) => void;
    const childClose = new Promise<void>((_resolve, reject) => {
      rejectChildClose = reject;
    });
    const disposeError = new Error("detector dispose failed");
    const barrierError = new Error("detector child close was not observed");
    const runner = createRunner(() => childClose);
    runner.disposeAll.mockImplementation(() => {
      throw disposeError;
    });
    mocks.createNodeCliProcessRunner.mockReturnValue(runner);
    mocks.detectCliBinaryMain.mockResolvedValue(null);

    const { CodexAppServerProcess } = await import("./process.js");
    const process = new CodexAppServerProcess({
      authorizeExecutable: async () => true,
      ...(await temporaryHomeOptions()),
    });
    let settled = false;
    const starting = process.start().catch((cause: unknown) => {
      settled = true;
      return cause;
    });

    await vi.waitFor(() =>
      expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce(),
    );
    expect(settled).toBe(false);

    rejectChildClose(barrierError);
    const failure = await starting;
    expect(failure).toMatchObject({
      name: "CodexAppServerTerminationUnconfirmedError",
      message: "Codex CLI detector child termination was not confirmed",
    });
    expect(failure).toHaveProperty("cause");
    expect((failure as Error & { cause: unknown }).cause).toMatchObject({
      name: "AggregateError",
      errors: expect.arrayContaining([disposeError, barrierError]),
    });
  });

  it("bounds a detector barrier that never settles", async () => {
    const runner = createRunner(() => new Promise<void>(() => {}));
    mocks.createNodeCliProcessRunner.mockReturnValue(runner);
    mocks.detectCliBinaryMain.mockResolvedValue(null);

    const { CodexAppServerProcess, CodexAppServerTerminationUnconfirmedError } =
      await import("./process.js");
    const process = new CodexAppServerProcess({
      authorizeExecutable: async () => true,
      ...(await temporaryHomeOptions()),
      forceKillAfterMs: 1,
    });
    const timeout = Symbol("detector timeout");
    const result = await Promise.race([
      process.start().then(
        () => null,
        (cause: unknown) => cause,
      ),
      new Promise<typeof timeout>((resolve) => {
        setTimeout(() => resolve(timeout), 250);
      }),
    ]);

    expect(result).not.toBe(timeout);
    expect(result).toBeInstanceOf(CodexAppServerTerminationUnconfirmedError);
  });

  it("keeps a dispose failure non-typed when the close barrier succeeds", async () => {
    const disposeError = new Error("detector dispose failed");
    const runner = createRunner(async () => {});
    runner.disposeAll.mockImplementation(() => {
      throw disposeError;
    });
    mocks.createNodeCliProcessRunner.mockReturnValue(runner);
    mocks.detectCliBinaryMain.mockResolvedValue(null);

    const { CodexAppServerProcess, CodexAppServerTerminationUnconfirmedError } =
      await import("./process.js");
    const process = new CodexAppServerProcess({
      authorizeExecutable: async () => true,
      ...(await temporaryHomeOptions()),
    });

    const failure = await process.start().catch((cause: unknown) => cause);
    expect(failure).toBe(disposeError);
    expect(failure).not.toBeInstanceOf(
      CodexAppServerTerminationUnconfirmedError,
    );
    expect(runner.quiesceForProfileEgress).toHaveBeenCalledOnce();
  });
});
