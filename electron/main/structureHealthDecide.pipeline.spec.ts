/**
 * 構造の健全性の判断の口（narrative_structure_health_decide）を、実 main の経路と実物の Native
 * （grimodex-node の addon）で通す。
 *
 * - 同じ名前の Codex を 2 件作ると、保存の後の検出器が同じ表記の注意（finding）を 1 件作る。
 *   その系譜と版は、narrative_structure_health_list を addon から直接読んで得る。この一覧は IPC の
 *   命令表（NAPI_COMMANDS）に無いので、IPC の経路だけでは系譜を取れない。
 * - 期限が過去の snooze は Native の取引の検査が拒み、未来の snooze は版を 1 つ進める。
 * - 人の origin でない判断は、Main の結び付けが authorityRoute を空にし、契約の検査が
 *   「only human-direct writes are allowed」で拒む（ok が false）。Native へは届かない。
 * - 存在しない注意への判断は stale を返す（結果の形は {outcome} だけ）。
 *
 * 版・系譜・期限・取引の規則は Rust の試験（structure_health/tests.rs）と契約の試験で固定する。
 */
import { randomUUID } from "node:crypto";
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
async function startMain(
  appData: string,
): Promise<{ route: Route; native: NapiBackendLike }> {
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
  const route: Route = (cmd, args = {}, senderId = 7) =>
    handler(sender(senderId), cmd, args);
  return { route, native: backend };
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
  native: NapiBackendLike;
  projectId: string;
}> {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "grimodex-structure-health-decide-"),
  );
  roots.push(dir);
  const { route, native } = await startMain(dir);
  return { route, native, projectId: await openSampleWorkspace(route) };
}

/** A finding as the list returns it: camelCase, with no surface text. */
type ListedFinding = {
  findingId: string;
  kind: string;
  version: number;
  relatedEntryIds: string[];
};
type HealthList = { lineage: string; findings: ListedFinding[] };

/** The list is read from the addon directly, because it is not an IPC command. */
async function listFindings(
  native: NapiBackendLike,
  projectId: string,
): Promise<HealthList> {
  const listing = native as unknown as {
    narrativeStructureHealthList(payload: unknown): Promise<string>;
  };
  return JSON.parse(
    await listing.narrativeStructureHealthList({ projectId, limit: 50 }),
  ) as HealthList;
}

const SESSION_ID = "structure-health-decide-pipeline";

/** One human Codex entry, written through the real router with the canonical fields. */
async function createCharacter(
  route: Route,
  projectId: string,
  entryId: string,
  name: string,
): Promise<void> {
  const requestId = randomUUID();
  ok(
    await route("codex_create", {
      payload: {
        projectId,
        sessionId: SESSION_ID,
        requestId,
        eventUid: requestId,
        origin: "human",
        entryId,
        typeSlug: "character",
        name,
        surface: "manual",
        authorshipSpans: [],
        canonicalPayload: { type: "character", name, parentId: null },
      },
    }),
  );
}

/**
 * A sample workspace with one finding. Two Codex entries share a name, so the same-surface check
 * that runs after the save records an ambiguous-identity finding for both of them.
 */
async function openWithDuplicateFinding(): Promise<{
  route: Route;
  native: NapiBackendLike;
  projectId: string;
  lineage: string;
  finding: ListedFinding;
}> {
  const { route, native, projectId } = await openFreshWorkspace();
  await createCharacter(route, projectId, "entry-same-name-a", "同名の人物");
  await createCharacter(route, projectId, "entry-same-name-b", "同名の人物");
  const list = await listFindings(native, projectId);
  const finding = list.findings.find((item) =>
    item.relatedEntryIds.includes("entry-same-name-a"),
  );
  if (!finding) throw new Error("the same-name entries recorded no finding");
  return { route, native, projectId, lineage: list.lineage, finding };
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

  it("a snooze whose deadline has passed is refused by Native, on a real finding", async () => {
    const { route, projectId, lineage, finding } =
      await openWithDuplicateFinding();

    const response = await route(
      "narrative_structure_health_decide",
      decidePayload(projectId, "human", {
        findingId: finding.findingId,
        expectedVersion: finding.version,
        expectedLineage: lineage,
        decision: "snooze",
        untilMs: 1,
      }),
    );

    // The clock is read in Native. A deadline 1 ms after the epoch is in the past and must be
    // refused; a Native that read the clock as 0 would apply it.
    expect(response).toMatchObject({
      ok: false,
      error: expect.stringContaining("snooze deadline must be in the future"),
    });
  });

  it("an epoch-millisecond snooze deadline reaches Native as an integer and moves the version", async () => {
    const { route, projectId, lineage, finding } =
      await openWithDuplicateFinding();

    const response = await route(
      "narrative_structure_health_decide",
      decidePayload(projectId, "human", {
        findingId: finding.findingId,
        expectedVersion: finding.version,
        expectedLineage: lineage,
        decision: "snooze",
        untilMs: Date.now() + 86_400_000,
      }),
    );

    // A deadline that Native could not read as an integer would make this an error instead.
    expect(ok<unknown>(response)).toEqual({
      outcome: "applied",
      version: finding.version + 1,
    });
  });

  it("an AI origin is refused by the binder and the contract, and never reaches Native", async () => {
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
