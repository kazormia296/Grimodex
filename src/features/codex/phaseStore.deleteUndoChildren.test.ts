/**
 * 段階の削除は、付箋も連鎖して消す。取り消しとやり直しの往復で戻ることを、
 * 連鎖を持つ小さな偽の DB で確かめる。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  definitions: new Set<string>(),
  overrides: new Map<string, { definitionId: string; value: string }[]>(),
  phases: new Map<string, Record<string, unknown>>(),
  stickies: new Map<string, { id: string; key: string; body: string }>(),
}));

const stickyKey = (key: { id: string; phaseId?: string | null }) =>
  `${key.id}/${key.phaseId ?? "base"}`;

vi.mock("@/application/project/currentProjectAuthority", async (actual) => ({
  ...(await actual<object>()),
  getCurrentProjectId: () => "proj-1",
}));

vi.mock("@/features/editor/stickies/editorStickyApi", () => ({
  listEditorStickies: vi.fn(async (_project: string, key: never) =>
    [...db.stickies.values()]
      .filter((sticky) => sticky.key === stickyKey(key))
      .map((sticky) => ({ ...sticky, documentKey: key })),
  ),
  createEditorSticky: vi.fn(
    async (input: { id: string; body: string; documentKey: never }) => {
      if (db.stickies.has(input.id)) throw new Error("sticky exists");
      db.stickies.set(input.id, {
        id: input.id,
        key: stickyKey(input.documentKey),
        body: input.body,
      });
    },
  ),
}));

vi.mock("@/features/editor/stickies/editorStickyStore", () => ({
  settleEditorStickyMutations: vi.fn(async () => {}),
  reloadLoadedEditorStickies: vi.fn(async () => {}),
}));

vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: vi.fn(),
}));

vi.mock("./phaseApi", async () => {
  const { attachWrittenVersion } = await import("./writtenVersion");
  const { PhaseVersionConflictError } = await import("./phaseOcc");
  const { attachNativeMutationMetadata } =
    await import("@/lib/nativeMutationMetadata");
  const deletePhase = vi.fn(
    async (id: string, opts?: { expectedVersion?: number }) => {
      const current = db.phases.get(id) as
        | { entryId: string; version: number }
        | undefined;
      if (!current) return false;
      if (
        opts?.expectedVersion !== undefined &&
        opts.expectedVersion !== current.version
      ) {
        throw new PhaseVersionConflictError(id);
      }
      const row = current;
      db.phases.delete(id);
      for (const [stickyId, sticky] of db.stickies) {
        if (sticky.key === `${row.entryId}/${id}`) db.stickies.delete(stickyId);
      }
      return true;
    },
  );
  return {
    createPhase: vi.fn(async (data: { id: string; version?: number }) => {
      if (db.phases.has(data.id)) throw new PhaseVersionConflictError(data.id);
      const row = { ...data, version: data.version ?? 0 };
      db.phases.set(data.id, row);
      return attachNativeMutationMetadata(
        attachWrittenVersion({ ...row }, row.version),
        { maintenanceTransactionId: "phase-create" },
      );
    }),
    patchPhaseAggregate: vi.fn(
      async (input: {
        phaseId: string;
        baseVersion: number;
        detailOverrides: { definitionId: string; value: string }[];
      }) => {
        const row = db.phases.get(input.phaseId) as { version: number };
        if (row.version !== input.baseVersion) {
          throw new PhaseVersionConflictError(input.phaseId);
        }
        // Rust は、無い欄の定義が 1 つでも混ざると全体を拒む。
        for (const item of input.detailOverrides) {
          if (!db.definitions.has(item.definitionId)) {
            throw new Error(`detail definition missing: ${item.definitionId}`);
          }
        }
        const next = { ...row, version: row.version + 1 };
        db.phases.set(input.phaseId, next);
        db.overrides.set(input.phaseId, input.detailOverrides);
        return {
          phase: attachWrittenVersion({ ...next }, next.version),
          overrides: input.detailOverrides.map((item) => ({
            phaseId: input.phaseId,
            ...item,
          })),
        };
      },
    ),
    filterOverridesWithDefinition: vi.fn(
      async (overrides: { definitionId: string }[]) =>
        overrides.filter((item) => db.definitions.has(item.definitionId)),
    ),
    deletePhase,
    deletePhaseWithReceipt: vi.fn(
      async (id: string, opts?: { expectedVersion?: number }) => ({
        deleted: await deletePhase(id, opts),
        maintenanceTransactionId: "phase-delete",
      }),
    ),
  };
});

import * as phaseApi from "./phaseApi";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import {
  createEditorSticky,
  listEditorStickies,
} from "@/features/editor/stickies/editorStickyApi";
import { PhaseVersionConflictError } from "./phaseOcc";
import { usePhaseStore } from "./phaseStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

const defaultCreateEditorSticky = vi
  .mocked(createEditorSticky)
  .getMockImplementation()!;
const defaultListEditorStickies = vi
  .mocked(listEditorStickies)
  .getMockImplementation()!;
const defaultPhaseApiImplementations = {
  createPhase: vi.mocked(phaseApi.createPhase).getMockImplementation()!,
  patchPhaseAggregate: vi
    .mocked(phaseApi.patchPhaseAggregate)
    .getMockImplementation()!,
  filterOverridesWithDefinition: vi
    .mocked(phaseApi.filterOverridesWithDefinition)
    .getMockImplementation()!,
  deletePhase: vi.mocked(phaseApi.deletePhase).getMockImplementation()!,
  deletePhaseWithReceipt: vi
    .mocked(phaseApi.deletePhaseWithReceipt)
    .getMockImplementation()!,
};
const history = () => useGlobalHistoryStore.getState();
const stickyIds = () => [...db.stickies.keys()].sort();
const addSticky = (id: string, key = "entry-1/phase-1") =>
  db.stickies.set(id, { id, key, body: `body of ${id}` });
function seedPhase() {
  const phase = {
    id: "phase-1",
    entryId: "entry-1",
    anchorNodeId: null,
    label: "段階",
    summaryOverride: null,
    contentOverride: "本文",
    contextModeOverride: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  db.phases.set(phase.id, phase);
  usePhaseStore.setState({
    phasesByEntry: { "entry-1": [{ ...phase }] as never },
    detailOverrides: {},
  });
}

beforeEach(() => {
  vi.mocked(createEditorSticky)
    .mockReset()
    .mockImplementation(defaultCreateEditorSticky);
  vi.mocked(listEditorStickies)
    .mockReset()
    .mockImplementation(defaultListEditorStickies);
  vi.mocked(phaseApi.createPhase)
    .mockReset()
    .mockImplementation(defaultPhaseApiImplementations.createPhase);
  vi.mocked(phaseApi.patchPhaseAggregate)
    .mockReset()
    .mockImplementation(defaultPhaseApiImplementations.patchPhaseAggregate);
  vi.mocked(phaseApi.filterOverridesWithDefinition)
    .mockReset()
    .mockImplementation(
      defaultPhaseApiImplementations.filterOverridesWithDefinition,
    );
  vi.mocked(phaseApi.deletePhase)
    .mockReset()
    .mockImplementation(defaultPhaseApiImplementations.deletePhase);
  vi.mocked(phaseApi.deletePhaseWithReceipt)
    .mockReset()
    .mockImplementation(defaultPhaseApiImplementations.deletePhaseWithReceipt);
  db.definitions.clear();
  db.overrides.clear();
  db.phases.clear();
  db.stickies.clear();
  history().clear();
  usePhaseStore.getState().resetForProject();
  usePhaseStore.setState({ phasesByEntry: {}, detailOverrides: {} });
});

describe("段階の削除の取り消し：付箋", () => {
  it("付箋が戻る（base の付箋は触らない）", async () => {
    seedPhase();
    addSticky("note-1");
    addSticky("base-note", "entry-1/base");

    await usePhaseStore.getState().deletePhase("phase-1");
    expect(stickyIds()).toEqual(["base-note"]);
    await history().undo();

    expect(stickyIds()).toEqual(["base-note", "note-1"]);
    expect(db.stickies.get("note-1")?.body).toBe("body of note-1");
  });

  it("削除は画面が見ている版で照合し、拒まれたら何も消さない", async () => {
    seedPhase();
    addSticky("note-1");
    vi.mocked(phaseApi.deletePhase).mockRejectedValueOnce(
      new PhaseVersionConflictError("phase-1"),
    );

    await usePhaseStore.getState().deletePhase("phase-1");

    expect(phaseApi.deletePhase).toHaveBeenLastCalledWith("phase-1", {
      expectedVersion: 0,
    });
    expect(stickyIds()).toEqual(["note-1"]);
    expect(history().past).toEqual([]);
  });

  it("往復しても付箋は二重にならず、戻した後に足した付箋も次の往復で残る", async () => {
    seedPhase();
    addSticky("note-1");

    await usePhaseStore.getState().deletePhase("phase-1");
    await history().undo();
    addSticky("note-2");
    await history().redo();
    expect(stickyIds()).toEqual([]);
    await history().undo();

    expect(stickyIds()).toEqual(["note-1", "note-2"]);
  });

  it("戻した後に利用者が消した付箋は、次の往復でよみがえらない", async () => {
    seedPhase();
    addSticky("note-1");
    addSticky("note-2");

    await usePhaseStore.getState().deletePhase("phase-1");
    await history().undo();
    db.stickies.delete("note-1");
    await history().redo();
    await history().undo();

    expect(stickyIds()).toEqual(["note-2"]);
  });
});

describe("段階の削除と、同時に走る操作", () => {
  /** 次の 1 回だけ、元の偽の実装の前後に別の出来事を挟む。 */
  const once = <F extends (...args: never[]) => Promise<unknown>>(
    fn: F,
    during: (result: Awaited<ReturnType<F>>) => unknown,
  ) => {
    const mock = vi.mocked(fn);
    const original = mock.getMockImplementation()!;
    mock.mockImplementationOnce((async (...args: Parameters<F>) => {
      const result = (await original(...args)) as Awaited<ReturnType<F>>;
      return (await during(result)) ?? result;
    }) as never);
  };

  it("別の履歴の再生中に始めた削除も、再生が先に終われば履歴に載る", async () => {
    seedPhase();
    addSticky("note-1");
    useGlobalHistoryStore.setState({ isReplaying: true });
    once(phaseApi.deletePhase, () => {
      useGlobalHistoryStore.setState({ isReplaying: false });
    });

    await usePhaseStore.getState().deletePhase("phase-1");
    expect(history().past).toHaveLength(1);
    await history().undo();

    expect(stickyIds()).toEqual(["note-1"]);
  });

  /** 付箋を戻している間に、別の画面が非公開にした行の一覧が読み込まれる。 */
  const loadHiddenRowDuringStickyRestore = () => {
    once(createEditorSticky, () => {
      const row = db.phases.get("phase-1")!;
      usePhaseStore.setState({
        phasesByEntry: {
          "entry-1": [
            { ...row, version: 50, contextModeOverride: "hidden" } as never,
          ],
        },
      });
    });
  };
  const listedModes = () =>
    usePhaseStore
      .getState()
      .phasesByEntry["entry-1"]?.map((p) => [p.id, p.contextModeOverride]);

  it("削除の取り消しの途中で読まれた非公開の行は、古い行に覆われない", async () => {
    seedPhase();
    addSticky("note-1");
    await usePhaseStore.getState().deletePhase("phase-1");
    loadHiddenRowDuringStickyRestore();

    await history().undo();

    expect(listedModes()).toEqual([["phase-1", "hidden"]]);
  });

  it("作成のやり直しの途中で読まれた非公開の行は、古い行に覆われない", async () => {
    await usePhaseStore.getState().createPhase({
      id: "phase-1",
      entryId: "entry-1",
      label: "段階",
    } as never);
    addSticky("note-1");
    await history().undo();
    loadHiddenRowDuringStickyRestore();

    await history().redo();

    expect(listedModes()).toEqual([["phase-1", "hidden"]]);
  });

  it("取り消しの行と通知は、付箋の復元より先に終わっている", async () => {
    seedPhase();
    addSticky("note-1");
    await usePhaseStore.getState().deletePhase("phase-1");
    vi.mocked(notifySameRendererDocumentWrite).mockClear();
    let seen: { rows: number; notified: number } | undefined;
    once(createEditorSticky, () => {
      seen = {
        rows: usePhaseStore.getState().phasesByEntry["entry-1"]?.length ?? 0,
        notified: vi.mocked(notifySameRendererDocumentWrite).mock.calls.length,
      };
    });

    await history().undo();

    expect(seen).toEqual({ rows: 1, notified: 1 });
    expect(notifySameRendererDocumentWrite).toHaveBeenCalledTimes(1);
  });

  it("削除の前の読みの間に作品が切り替わったら、削除しない", async () => {
    seedPhase();
    vi.mocked(phaseApi.deletePhase).mockClear();
    once(listEditorStickies, () => {
      usePhaseStore.setState((state) => ({
        projectEpoch: state.projectEpoch + 1,
      }));
    });

    await usePhaseStore.getState().deletePhase("phase-1");

    expect(phaseApi.deletePhase).not.toHaveBeenCalled();
    expect(db.phases.has("phase-1")).toBe(true);
  });
});

