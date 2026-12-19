/**
 * 項目名の surface 読みと構造健全性一覧を、制限中の実 main と Native で確認する。
 * vitest.electron-native.config.ts 専用（実 N-API addon が必要）。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  delete (globalThis as Record<string, unknown>).window;
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Route = (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;

type ProfileEgressGate = Awaited<
  ReturnType<(typeof import("./profileEgress.js"))["createProfileEgressGate"]>
>;

interface Rig {
  route: Route;
  gate: ProfileEgressGate;
  activate: () => Promise<void>;
}

async function startMain(appData: string): Promise<Rig> {
  vi.resetModules();
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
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
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  return {
    gate,
    activate: async () => {
      expect(await activateThroughMain(backend, gate)).toEqual({
        status: "activated",
      });
    },
    route: (cmd, args) => handler(event, cmd, args ?? {}),
  };
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

interface Workspace extends Rig {
  projectId: string;
}

async function openFreshWorkspace(): Promise<Workspace> {
  const root = mkdtempSync(
    path.join(os.tmpdir(), "grimodex-structure-health-name-read-"),
  );
  roots.push(root);
  const appData = path.join(root, "app-data");
  mkdirSync(appData, { recursive: true });
  const rig = await startMain(appData);
  expect(rig.gate.restricted).toBe(false);
  const seeded = ok<{ path: string; projectId: string }>(
    await rig.route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await rig.route("open_workspace", { path: seeded.path }));
  return { ...rig, projectId: seeded.projectId };
}

interface EntrySurfaceRow {
  id: string;
  name: string;
  aliases: string[];
  excludedAliases: string[];
}

interface StructureHealthList {
  findings: readonly unknown[];
  relatedComplete: boolean;
  uncheckedEntryCount: number;
  unrecordedCount: number;
  nextCursor: string | null;
}

/** Import renderer APIs through Vite's @ alias; the Electron tsc has no renderer alias. */
interface RendererModules {
  "@/features/narrative-extraction/maintenance-ui/structureHealthSurfaces": {
    readEntrySurfaceRows(projectId: string): Promise<EntrySurfaceRow[]>;
  };
  "@/lib/structureHealth": {
    readStructureHealthList(input: {
      projectId: string;
    }): Promise<StructureHealthList>;
  };
}

function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

function installRendererBridge(rig: Rig): void {
  const invoke = (cmd: string, args?: Record<string, unknown>) =>
    rig.route(cmd, args);
  (globalThis as Record<string, unknown>).window = {
    grimodex: { invoke },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
}

const NAME_READ_SESSION_ID = "structure-health-name-read-pipeline";

/**
 * Two human entries, written through the product's codex_create route (the route the renderer's
 * createCodexEntry uses). codex_entries is a protected table, so a raw db_execute INSERT is refused.
 */
async function createNameRows(route: Route, projectId: string): Promise<void> {
  const entries = [
    {
      id: "name-read-entry-alpha",
      name: "Alpha",
      aliases: ["Al"],
      excludedAliases: [] as string[],
    },
    {
      id: "name-read-entry-beta",
      name: "Beta",
      aliases: ["Alpha"],
      excludedAliases: ["Alpha"],
    },
  ];
  for (const entry of entries) {
    const requestId = randomUUID();
    ok(
      await route("codex_create", {
        payload: {
          projectId,
          sessionId: NAME_READ_SESSION_ID,
          requestId,
          eventUid: requestId,
          origin: "human",
          entryId: entry.id,
          typeSlug: "character",
          name: entry.name,
          surface: "manual",
          authorshipSpans: [],
          canonicalPayload: {
            type: "character",
            name: entry.name,
            parentId: null,
          },
          aliases: JSON.stringify(entry.aliases),
          excludedAliases: JSON.stringify(entry.excludedAliases),
        },
      }),
    );
  }
}

const compareSurfaceRows = (left: EntrySurfaceRow, right: EntrySurfaceRow) =>
  left.id.localeCompare(right.id);

describe("構造健全性の名前読み取りを実 main と Native で確認する", () => {
  it("制限中も項目の名前・別名・除外別名を読み、制限前と同じ値を返す", async () => {
    const rig = await openFreshWorkspace();
    await createNameRows(rig.route, rig.projectId);
    installRendererBridge(rig);
    const { readEntrySurfaceRows } = await renderer(
      "@/features/narrative-extraction/maintenance-ui/structureHealthSurfaces",
    );

    const unrestrictedRows = await readEntrySurfaceRows(rig.projectId);
    const expectedRows: EntrySurfaceRow[] = [
      {
        id: "name-read-entry-alpha",
        name: "Alpha",
        aliases: ["Al"],
        excludedAliases: [],
      },
      {
        id: "name-read-entry-beta",
        name: "Beta",
        aliases: ["Alpha"],
        excludedAliases: ["Alpha"],
      },
    ];
    const expectedIds = new Set(expectedRows.map((row) => row.id));
    const insertedRows = (rows: EntrySurfaceRow[]) =>
      rows.filter((row) => expectedIds.has(row.id)).sort(compareSurfaceRows);
    expect(insertedRows(unrestrictedRows)).toEqual(
      [...expectedRows].sort(compareSurfaceRows),
    );

    await rig.activate();
    expect(rig.gate.restricted).toBe(true);
    expect(rig.gate.unavailable).toBe(false);

    const restrictedRows = await readEntrySurfaceRows(rig.projectId);
    expect([...restrictedRows].sort(compareSurfaceRows)).toEqual(
      [...unrestrictedRows].sort(compareSurfaceRows),
    );
    expect(insertedRows(restrictedRows)).toEqual(
      [...expectedRows].sort(compareSurfaceRows),
    );
  });

  it("制限中も renderer wrapper から健全性一覧を読み、応答の形を持つ", async () => {
    const rig = await openFreshWorkspace();
    await rig.activate();
    expect(rig.gate.restricted).toBe(true);
    expect(rig.gate.unavailable).toBe(false);
    installRendererBridge(rig);
    const { readStructureHealthList } = await renderer("@/lib/structureHealth");

    const listing = await readStructureHealthList({ projectId: rig.projectId });
    expect(listing.findings).toEqual(expect.any(Array));
    expect(listing.relatedComplete).toEqual(expect.any(Boolean));
    expect(listing.uncheckedEntryCount).toEqual(expect.any(Number));
    expect(listing.unrecordedCount).toEqual(expect.any(Number));
    expect(listing).toHaveProperty("nextCursor");
    expect(
      listing.nextCursor === null || typeof listing.nextCursor === "string",
    ).toBe(true);
  });
});
