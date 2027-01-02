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
  saves: 0,
  saveFailure: null as string | null,
  proposalStatus: "proposed",
  commands: [] as string[],
  codexName: "太郎",
}));

vi.mock(
  "@/../electron/shared/readDomain/core/chronicleReaders",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/../electron/shared/readDomain/core/chronicleReaders")
    >()),
    readCodexNames: async () => ({
      rows: [{ id: "taro", name: h.codexName }],
      names: new Map([["taro", h.codexName]]),
    }),
  }),
);
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<
    typeof import("@/features/codex/context/codexHiddenFromAi")
  >()),
  resolveCodexForAi: async ({ entryIds }: { entryIds: readonly string[] }) => ({
    hidden: new Set(),
    texts: new Map(entryIds.map((id) => [id, { released: false }])),
  }),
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
  runOrdinaryTimelapseBodyReplacement: (
    _input: unknown,
    callbacks: {
      commit: () => Promise<unknown>;
      project: (committed: unknown) => Promise<unknown>;
    },
  ) => callbacks.commit().then(callbacks.project),
}));
vi.mock("@/features/foreshadow/saveAnchors", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/foreshadow/saveAnchors")
  >()),
  loadForeshadowAnchors: async () => [],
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
  h.saves = 0;
  h.saveFailure = null;
  h.proposalStatus = "proposed";
  h.commands = [];
  h.codexName = "太郎";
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
      if (
        command === "save_scene_body_bundle" ||
        command === "agent_apply_prose_stage"
      ) {
        const applies = command === "agent_apply_prose_stage";
        h.commands.push(command);
        const sent = applies
          ? (args!.payload as { body: unknown }).body
          : args!.payload;
        const payload = sent as {
          contentJson: string;
          unplacedBeatsDoc: string;
          unplacedBeatPreview: string | null;
          updatedAt: string;
          baseVersion?: number;
        };
        h.saves += 1;
        // 適用の命令は、未確定でない提案を版より先に拒み、何も書かない。
        if (applies && h.proposalStatus !== "proposed") {
          return {
            ok: false,
            error: "staging entry is not in proposed status",
          };
        }
        // Core と同じく、版の条件が合わなければ何も書かずに拒む。
        if (
          payload.baseVersion !== undefined &&
          payload.baseVersion !== h.row.version
        ) {
          return {
            ok: false,
            error: "scene content conflict or scene not found in project",
          };
        }
        if (h.saveFailure) return { ok: false, error: h.saveFailure };
        h.row.content = payload.contentJson;
        h.row.unplacedBeatsDoc = payload.unplacedBeatsDoc;
        h.row.unplacedBeatPreview = payload.unplacedBeatPreview;
        h.row.version += 1;
        if (applies) h.proposalStatus = "accepted";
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
    // 本文と確定は 1 回の命令。確定だけの命令は呼ばない。
    expect(h.commands).toEqual(["agent_apply_prose_stage"]);
    expect(h.proposalStatus).toBe("accepted");
    expect(h.accept).not.toHaveBeenCalled();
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

describe("自動反映は、読んだ版を条件に書く", () => {
  const paragraphs = (...texts: string[]) =>
    JSON.stringify({
      type: "doc",
      content: texts.map((text) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
    });
  const texts = () =>
    (
      JSON.parse(h.row.content) as {
        content: { content?: { text: string }[] }[];
      }
    ).content.map((p) => p.content?.map((t) => t.text).join("") ?? "");

  /** 読みの直後に、ほかの書き手が行を直す（`times` 回の読みまで）。 */
  function writeAfterRead(change: () => void, times = 1) {
    let left = times;
    h.loadSceneFull.mockImplementation(async () => {
      const read = {
        content: h.row.content,
        unplacedBeatsDoc: h.row.unplacedBeatsDoc,
        projectId: h.row.projectId,
        version: h.row.version,
      };
      if (left > 0) {
        left -= 1;
        change();
        h.row.version += 1;
      }
      return read;
    });
  }

  it("読みの後に足されたビートと本文を残して、当て直す", async () => {
    writeAfterRead(() => {
      h.row.unplacedBeatsDoc = beatsDoc("db-beat", "grid-beat");
      h.row.content = paragraphs("Hello", "Grid");
    });

    await expect(apply()).resolves.toEqual({ applied: true });

    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat", "grid-beat"));
    expect(texts()).toEqual(["Hello", "Grid", "World"]);
    expect(h.proposalStatus).toBe("accepted");
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.saves).toBe(2);
  });

  it("版つきの提案でも、読みの後の書込みには当て直す", async () => {
    writeAfterRead(() => {
      h.row.unplacedBeatsDoc = beatsDoc("db-beat", "grid-beat");
    });

    await expect(apply({ baseVersion: 3 })).resolves.toEqual({
      applied: true,
    });

    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("db-beat", "grid-beat"));
    expect(texts()).toEqual(["Hello", "World"]);
  });

  it("当て直す前に、開いている場面の未保存分を先に保存する", async () => {
    const key = documentKeyForEditor("scene", "scene-1");
    const instanceId = createEditorInstanceId("auto-apply-retry");
    let dirty = false;
    registerSaveHandler(
      key,
      instanceId,
      dirtyGatedSaveHandler(
        () => dirty,
        async () => {
          h.row.content = paragraphs("Hello", "typed");
          h.row.version += 1;
          dirty = false;
        },
      ),
    );
    writeAfterRead(() => {
      dirty = true;
    });

    await expect(apply()).resolves.toEqual({ applied: true });
    unregisterSaveHandler(key, instanceId);

    expect(texts()).toEqual(["Hello", "typed", "World"]);
  });

  it("錨の段落が読み直しで無くなったら、書かない", async () => {
    writeAfterRead(() => {
      h.row.content = paragraphs("Changed");
    });

    await expect(
      apply({ mode: "insert", anchorText: "Hello" }),
    ).resolves.toEqual({ applied: false, reason: "anchor-not-found" });

    expect(texts()).toEqual(["Changed"]);
    expect(h.saves).toBe(1);
  });

  it.each([
    ["言及を含む錨は、当て直しでも今の名前で探す", "太郎", true],
    ["当て直しの前に改名された項目の錨では、書かない", "次郎", false],
  ])("%s", async (_name, nextName, applied) => {
    const body = (last: string) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "mention", attrs: { id: "taro", label: "旧名" } },
              { type: "text", text: "が笑った。" },
            ],
          },
          { type: "paragraph", content: [{ type: "text", text: last }] },
        ],
      });
    h.row.content = body("Hello");
    // 名前は読みの後に引くので、1 回目の書込みが拒まれた時に改名する。
    const invoke = window.grimodex!.invoke;
    let first = true;
    window.grimodex!.invoke = (async (command: string, args: never) => {
      if (command === "agent_apply_prose_stage" && first) {
        first = false;
        h.row.content = body("Grid");
        h.row.version += 1;
        h.codexName = nextName;
      }
      return invoke(command as never, args);
    }) as typeof invoke;

    await expect(
      apply({ mode: "insert", anchorText: "@太郎が笑った" }),
    ).resolves.toEqual(
      applied
        ? { applied: true }
        : { applied: false, reason: "anchor-not-found" },
    );

    expect(texts()).toEqual(
      applied ? ["が笑った。", "World", "Grid"] : ["が笑った。", "Grid"],
    );
  });

  it("食い違いが続く時は、3 回で諦めて何も上書きしない", async () => {
    let n = 0;
    writeAfterRead(() => {
      h.row.unplacedBeatsDoc = beatsDoc(`grid-${(n += 1)}`);
    }, 99);

    await expect(apply()).rejects.toThrow(/scene content conflict/);

    expect(h.saves).toBe(3);
    expect(h.proposalStatus).toBe("proposed");
    expect(h.row.content).toBe(HELLO_DOC);
    expect(h.row.unplacedBeatsDoc).toBe(beatsDoc("grid-3"));
  });

  it("当て直しの読みの間に権限が失効したら、書かない", async () => {
    let authoritative = true;
    let reads = 0;
    writeAfterRead(() => {});
    const read = h.loadSceneFull.getMockImplementation()!;
    h.loadSceneFull.mockImplementation(async () => {
      if ((reads += 1) === 2) authoritative = false;
      return read();
    });

    await expect(
      autoApplyProseProposal(
        {
          stagingId: "stage-1",
          sceneId: "scene-1",
          text: "World",
          mode: "append",
        } as PendingProseProposal,
        () => authoritative,
      ),
    ).resolves.toEqual({ applied: false, reason: "authority-changed" });

    expect(h.saves).toBe(1);
    expect(h.row.content).toBe(HELLO_DOC);
  });

  it("当て直しの読みの間に権限が失効したら、錨が無くても失効を理由にする", async () => {
    let authoritative = true;
    writeAfterRead(() => {
      h.row.content = paragraphs("Changed");
    });
    const load = h.loadSceneFull.getMockImplementation()!;
    let reads = 0;
    h.loadSceneFull.mockImplementation(async () => {
      const read = await load();
      if ((reads += 1) === 2) authoritative = false;
      return read;
    });
    await expect(
      autoApplyProseProposal(
        {
          stagingId: "stage-1",
          sceneId: "scene-1",
          text: "World",
          mode: "insert",
          anchorText: "Hello",
        } as PendingProseProposal,
        () => authoritative,
      ),
    ).resolves.toEqual({ applied: false, reason: "authority-changed" });
    expect(texts()).toEqual(["Changed"]);
  });

  it("当て直しの前の保存が失敗したら、何も書かずに投げる", async () => {
    const key = documentKeyForEditor("scene", "scene-1");
    const instanceId = createEditorInstanceId("auto-apply-flush-failure");
    let dirty = false;
    registerSaveHandler(
      key,
      instanceId,
      dirtyGatedSaveHandler(
        () => dirty,
        async () => {
          throw new Error("flush failed");
        },
      ),
    );
    writeAfterRead(() => {
      dirty = true;
    });

    await expect(apply()).rejects.toThrow(/flush failed/);
    unregisterSaveHandler(key, instanceId);

    expect(h.saves).toBe(1);
    expect(h.row.content).toBe(HELLO_DOC);
  });

  it("版の食い違いでない失敗は、当て直さない", async () => {
    h.saveFailure = "disk I/O error";

    await expect(apply()).rejects.toThrow(/disk I\/O error/);

    expect(h.saves).toBe(1);
    expect(h.proposalStatus).toBe("proposed");
    expect(h.accept).not.toHaveBeenCalled();
  });

  it("ほかが先に確定した提案は、本文を書かず当て直さない", async () => {
    writeAfterRead(() => {
      h.proposalStatus = "accepted";
      h.row.version += 1;
    });

    await expect(apply()).resolves.toEqual({
      applied: false,
      reason: "already-finalized",
    });

    expect(h.saves).toBe(1);
    expect(h.row.content).toBe(HELLO_DOC);
  });
});