/** 取り消しの作り直しの中で、別の書き手が値を保存して版を進める。 */
const writeFromOutsideDuringCreate = async (
  timing: "読み戻しの前" | "読み戻しの後",
  saved: { definitionId: string; value: string },
) => {
  const { attachWrittenVersion } = await import("./writtenVersion");
  const create = vi.mocked(phaseApi.createPhase);
  const original = create.getMockImplementation()!;
  create.mockImplementationOnce(async (data, options) => {
    const created = await original(data, options);
    const version = created.version + 1;
    db.phases.set("phase-1", { ...db.phases.get("phase-1")!, version });
    db.overrides.set("phase-1", [saved]);
    return attachWrittenVersion(
      {
        ...created,
        version: timing === "読み戻しの前" ? version : created.version,
      },
      created.version,
    );
  });
};

describe("段階の削除の取り消し：作り直しの直後の外の保存", () => {
  const seedWithOverride = () => {
    seedPhase();
    db.definitions.add("def-1");
    usePhaseStore.setState({
      detailOverrides: {
        "phase-1": [
          { phaseId: "phase-1", definitionId: "def-1", value: "削除前" },
        ],
      } as never,
    });
  };

  it("割り込みが無ければ、独自項目が戻る", async () => {
    seedWithOverride();
    await usePhaseStore.getState().deletePhase("phase-1");

    await history().undo();

    expect(db.overrides.get("phase-1")).toEqual([
      { definitionId: "def-1", value: "削除前" },
    ]);
  });

  // 読み戻しの後の順は直す前から拒まれる。前の順も同じ終わり方にそろう。
  it.each(["読み戻しの前", "読み戻しの後"] as const)(
    "%s に外が保存した値は上書きせず、段を履歴から外す",
    async (timing) => {
      seedWithOverride();
      addSticky("note-1");
      await usePhaseStore.getState().deletePhase("phase-1");
      vi.mocked(notifySameRendererDocumentWrite).mockClear();
      await writeFromOutsideDuringCreate(timing, {
        definitionId: "def-1",
        value: "外",
      });
      const state = () => ({
        saved: db.overrides.get("phase-1"),
        listed: usePhaseStore.getState().phasesByEntry["entry-1"],
        notified: vi.mocked(notifySameRendererDocumentWrite).mock.calls.length,
        stickies: stickyIds(),
        past: history().past.length,
        future: history().future.length,
      });
      const stopped = {
        saved: [{ definitionId: "def-1", value: "外" }],
        listed: [],
        notified: 0,
        stickies: [],
        past: 0,
        future: 0,
      };

      await history().undo();
      expect(state()).toEqual(stopped);

      // 外れた段はやり直せないので、もう一度押しても何も変わらない。
      await history().undo();
      expect(state()).toEqual(stopped);
    },
  );
});

