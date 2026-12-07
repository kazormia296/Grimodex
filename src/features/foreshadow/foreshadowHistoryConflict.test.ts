// @vitest-environment happy-dom
/**
 * 伏線の取り消し／やり直しが版の不一致で止まった時、履歴の全部を消さずに、
 * その段だけを外す。同じ伏線の、それより前に積んだ段は書かない。
 *
 * 模擬の DB の版の照合は Rust（grimodex-db の foreshadow.rs）の拒否の符号を写す。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import type { ForeshadowRow } from "./types";

const h = vi.hoisted(() => {
  const state = {
    rows: new Map<string, ForeshadowRow>(),
    seq: 0,
    /** 次の本文の保存を、この文で失敗させる。 */
    sceneSaveError: null as string | null,
  };
  const require_ = (id: string, baseVersion: number) => {
    const row = state.rows.get(id);
    if (!row || row.version !== baseVersion) {
      throw new Error(
        `FORESHADOW_VERSION_MISMATCH: expected version ${baseVersion}, found ${row?.version}`,
      );
    }
    return row;
  };
  const bump = (id: string, patch: Partial<ForeshadowRow> = {}) => {
    const row = state.rows.get(id)!;
    const next = { ...row, ...patch, version: row.version + 1 };
    state.rows.set(id, next);
    return { ...next };
  };
  return {
    state,
    bump,
    updateForeshadow: vi.fn(
      async (
        id: string,
        patch: Partial<ForeshadowRow>,
        baseVersion: number,
      ) => {
        require_(id, baseVersion);
        const next = bump(id, patch);
        state.seq++;
        return attachNativeMutationMetadata(next, {
          maintenanceTransactionId: `tx-${state.seq}`,
          undoJournalId: `uj-${state.seq}`,
        });
      },
    ),
    createForeshadowSetup: vi.fn(
      async (setup: { foreshadowId: string }, baseVersion: number) => {
        require_(setup.foreshadowId, baseVersion);
        return { foreshadow: bump(setup.foreshadowId) };
      },
    ),
    deleteSetup: vi.fn(async (_setupId: string, baseVersion: number) => {
      require_("f-1", baseVersion);
      return bump("f-1");
    }),
    saveSceneContent: vi.fn(async () => {
      const message = state.sceneSaveError;
      state.sceneSaveError = null;
      if (message) throw new Error(message);
      return {};
    }),
    editor: {
      state: { selection: { from: 1 }, doc: {} },
      getJSON: () => ({ type: "doc", content: [] }),
      commands: { setContent: () => true },
      chain: () => {
        const chain: Record<string, () => unknown> = {};
        for (const name of [
          "command",
          "insertContentAt",
          "setTextSelection",
          "setMark",
        ]) {
          chain[name] = () => chain;
        }
        chain.run = () => true;
        return chain;
      },
    },
  };
});

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  updateForeshadow: h.updateForeshadow,
  createForeshadowSetup: h.createForeshadowSetup,
  deleteSetup: h.deleteSetup,
  listForeshadowsWithLabels: vi.fn(async () => ({
    items: [...h.state.rows.values()].map((row) => ({
      ...row,
      label: "planned" as const,
      setupCount: 0,
    })),
    sceneInfoBySceneId: {},
  })),
  listSetups: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/features/trash-bin/captureHooks", () => ({
  captureForeshadowDeletion: vi.fn(),
  cancelPendingTrash: vi.fn(),
}));
vi.mock("./saveAnchors", () => ({
  unsetForeshadowPayoffMarksByForeshadowIds: vi.fn(),
  saveForeshadowAnchors: vi.fn().mockResolvedValue(undefined),
  refreshForeshadowPayoffMarkVersions: vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({
  saveSceneContent: h.saveSceneContent,
  loadSceneContents: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock("@/features/editor/editorProjection", () => ({
  getActiveEditor: () => h.editor,
}));
vi.mock("@/features/tree/treeProjection", () => ({
  getActiveTreeSceneId: () => "scene-1",
  listTreeNodes: () => [],
  listTreeSceneSummaries: () => [],
}));
vi.mock(
  "@/application/project/currentProjectAuthority",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/project/currentProjectAuthority")
    >()),
    getCurrentProjectId: () => "p-1",
  }),
);
vi.mock("@/features/concurrency/mutationAuthority", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/concurrency/mutationAuthority")
  >()),
  captureWorkspaceWriteScope: () => ({}),
}));
vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import {
  publishAuthoritativeForeshadowRows,
  useForeshadowStore,
} from "./foreshadowStore";

const P = "p-1";
const F = "f-1";
const G = "f-2";

