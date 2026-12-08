import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

let root: string | undefined;
let backend: NapiBackendLike | undefined;
let projectId: string;
let route: (cmd: string, args: Record<string, unknown>) => Promise<Envelope>;
const sessionId = "reference-feed-pipeline";

beforeAll(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-reference-feed-"));
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  backend = new NativeBackend(appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");

  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(
    backend,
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
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  route = (cmd, args) => handler(event, cmd, args);
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  projectId = seeded.projectId;
});

afterAll(async () => {
  try {
    if (backend) {
      const wire = await backend.shutdownWorkspaceLifecycle!();
      expect(JSON.parse(wire).status).toBe("closed");
    }
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(envelope.error);
  return envelope.value as T;
}

async function write<T>(cmd: string, payload: Record<string, unknown>) {
  const requestId = randomUUID();
  return ok<T>(
    await route(cmd, {
      payload: {
        projectId,
        sessionId,
        requestId,
        eventUid: requestId,
        origin: "human",
        ...payload,
      },
    }),
  );
}

async function row<T>(sql: string, id: string): Promise<T> {
  const result = ok<{ rows: T[] }>(
    await route("db_execute", { sql, params: [id], method: "all" }),
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

function doc(text: string): string {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

async function createScene(id: string, sortOrder: string) {
  await write("tree_node_create", {
    id,
    nodeType: "scene",
    title: "Original scene",
    sortOrder,
    content: doc("Original body"),
    canonicalPayload: { parentId: null, sortOrder, title: "Original scene" },
  });
}

async function patchScene(
  nodeId: string,
  baseVersion: number,
  patch: Record<string, unknown>,
) {
  await write("tree_node_patch", {
    nodeId,
    patch,
    baseVersion,
    bumpVersion: true,
    updatedAt: new Date().toISOString(),
    canonicalPayload: { fields: Object.keys(patch), after: patch },
  });
}

describe("deleting references through the real router and Native addon", () => {
  it("saves the editor body and title after deleting the POV character", async () => {
    const sceneId = randomUUID();
    const entryId = randomUUID();
    await createScene(sceneId, "z1");
    await write("codex_create", {
      entryId,
      typeSlug: "character",
      name: "POV character",
      surface: "manual",
      authorshipSpans: [],
      canonicalPayload: {
        type: "character",
        name: "POV character",
        parentId: null,
      },
    });
    const scene = () =>
      row<{
        version: number;
        updated_at: string;
        pov_character_id: string | null;
        title: string;
        content: string;
      }>(
        "SELECT version, updated_at, pov_character_id, title, content FROM tree_nodes WHERE id = ?",
        sceneId,
      );
    await patchScene(sceneId, (await scene()).version, {
      povCharacterId: entryId,
    });
    const before = await scene();
    expect(before.pov_character_id).toBe(entryId);
    const codex = await row<{ version: number }>(
      "SELECT version FROM codex_entries WHERE id = ?",
      entryId,
    );
    await write("codex_delete", {
      entryId,
      surface: "manual",
      baseVersion: codex.version,
      canonicalPayload: { name: "POV character", type: "character" },
    });
    expect(await scene()).toEqual({ ...before, pov_character_id: null });

    const body = "Body after deleting the POV character";
    const contentJson = doc(body);
    const saved = await write<{ contentVersion: number }>(
      "save_scene_body_bundle",
      {
        sceneId,
        contentJson,
        charCount: body.length,
        docContentSize: body.length + 2,
        unplacedBeatsDoc: "[]",
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        authorshipSpans: [],
        foreshadowSetups: [],
        foreshadowPayoffs: [],
        foreshadowBaseVersions: {},
        annotationAnchors: [],
        beatMentions: [],
        beatPovOverrides: [],
        includeSidecars: true,
        baseVersion: before.version,
        updatedAt: new Date().toISOString(),
      },
    );
    await patchScene(sceneId, saved.contentVersion, { title: "Edited scene" });
    expect(await scene()).toMatchObject({
      content: contentJson,
      title: "Edited scene",
      pov_character_id: null,
    });
  });

  it("edits a snippet after deleting its scene", async () => {
    const sceneId = randomUUID();
    const snippetId = randomUUID();
    await createScene(sceneId, "z2");
    await write("snippet_create", {
      snippetId,
      sceneId,
      title: "Original snippet",
      content: doc("Snippet"),
      contentSource: "human",
      canonicalPayload: { title: "Original snippet", sceneId },
    });
    const snippet = () =>
      row<{ version: number; scene_id: string | null; title: string }>(
        "SELECT version, scene_id, title FROM snippets WHERE id = ?",
        snippetId,
      );
    const before = await snippet();
    expect(before.scene_id).toBe(sceneId);

    await write("tree_node_delete", {
      nodeId: sceneId,
      canonicalPayload: { id: sceneId },
    });
    expect(await snippet()).toEqual({ ...before, scene_id: null });
    await write("snippet_update", {
      snippetId,
      baseVersion: before.version,
      title: "Edited snippet",
      canonicalPayload: { fields: ["title"] },
    });
    expect(await snippet()).toMatchObject({
      title: "Edited snippet",
      scene_id: null,
    });
  });
});
