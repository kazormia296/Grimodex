/**
 * 構造健全性の一覧と詳細の読み取りを、実 main の経路と実物の Native addon で通す。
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
  if (!envelope.ok) {
    throw new Error("expected ok, got: " + envelope.error);
  }
  return envelope.value as T;
}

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

async function openFreshWorkspace(): Promise<{
  route: Route;
  projectId: string;
}> {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "grimodex-structure-health-list-"),
  );
  roots.push(dir);
  const { route } = await startMain(dir);
  return { route, projectId: await openSampleWorkspace(route) };
}

type Finding = {
  findingId: string;
  kind: string;
  subjectKind: string;
  subjectId: string | null;
  otherRuleId: string | null;
  state: string;
  version: number;
  disposition: string | null;
  snoozedUntilMs: number | null;
  relatedEntryIds: string[];
};

type HealthList = {
  lineage: string;
  uncheckedEntryCount: number;
  relatedComplete: boolean;
  unrecordedCount: number;
  findings: Finding[];
  nextCursor: string | null;
};

type HealthDetail = {
  lineage: string;
  relatedComplete: boolean;
  finding: Finding;
  history: { version: number; changeKind: string; changedAtMs: number }[];
};

/** The FindingView keys on the wire (camelCase, none skipped). */
const FINDING_KEYS = [
  "disposition",
  "findingId",
  "kind",
  "otherRuleId",
  "relatedEntryIds",
  "snoozedUntilMs",
  "state",
  "subjectId",
  "subjectKind",
  "version",
];

const SESSION_ID = "structure-health-list-pipeline";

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

describe("構造健全性の読み取り", () => {
  it("一覧と詳細の結果を実main経路で確認する", async () => {
    const { route, projectId } = await openFreshWorkspace();
    const listing = ok<HealthList>(
      await route("narrative_structure_health_list", {
        payload: { projectId, limit: 50 },
      }),
    );

    expect(Object.keys(listing).sort()).toEqual([
      "findings",
      "lineage",
      "nextCursor",
      "relatedComplete",
      "uncheckedEntryCount",
      "unrecordedCount",
    ]);
    expect(listing.lineage).toEqual(expect.any(String));
    expect(listing.uncheckedEntryCount).toEqual(expect.any(Number));
    expect(listing.relatedComplete).toEqual(expect.any(Boolean));
    expect(listing.unrecordedCount).toEqual(expect.any(Number));
    expect(Array.isArray(listing.findings)).toBe(true);

    const detail = ok<null>(
      await route("narrative_structure_health_detail", {
        payload: { projectId, findingId: "0".repeat(64) },
      }),
    );
    expect(detail).toBeNull();
  });

  it("同じ名前の人物 2 件の注意を、一覧と詳細で実main経路から確認する", async () => {
    const { route, projectId } = await openFreshWorkspace();
    await createCharacter(route, projectId, "entry-same-name-a", "同名の人物");
    await createCharacter(route, projectId, "entry-same-name-b", "同名の人物");

    const listing = ok<HealthList>(
      await route("narrative_structure_health_list", {
        payload: { projectId, limit: 50 },
      }),
    );
    const finding = listing.findings.find((item) =>
      item.relatedEntryIds.includes("entry-same-name-a"),
    );
    if (!finding) throw new Error("the same-name entries recorded no finding");
    expect(Object.keys(finding).sort()).toEqual([...FINDING_KEYS].sort());
    expect(finding.relatedEntryIds).toEqual([
      "entry-same-name-a",
      "entry-same-name-b",
    ]);

    const detail = ok<HealthDetail>(
      await route("narrative_structure_health_detail", {
        payload: { projectId, findingId: finding.findingId },
      }),
    );
    expect(Object.keys(detail).sort()).toEqual([
      "finding",
      "history",
      "lineage",
      "relatedComplete",
    ]);
    expect(detail.lineage).toEqual(expect.any(String));
    expect(detail.relatedComplete).toEqual(expect.any(Boolean));
    expect(Object.keys(detail.finding).sort()).toEqual(
      [...FINDING_KEYS].sort(),
    );
    expect(detail.finding.findingId).toBe(finding.findingId);
    expect(detail.history.length).toBeGreaterThan(0);
    for (const entry of detail.history) {
      expect(Object.keys(entry).sort()).toEqual([
        "changeKind",
        "changedAtMs",
        "version",
      ]);
    }
    expect(detail.history.map((entry) => entry.changeKind)).toContain("opened");
  });
});