describe("段階の削除の取り消し：消えた欄の定義", () => {
  const override = (definitionId: string, value: string) => ({
    phaseId: "phase-1",
    definitionId,
    value,
  });
  const seedWithOverrides = () => {
    seedPhase();
    addSticky("note-1");
    db.definitions.add("def-1");
    db.definitions.add("def-2");
    usePhaseStore.setState({
      detailOverrides: {
        "phase-1": [override("def-1", "一"), override("def-2", "二")],
      } as never,
    });
  };
  const restoredValues = () =>
    db.overrides.get("phase-1")?.map((item) => item.definitionId);

  it("段階を消してから欄を消しても、残りの値と付箋が戻る", async () => {
    seedWithOverrides();
    await usePhaseStore.getState().deletePhase("phase-1");
    db.definitions.delete("def-1");

    await history().undo();

    expect(restoredValues()).toEqual(["def-2"]);
    expect(stickyIds()).toEqual(["note-1"]);
    expect(
      usePhaseStore
        .getState()
        .detailOverrides["phase-1"]?.map((item) => item.definitionId),
    ).toEqual(["def-2"]);
  });

  it("欄を消してから段階を消しても、残りの値と付箋が戻る", async () => {
    seedWithOverrides();
    // 欄の削除は段階の版を進めない。画面の一覧に古い値が残ったまま段階を消す。
    db.definitions.delete("def-1");
    await usePhaseStore.getState().deletePhase("phase-1");

    await history().undo();

    expect(restoredValues()).toEqual(["def-2"]);
    expect(stickyIds()).toEqual(["note-1"]);
  });

  it("欄が全部消えていても書込みは行い、付箋が戻る", async () => {
    seedWithOverrides();
    await usePhaseStore.getState().deletePhase("phase-1");
    db.definitions.clear();
    vi.mocked(phaseApi.patchPhaseAggregate).mockClear();

    await history().undo();

    expect(phaseApi.patchPhaseAggregate).toHaveBeenCalledTimes(1);
    expect(restoredValues()).toEqual([]);
    expect(stickyIds()).toEqual(["note-1"]);
  });

  it.each(["読み戻しの前", "読み戻しの後"] as const)(
    "欄が消えていても、%s に外が保存した値は上書きしない",
    async (timing) => {
      seedWithOverrides();
      await usePhaseStore.getState().deletePhase("phase-1");
      db.definitions.delete("def-1");
      await writeFromOutsideDuringCreate(timing, override("def-2", "外"));

      await history().undo();

      expect(db.overrides.get("phase-1")).toEqual([override("def-2", "外")]);
      expect(stickyIds()).toEqual([]);
      expect(history().past).toHaveLength(0);
    },
  );

  it("欄の定義が読めなければ除かず、今までどおり全体が失敗する", async () => {
    seedWithOverrides();
    await usePhaseStore.getState().deletePhase("phase-1");
    db.definitions.delete("def-1");
    vi.mocked(phaseApi.filterOverridesWithDefinition).mockRejectedValueOnce(
      new Error("IPC_READ_CANCELLED"),
    );
    vi.mocked(phaseApi.patchPhaseAggregate).mockClear();

    await expect(history().undo()).rejects.toThrow("detail definition missing");

    expect(phaseApi.patchPhaseAggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        detailOverrides: [
          { definitionId: "def-1", value: "一" },
          { definitionId: "def-2", value: "二" },
        ],
      }),
    );
    expect(stickyIds()).toEqual([]);
  });

  it("作り直しの直後に外が書いていたら、版の照合で拒まれて段が外れる", async () => {
    seedWithOverrides();
    await usePhaseStore.getState().deletePhase("phase-1");
    const filter = vi.mocked(phaseApi.filterOverridesWithDefinition);
    filter.mockImplementationOnce(async (items) => {
      const row = db.phases.get("phase-1") as { version: number };
      db.phases.set("phase-1", { ...row, version: row.version + 1 });
      return items;
    });

    await history().undo();

    expect(restoredValues()).toBeUndefined();
    expect(stickyIds()).toEqual([]);
    expect(history().past).toHaveLength(0);
  });
});

