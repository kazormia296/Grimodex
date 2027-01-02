// 本文を開いたまま作中日時を変えた後の、本文の保存。
//
// `window.grimodex.invoke` を Main の `grim:invoke` につなぐので、画面側の
// `persistSceneBody`・`updateNode`・drizzle の読みは、そのまま Main の再検証と
// N-API を通って共有 Rust に届く。画面の側の偽の IPC では分からない 2 点を
// ここで固定する。
// - 版で拒まれた保存の error が、やり直しの条件を通る形で返る。
// - 保存した本文とビートの文字列が、そのまま列に入り、読み戻せる（土台と一致する）。
//
// 実の addon が要るので `vitest.electron-native.config.ts` だけが流す。
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { Schema } from "@tiptap/pm/model";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userData: "",
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: (name: string) =>
      name === "userData" ? mocks.userData : os.tmpdir(),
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
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRecorderSessionId: vi.fn(() => "t-session"),
  isRecorderEnabled: vi.fn(() => false),
  recordChangeEvent: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
  cancelSceneIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  cancelCodexIndex: vi.fn(),
}));

// 画面側の module は `@` の別名で読む。型は読み込んだ側で使う分だけを書く。
const load = <T>(specifier: string) =>
  import(/* @vite-ignore */ specifier) as Promise<T>;

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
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
const mounts: { disposeAll: () => Promise<void> }[] = [];

