// @vitest-environment happy-dom
/**
 * AI の本文提案の自動反映が、未配置ビート（tree_nodes.unplaced_beats_doc）を
 * 画面の共有の置き場の値で置き換えないことを、実物の persistSceneBody を通して
 * 確かめる。偽の DB の行を 1 つ持ち、読みはその行を返し、保存の bundle は
 * その行を書き換える。timelapse の書込み順だけは偽物。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  row: {
    content: "",
    unplacedBeatsDoc: "[]",
    unplacedBeatPreview: null as string | null,
    projectId: "project-1",
    version: 3,
  },
  loadSceneFull: vi.fn(),
  loadSceneContent: vi.fn(),
  getSceneVersion: vi.fn(),
  accept: vi.fn(async () => ({})),
}));

vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/api")>()),
  loadSceneFull: h.loadSceneFull,
  loadSceneContent: h.loadSceneContent,
  getSceneVersion: h.getSceneVersion,
}));
vi.mock("@/features/timelapse/bodyWriteMode", () => ({
  runTimelapseBodyWrite: (
    _input: unknown,
    callbacks: {
      commit: (coverage: undefined) => Promise<unknown>;
      project: (committed: unknown) => Promise<unknown>;
    },
  ) => callbacks.commit(undefined).then(callbacks.project),
  runTimelapseBodyReplacement: (
    _input: unknown,
    callbacks: {
      commit: () => Promise<unknown>;
      project: (committed: unknown) => Promise<unknown>;
    },
  ) => callbacks.commit().then(callbacks.project),
}));
vi.mock("@/features/agent-writes/prose", () => ({
  agentAcceptProseStage: h.accept,
}));

import { autoApplyProseProposal } from "@/features/agent-writes/autoApplyProse";
import type { PendingProseProposal } from "@/features/agent-writes/proseStagingStore";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import {
  dirtyGatedSaveHandler,
  registerSaveHandler,
  unregisterSaveHandler,
} from "@/features/editor/editorSaveRegistry";
import {
  createEditorInstanceId,
  documentKeyForEditor,
} from "@/features/editor/document/documentKey";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useTreeStore } from "@/features/tree/treeStore";

const HELLO_DOC = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
});

function beat(id: string): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text: `${id} の本文` }],
  };
}

const beatsDoc = (...ids: string[]) => JSON.stringify(ids.map(beat));

function apply(over: Partial<PendingProseProposal> = {}) {
  return autoApplyProseProposal({
    stagingId: "stage-1",
    sceneId: "scene-1",
    text: "World",
    mode: "append",
    ...over,
  } as PendingProseProposal);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.row = {
    content: HELLO_DOC,
    unplacedBeatsDoc: beatsDoc("db-beat"),
    unplacedBeatPreview: JSON.stringify(["db-beat の本文"]),
    projectId: "project-1",
    version: 3,
  };
  h.loadSceneFull.mockImplementation(async () => ({
    content: h.row.content,
    unplacedBeatsDoc: h.row.unplacedBeatsDoc,
    projectId: h.row.projectId,
    version: h.row.version,
  }));
  h.loadSceneContent.mockImplementation(async () => h.row.content);
  h.getSceneVersion.mockImplementation(async () => h.row.version);
  useExternalWriteStore.getState().clear();
  useUnplacedBeatsStore.getState().resetForProject();
  useTreeStore.setState({
    projectId: "project-1",
    nodes: [
      {
        id: "scene-1",
        projectId: "project-1",
        nodeType: "scene",
        sourceUri: null,
        title: "s",
        version: 3,
      } as never,
    ],
    nodePreviews: {},
  });
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (command === "save_scene_body_bundle") {
        const payload = args!.payload as {
          contentJson: string;
          unplacedBeatsDoc: string;
          unplacedBeatPreview: string | null;
          updatedAt: string;
        };
        h.row.content = payload.contentJson;
        h.row.unplacedBeatsDoc = payload.unplacedBeatsDoc;
        h.row.unplacedBeatPreview = payload.unplacedBeatPreview;
        h.row.version += 1;
        return {
          ok: true,
          value: {
            placedBeatPreview: null,
            unplacedBeatPreview: payload.unplacedBeatPreview,
            contentVersion: h.row.version,
            contentUpdatedAt: payload.updatedAt,
            foreshadowRows: [],
            dbTransactionCount: 1,
          },
        };
      }
      if (command === "db_execute") return { ok: true, value: { rows: [] } };
      return { ok: true, value: null };
    },
  };
});

describe("自動反映は未配置ビートを DB の値のまま残す", () => {
  it("この起動で置き場に読み込んでいない場面", async () => {
    await expect(apply()).resolves.toEqual({ applied: true });

    expect(h.row.content).toContain("World");
    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat"));
    expect(h.row.unplacedBeatPreview).toBe(JSON.stringify(["db-beat の本文"]));
    expect(useTreeStore.getState().nodePreviews["scene-1"]?.unplaced).toBe(
      JSON.stringify(["db-beat の本文"]),
    );
    // 自動反映は置き場を読み込まない（書き換えない）。
    expect(useUnplacedBeatsStore.getState().sceneBeats).toEqual({});
  });

  it("版つきの提案（MCP の形）", async () => {
    await expect(apply({ baseVersion: 3 })).resolves.toEqual({ applied: true });

    expect(h.row.content).toContain("World");
    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat"));
  });

  it("版が合わない提案は何も書かずに手動の確認へ残す", async () => {
    await expect(apply({ baseVersion: 2 })).resolves.toEqual({
      applied: false,
      reason: "stale-base-version",
    });

    expect(h.accept).not.toHaveBeenCalled();
    expect(h.row.content).toBe(HELLO_DOC);
    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat"));
  });

  it("本文・未配置ビート・版は 1 回の読みで取る", async () => {
    await apply({ baseVersion: 3 });

    expect(h.loadSceneFull).toHaveBeenCalledTimes(1);
    expect(h.loadSceneContent).not.toHaveBeenCalled();
    expect(h.getSceneVersion).not.toHaveBeenCalled();
  });

  it("置き場に読み込んである場面", async () => {
    useUnplacedBeatsStore
      .getState()
      .setBeats("scene-1", [beat("db-beat")], "load");

    await expect(apply()).resolves.toEqual({ applied: true });

    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat"));
  });

  it("開いている場面の未保存の未配置ビートは、事前の保存で DB に入ってから残る", async () => {
    const key = documentKeyForEditor("scene", "scene-1");
    const instanceId = createEditorInstanceId("auto-apply-test");
    let dirty = true;
    useUnplacedBeatsStore
      .getState()
      .setBeats("scene-1", [beat("db-beat"), beat("unsaved-beat")]);
    registerSaveHandler(
      key,
      instanceId,
      dirtyGatedSaveHandler(
        () => dirty,
        async () => {
          h.row.unplacedBeatsDoc = JSON.stringify(
            useUnplacedBeatsStore.getState().getBeats("scene-1"),
          );
          h.row.version += 1;
          dirty = false;
        },
      ),
    );

    try {
      await expect(apply()).resolves.toEqual({ applied: true });
    } finally {
      unregisterSaveHandler(key, instanceId);
    }

    expect(h.row.content).toContain("World");
    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat", "unsaved-beat"));
  });

  it("「保存せず閉じる」で捨てた値が置き場に残っていても DB の値が残る", async () => {
    // 閉じた editor の保存口は無い。置き場には捨てた編集だけが残っている。
    useUnplacedBeatsStore
      .getState()
      .setBeats("scene-1", [beat("discarded-beat")]);

    await expect(apply()).resolves.toEqual({ applied: true });

    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat"));
  });

  it.each([
    ["JSON でない", "{broken"],
    ["配列でない", '{"id":"beat"}'],
    ["要素が壊れている", "[null]"],
  ])("DB の値が読めない形（%s）は、そのまま残して反映する", async (_n, raw) => {
    h.row.unplacedBeatsDoc = raw;
    useUnplacedBeatsStore
      .getState()
      .setBeats("scene-1", [beat("other-beat")], "load");

    await expect(apply()).resolves.toEqual({ applied: true });

    expect(h.row.content).toContain("World");
    expect(h.row.unplacedBeatsDoc).toBe(raw);
  });
});