function seed(id: string): ForeshadowRow {
  return {
    id,
    projectId: P,
    title: "T0",
    intent: null,
    notes: null,
    payoffSceneId: null,
    payoffFromPos: null,
    payoffToPos: null,
    payoffConfirmed: false,
    abandoned: false,
    secret: false,
    loadBearing: null,
    version: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

const history = () => useGlobalHistoryStore.getState();
const store = () => useForeshadowStore.getState();
const row = (id = F) => h.state.rows.get(id)!;
/** 履歴にも画面にも載らない外の書込み（MCP／別の窓）。 */
const externalWrite = (patch: Partial<ForeshadowRow>, id = F) =>
  h.bump(id, patch);
const reload = () => store().load(P, { propagateError: true });
const writeCount = () =>
  h.updateForeshadow.mock.calls.length +
  h.createForeshadowSetup.mock.calls.length +
  h.deleteSetup.mock.calls.length;

/** この件に関係のない、先に積まれている段。 */
function pushUnrelated(): void {
  history().push({
    kind: "snippets",
    label: "unrelated",
    undo: async () => {},
    redo: async () => {},
  });
}

function candidate(kind: "designated_existing" | "inserted_new") {
  return {
    kind,
    sceneId: "scene-1",
    fromPosHint: 1,
    toPosHint: 3,
    suggestedText: "予兆",
    predictedStrength: "subtle",
    rationale: "r",
  };
}

async function adopt(kind: "designated_existing" | "inserted_new") {
  useForeshadowStore.setState({
    proposeResults: { [F]: [candidate(kind)] },
  } as never);
  if (kind === "inserted_new") await store().adoptInsertedNewSetup(F, 0);
  else await store().adoptProposedSetup(F, 0);
}

describe("伏線の履歴が版の不一致で止まった時", () => {
  beforeEach(async () => {
    store().resetForProject();
    history().clear();
    h.state.rows = new Map([
      [F, seed(F)],
      [G, seed(G)],
    ]);
    h.state.seq = 0;
    h.state.sceneSaveError = null;
    vi.clearAllMocks();
    await reload();
  });

  it("取り消しは、その段だけを外し、前の段を残す", async () => {
    pushUnrelated();
    await store().update(F, { title: "T1" }, P);
    externalWrite({ title: "外" });

    await expect(history().undo()).resolves.toBeUndefined();

    expect(history().past.map((c) => c.label)).toEqual(["unrelated"]);
    expect(history().future).toEqual([]);
    expect(row().title).toBe("外");
  });

  it("やり直しも、その段だけを外す", async () => {
    await store().update(F, { title: "T1" }, P);
    await history().undo();
    externalWrite({ title: "外" });

    await expect(history().redo()).resolves.toBeUndefined();

    expect(history().future).toEqual([]);
    expect(row().title).toBe("外");
  });

  it("同じ伏線の前の段は、版が画面で追いついた後でも書かない（採用の段を挟む）", async () => {
    pushUnrelated();
    await store().update(F, { title: "T1" }, P);
    await adopt("designated_existing");
    await store().update(F, { notes: "N1" }, P);
    externalWrite({ title: "外" });
    await reload();

    await history().undo(); // メモの更新：版が合わない
    const writes = writeCount();
    await history().undo(); // 採用：読み込み済みの版なら通ってしまう段
    await history().undo(); // 題の更新

    expect(writeCount()).toBe(writes);
    expect(row().title).toBe("外");
    expect(history().past.map((c) => c.label)).toEqual(["unrelated"]);
  });

  it("本文の保存などが版の表を進めた後でも、前の段は書かない", async () => {
    await store().update(F, { title: "T1" }, P);
    await store().update(F, { notes: "N1" }, P);
    externalWrite({ title: "外" });

    await history().undo();
    publishAuthoritativeForeshadowRows([{ ...row() }]);
    const writes = writeCount();
    await history().undo();

    expect(writeCount()).toBe(writes);
    expect(row().title).toBe("外");
    expect(history().past).toEqual([]);
  });

  it("不一致の後に積んだ段と、別の伏線の段は戻せる", async () => {
    await store().update(G, { title: "G1" }, P);
    await store().update(F, { title: "T1" }, P);
    externalWrite({ title: "外" });
    await history().undo();
    await reload();
    await store().update(F, { title: "T2" }, P);

    await history().undo();
    expect(row().title).toBe("外");
    await history().undo();
    expect(row(G).title).toBe("T0");
  });

  it("版の不一致でない失敗は、今までどおり", async () => {
    pushUnrelated();
    await store().update(F, { title: "T1" }, P);
    h.updateForeshadow.mockRejectedValueOnce(new Error("disk full"));

    await expect(history().undo()).rejects.toThrow("disk full");

    expect(history().past).toEqual([]);
  });

  it("最初の書込みの後の本文の保存が不一致で止まった時は、今までどおり知らせる", async () => {
    pushUnrelated();
    await adopt("inserted_new");
    h.state.sceneSaveError =
      "FORESHADOW_VERSION_MISMATCH: expected version 1, found 2";

    await expect(history().undo()).rejects.toThrow(
      "FORESHADOW_VERSION_MISMATCH",
    );

    expect(h.deleteSetup).toHaveBeenCalledTimes(1);
    expect(history().past).toEqual([]);
  });
});