describe("段階の作成の取り消しとやり直し：付箋", () => {
  it("やり直しの行と通知は、付箋の復元より先に終わっている", async () => {
    await usePhaseStore.getState().createPhase({
      id: "phase-1",
      entryId: "entry-1",
      label: "段階",
    } as never);
    addSticky("note-1");
    await history().undo();
    vi.mocked(notifySameRendererDocumentWrite).mockClear();
    let seen: { rows: number; notified: number } | undefined;
    const create = vi.mocked(createEditorSticky);
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async (input) => {
      seen = {
        rows: usePhaseStore.getState().phasesByEntry["entry-1"]?.length ?? 0,
        notified: vi.mocked(notifySameRendererDocumentWrite).mock.calls.length,
      };
      return original(input);
    });

    await history().redo();

    expect(seen).toEqual({ rows: 1, notified: 1 });
  });

  it("作成の後に足した付箋が、取り消しとやり直しの往復で戻る", async () => {
    const created = await usePhaseStore.getState().createPhase({
      id: "phase-1",
      entryId: "entry-1",
      label: "段階",
    } as never);
    expect(created).toBeTruthy();
    addSticky("note-1");

    await history().undo();
    expect(stickyIds()).toEqual([]);
    await history().redo();

    expect(stickyIds()).toEqual(["note-1"]);
  });
});