afterAll(async () => {
  // 保存の後の言及の走査を待ってから閉じる。閉じた後に走ると失敗の記録が出て、
  // 出力の語を見る外側の検査（main-pipeline-specs）が落ちる。
  const { flushQuiescenceProviderStage } = await load<{
    flushQuiescenceProviderStage: (stage: string) => Promise<void>;
  }>("@/lib/quiescenceProviders");
  await flushQuiescenceProviderStage("scoped-mutations");
  delete (globalThis as Record<string, unknown>).window;
  for (const mount of mounts) await mount.disposeAll();
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

interface Baseline {
  version: number;
  contentJson: string;
  unplacedBeatsDoc: string;
}

interface Persisted {
  contentJson: string;
  contentVersion: number;
  rebasedBaseVersion?: number;
}

interface BeatsRow {
  version: number;
  unplacedBeatsDoc: string;
  sourceUri: string | null;
  sceneIncarnationId: string;
}

interface Renderer {
  createNode: (data: Record<string, string>) => Promise<unknown>;
  deleteNode: (id: string, projectId: string) => Promise<unknown>;
  persistSceneBody: (
    id: string,
    doc: unknown,
    options: Record<string, unknown>,
  ) => Promise<Persisted>;
  saveSceneBeatsOnly: (
    id: string,
    payload: {
      projectId: string;
      baseVersion: number;
      unplacedBeatsDoc: string;
      expectedTarget: {
        liveSceneFileBacked: boolean;
        sceneIncarnationId: string;
      };
    },
  ) => Promise<{ contentVersion: number }>;
  loadSceneFull: (
    id: string,
  ) => Promise<{ content: string; unplacedBeatsDoc: string; version: number }>;
  updateNode: (id: string, patch: Record<string, unknown>) => Promise<unknown>;
}

async function openSampleScene() {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-scene-date-"));
  roots.push(root);
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  mocks.userData = appData;

  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { createExternalMountManager } = await import("./externalMount.js");
  const { getDefaultProfileDataGuard } =
    await import("./profileDataGuardDefault.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  // 監視の通知は画面へ配らない（保存の順だけを見る）。
  const mount = createExternalMountManager(() => undefined, {
    profileDataGuard: getDefaultProfileDataGuard(),
    isProfileRestricted: () => gate.restricted || gate.unavailable,
  });
  mounts.push(mount);
  registerIpcRouter(
    backend,
    mount.handlers as never,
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
  const route = (cmd: string, args: Record<string, unknown> = {}) =>
    handler(event, cmd, args);

  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  (globalThis as Record<string, unknown>).window = {
    grimodex: { invoke: route },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  const { setCurrentWorkspaceIdentity } = await load<{
    setCurrentWorkspaceIdentity: (identity: unknown) => void;
  }>("@/runtime/workspaceIdentity");
  setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });
  const { publishCurrentProjectId } = await load<{
    publishCurrentProjectId: (id: string) => void;
  }>("@/application/project/currentProjectAuthority");
  publishCurrentProjectId(seeded.projectId);

  const { rows } = ok<{ rows: Array<{ id: string }> }>(
    await route("db_execute", {
      sql: "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
      params: [seeded.projectId],
      method: "all",
    }),
  );
  const api = await load<Renderer>("@/features/tree/api");
  const body = await load<Renderer>("@/features/editor/persistSceneBody");
  return {
    sceneId: rows[0]!.id,
    projectId: seeded.projectId,
    route,
    createNode: api.createNode,
    deleteNode: api.deleteNode,
    saveSceneBeatsOnly: api.saveSceneBeatsOnly,
    updateNode: api.updateNode,
    loadSceneFull: api.loadSceneFull,
    persistSceneBody: body.persistSceneBody,
  };
}

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", toDOM: () => ["p", 0] },
    text: {},
  },
});
const body = (text: string) =>
  schema.nodeFromJSON({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

it("saveSceneBeatsOnly rejects a replaced or archived DB scene even at the same version", async () => {
  const w = await openSampleScene();
  const id = "beats-target";
  const projectId = w.projectId;
  const create = () =>
    w.createNode({
      id,
      projectId,
      nodeType: "scene",
      title: "A",
      sortOrder: "a0",
    });
  const read = async () => {
    const { rows } = ok<{ rows: BeatsRow[] }>(
      await w.route("db_execute", {
        sql: `SELECT t.version, t.unplaced_beats_doc AS unplacedBeatsDoc,
                     t.source_uri AS sourceUri, b.scene_incarnation_id AS sceneIncarnationId
                FROM tree_nodes t JOIN narrative_scene_scope_bindings b
                  ON b.project_id = t.project_id AND b.scene_id = t.id
               WHERE t.project_id = ? AND t.id = ? AND t.node_type = 'scene'`,
        params: [projectId, id],
        method: "all",
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sourceUri).toBeNull();
    expect(rows[0]!.sceneIncarnationId).toBeTruthy();
    return rows[0]!;
  };
  const save = (from: BeatsRow, unplacedBeatsDoc: string) =>
    w.saveSceneBeatsOnly(id, {
      projectId,
      baseVersion: from.version,
      unplacedBeatsDoc,
      expectedTarget: {
        liveSceneFileBacked: false,
        sceneIncarnationId: from.sceneIncarnationId,
      },
    });

  await create();
  const original = await read();
  await w.deleteNode(id, projectId);
  await create();
  const current = await read();
  expect(current.version).toBe(original.version);
  expect(current.sceneIncarnationId).not.toBe(original.sceneIncarnationId);
  const beats = JSON.stringify([
    ...JSON.parse(current.unplacedBeatsDoc),
    { id: "x", content: [{ text: "x" }] },
  ]);
  await expect(save(original, beats)).rejects.toThrow(
    /^TREE_NODE_VERSION_MISMATCH:/,
  );
  expect(await read()).toEqual(current);
  await expect(save(current, beats)).resolves.toMatchObject({
    contentVersion: current.version + 1,
  });
  const saved = await read();
  expect(saved.unplacedBeatsDoc).toBe(beats);
  await w.updateNode(id, { archivedAt: "2026-12-13T00:00:00Z" });
  expect((await read()).version).toBe(saved.version);
  await expect(save(saved, "[]")).rejects.toThrow(
    /^TREE_NODE_VERSION_MISMATCH:/,
  );
  expect(await read()).toEqual(saved);
});

describe("saving a scene body after a date change (real Main and N-API)", () => {
  it("retries once only while the body and beats are what the screen last saw", async () => {
    const w = await openSampleScene();
    const read = () => w.loadSceneFull(w.sceneId);
    const baselineOf = async (): Promise<Baseline> => {
      const row = await read();
      return {
        version: row.version,
        contentJson: row.content,
        unplacedBeatsDoc: row.unplacedBeatsDoc,
      };
    };
    const changeDate = (day: number) =>
      // 見本の場面が持つ分や終わりが残ると、日の粒度と合わないので外す。
      w.updateNode(w.sceneId, {
        chronicleStartTime: day,
        chronicleStartMinute: null,
        chronicleStartGranularity: "day",
        chronicleEndTime: null,
        chronicleEndMinute: null,
        chronicleEndGranularity: "none",
      });
    const save = (text: string, from: Baseline, baseline?: Baseline) =>
      w.persistSceneBody(w.sceneId, body(text), {
        baseVersion: from.version,
        ...(baseline && { sceneBodyBaseline: baseline }),
        unplacedBeatsDoc: from.unplacedBeatsDoc,
        writer: "editor-autosave",
      });

    // この会期でまだ保存していない場面を開いた時の土台。
    const opened = await baselineOf();
    await changeDate(101);
    expect((await read()).version).toBe(opened.version + 1);

    // 土台を渡さない保存は、今までどおり版で拒まれる（直す前の形）。
    await expect(save("no baseline", opened)).rejects.toThrow(/conflict/);
    expect((await read()).content).toBe(opened.contentJson);

    // 土台を渡すと、読んだ版で 1 回だけ保存し直す。
    const first = await save("first", opened, opened);
    expect(first.rebasedBaseVersion).toBe(opened.version + 1);
    expect(first.contentVersion).toBe(opened.version + 2);
    const afterFirst = await read();
    expect(afterFirst.content).toBe(first.contentJson);
    expect(afterFirst.unplacedBeatsDoc).toBe(opened.unplacedBeatsDoc);

    // 自分の保存の後の土台（送った文字列と返った版）でも通る。
    const saved: Baseline = {
      version: first.contentVersion,
      contentJson: first.contentJson,
      unplacedBeatsDoc: opened.unplacedBeatsDoc,
    };
    await changeDate(102);
    const second = await save("second", saved, saved);
    expect(second.rebasedBaseVersion).toBe(saved.version + 1);
    expect((await read()).content).toBe(second.contentJson);

    // 別の書き手が本文を変えた後は、古い土台の画面は通らない。
    const stale = await baselineOf();
    const outside = await save("outside", stale);
    await changeDate(103);
    await expect(save("stale screen", stale, stale)).rejects.toThrow(
      /conflict/,
    );
    expect((await read()).content).toBe(outside.contentJson);
  });
});

describe("saving a scene linked to an external file (real Main and N-API)", () => {
  it("writes the file only after the body is saved at the current version", async () => {
    const w = await openSampleScene();
    const folder = mkdtempSync(path.join(os.tmpdir(), "grimodex-linked-"));
    roots.push(folder);
    const external = realpathSync(folder);
    const file = path.join(external, "scene.md");
    writeFileSync(file, "opened\n");
    ok(
      await w.route("external_mount_register", {
        rootId: "linked",
        path: external,
        label: "novel",
      }),
    );
    const sourceUri = "external-root://linked/scene.md";
    await w.updateNode(w.sceneId, { sourceUri });
    const { useTreeStore } = await load<{
      useTreeStore: {
        getState: () => object;
        setState: (state: object) => void;
      };
    }>("@/features/tree/treeStore");
    const { rememberDiskContent } = await load<{
      rememberDiskContent: (id: string, uri: string, text: string) => void;
    }>("@/features/external-mount/diskContentBaseline");
    const { useExternalRootStore } = await load<{
      useExternalRootStore: {
        getState: () => { conflicts: { incomingContent: string }[] };
      };
    }>("@/features/external-mount/externalRootStore");
    const writeBack = await load<{
      hasPendingWriteBack: (id: string) => boolean;
      flushAllWriteBacksStrict: () => Promise<void>;
      _resetWriteBackTimers: () => void;
    }>("@/features/external-mount/writeBack");
    const before = useTreeStore.getState();
    useTreeStore.setState({
      projectId: w.projectId,
      nodes: [
        {
          id: w.sceneId,
          projectId: w.projectId,
          nodeType: "scene",
          title: "scene",
          sourceUri,
        },
      ],
    });
    rememberDiskContent(w.sceneId, sourceUri, "opened\n");
    const read = () => w.loadSceneFull(w.sceneId);
    const save = (text: string, from: { version: number }) =>
      w.persistSceneBody(w.sceneId, body(text), {
        baseVersion: from.version,
        unplacedBeatsDoc: "[]",
        writer: "editor-autosave",
      });
    try {
      const opened = await read();
      await save("saved elsewhere", opened);
      await writeBack.flushAllWriteBacksStrict();
      expect(readFileSync(file, "utf8").trim()).toBe("saved elsewhere");

      const current = await read();
      await expect(save("draft", opened)).rejects.toThrow(
        /scene content conflict/,
      );
      expect(await read()).toEqual(current);
      expect(writeBack.hasPendingWriteBack(w.sceneId)).toBe(false);
      expect(readFileSync(file, "utf8").trim()).toBe("saved elsewhere");

      writeFileSync(file, "changed outside\n");
      const saved = await save("draft", current);
      expect((await read()).content).toBe(saved.contentJson);
      await expect(writeBack.flushAllWriteBacksStrict()).rejects.toThrow();
      expect(readFileSync(file, "utf8")).toBe("changed outside\n");
      expect(useExternalRootStore.getState().conflicts).toMatchObject([
        { sceneId: w.sceneId, incomingContent: "changed outside\n" },
      ]);
    } finally {
      writeBack._resetWriteBackTimers();
      useTreeStore.setState(before);
    }
  });
});
