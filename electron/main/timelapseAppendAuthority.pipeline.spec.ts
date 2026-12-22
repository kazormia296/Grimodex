import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
    on: vi.fn(),
  },
}));

const ROOT = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(
  path.join(ROOT, "electron", "native", "grimodex-node", "grimodex-node.node"),
) as {
  Backend: new (appData: string) => NapiBackendLike;
};
const appData = mkdtempSync(
  path.join(os.tmpdir(), "grimodex-timelapse-authority-"),
);
const backend = new NativeBackend(appData);

function unwrap<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(envelope.error);
  return envelope.value as T;
}

afterAll(async () => {
  await backend.shutdownWorkspaceLifecycle!();
  rmSync(appData, { recursive: true, force: true });
});

describe("timelapse append authority through Main IPC", () => {
  it("accepts current authority and rejects a prior instance after reopen", async () => {
    const { createProfileEgressGate } = await import("./profileEgress.js");
    const { registerEventBus } = await import("./events.js");
    const { registerIpcRouter } = await import("./ipc.js");
    const { IPC } = await import("../shared/ipcContract.js");
    const gate = await createProfileEgressGate(backend as NapiBackendLike);
    registerEventBus(backend as NapiBackendLike, undefined, gate);
    registerIpcRouter(
      backend as NapiBackendLike,
      {} as never,
      undefined,
      undefined,
      { active: false } as never,
      gate,
    );
    const handler = mocks.handlers.get(IPC.invoke) as (
      event: unknown,
      cmd: unknown,
      args: unknown,
    ) => Promise<Envelope>;
    const event = {
      sender: { id: 91, isDestroyed: () => false, once: () => undefined },
    };
    const route = (cmd: string, args: Record<string, unknown> = {}) =>
      handler(event, cmd, args);
    const workspacePath = path.join(appData, "workspace");
    expect((await route("open_workspace", { path: workspacePath })).ok).toBe(
      true,
    );
    const firstBinding = unwrap<{ authorityInstanceId: string }>(
      await route("narrative_extraction_capture_workspace_binding", {
        expectedWorkspacePath: workspacePath,
      }),
    );
    const append = (authorityInstanceId: string, eventUid: string) =>
      route("timelapse_append_batch", {
        projectId: "default-project",
        sessionId: "timelapse-session",
        expectedAuthorityInstanceId: authorityInstanceId,
        events: [
          {
            eventUid,
            sceneId: null,
            domain: "editor",
            opType: "insert",
            entityType: null,
            entityId: null,
            payload: "{}",
            timestamp: 1,
          },
        ],
      });
    expect(
      await append(firstBinding.authorityInstanceId, "append-current"),
    ).toMatchObject({ ok: true });
    expect((await route("open_workspace", { path: workspacePath })).ok).toBe(
      true,
    );
    expect(
      await append(firstBinding.authorityInstanceId, "append-stale"),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("TIMELAPSE_APPEND_AUTHORITY_CHANGED"),
    });
    const nextBinding = unwrap<{ authorityInstanceId: string }>(
      await route("narrative_extraction_capture_workspace_binding", {
        expectedWorkspacePath: workspacePath,
      }),
    );
    expect(nextBinding.authorityInstanceId).not.toBe(
      firstBinding.authorityInstanceId,
    );
    expect(
      await append(nextBinding.authorityInstanceId, "append-rebound"),
    ).toMatchObject({ ok: true });
  });
});
