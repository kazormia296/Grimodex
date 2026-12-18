/**
 * 構造の健全性の判断の口（narrative_structure_health_decide）を、実 main の経路で 1 回ずつ通す。
 * 実物の Native（grimodex-node の addon）、main の経路（route と契約と命令の検査）を使う。
 *
 * - 人の origin は main の経路を通り、Native の取引まで届く。存在しない注意への判断は書かずに
 *   stale を返す（結果の形は {outcome} だけ）。
 * - AI の origin は main の経路で拒まれ、契約の検査より前に止まる（ok が false）。
 *
 * 版・系譜・期限・取引の規則は Rust の試験（structure_health/tests.rs）と契約の試験で固定する。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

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
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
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

const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};

const backends: NapiBackendLike[] = [];
const roots: string[] = [];

/**
 * The workspace's auto-backup worker writes under its root until the lifecycle is shut down.
 * Deleting the root while it still writes fails with ENOTEMPTY (seen on hosted CI), so each
 * Backend is joined first, as the other pipeline specs do.
 */
afterAll(async () => {
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Route = (
  cmd: string,
  args?: Record<string, unknown>,
  senderId?: number,
) => Promise<Envelope>;

/** A fresh module graph and router on `appData`, as a Main process would start. */
async function startMain(appData: string): Promise<Route> {
  vi.resetModules();
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(
    backend,
    {} as never,
    {
      resolveApiKeyForRequest: () => "not-used-by-this-test",
      getApiKeyForRequest: () => "not-used-by-this-test",
    } as never,
    undefined,
    { active: false },
    gate,
  );
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const sender = (id: number) => ({
    sender: { id, isDestroyed: () => false, once: () => undefined },
  });
  return (cmd, args = {}, senderId = 7) => handler(sender(senderId), cmd, args);
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

/** A sample workspace opened through the real router, as the decide command needs. */
async function openSampleWorkspace(route: Route): Promise<string> {
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  return seeded.projectId;
}

function decidePayload(
  projectId: string,
  origin: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    payload: {
      origin,
      projectId,
      findingId: "0".repeat(64),
      expectedVersion: 1,
      expectedLineage: "lineage-that-no-workspace-has",
      decision: "confirm",
      ...overrides,
    },
  };
}

/** A new data folder with a sample workspace open, through the real router. */
async function openFreshWorkspace(): Promise<{
  route: Route;
  projectId: string;
}> {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "grimodex-structure-health-decide-"),
  );
  roots.push(dir);
  const route = await startMain(dir);
  return { route, projectId: await openSampleWorkspace(route) };
}

describe("structure health decision through the real main and Native", () => {
  it("a human decision reaches Native, and a finding that does not exist is stale", async () => {
    const { route, projectId } = await openFreshWorkspace();

    const response = await route(
      "narrative_structure_health_decide",
      decidePayload(projectId, "human"),
    );

    expect(ok<unknown>(response)).toEqual({ outcome: "stale" });
  });

  it("an epoch-millisecond snooze deadline reaches Native as an integer", async () => {
    const { route, projectId } = await openFreshWorkspace();

    const response = await route(
      "narrative_structure_health_decide",
      decidePayload(projectId, "human", {
        decision: "snooze",
        untilMs: Date.now() + 86_400_000,
      }),
    );

    // The lineage does not match, so the result is stale. A deadline that Native could not
    // read as an integer would make this an error instead.
    expect(ok<unknown>(response)).toEqual({ outcome: "stale" });
  });

  it("an AI origin is refused by Main's human-direct rule, before any decision is made", async () => {
    const { route, projectId } = await openFreshWorkspace();

    const response = await route(
      "narrative_structure_health_decide",
      decidePayload(projectId, "ai-apply"),
    );

    expect(response).toMatchObject({
      ok: false,
      error: expect.stringContaining("only human-direct writes are allowed"),
    });
  });
});
