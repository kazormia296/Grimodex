import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { usePhaseStore } from "./phaseStore";
import { PhaseVersionConflictError } from "./phaseOcc";
import { attachWrittenVersion } from "./writtenVersion";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { debugLog } from "@/lib/debugLog";

vi.mock("./phaseApi", () => ({
  listPhasesByEntry: vi.fn(),
  listPhasesByEntryIds: vi.fn(),
  createPhase: vi.fn(),
  updatePhase: vi.fn(),
  getPhase: vi.fn(),
  deletePhase: vi.fn(),
  deletePhaseWithReceipt: vi.fn(),
  listDetailOverridesByPhaseIds: vi.fn(),
  upsertDetailOverride: vi.fn(),
  deleteDetailOverride: vi.fn(),
  patchPhaseAggregate: vi.fn(),
  filterOverridesWithDefinition: async (rows: unknown[]) => rows,
}));

import * as phaseApi from "./phaseApi";
import type { CodexEntryPhase, CodexPhaseDetailOverride } from "./phaseApi";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { buildSceneTimeIndex } from "./context/sceneTimeIndex";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const mockListPhasesByEntry = vi.mocked(phaseApi.listPhasesByEntry);
const mockListDetailOverridesByPhaseIds = vi.mocked(
  phaseApi.listDetailOverridesByPhaseIds,
);
const mockCreatePhase = vi.mocked(phaseApi.createPhase);
const mockUpdatePhase = vi.mocked(phaseApi.updatePhase);
const mockGetPhase = vi.mocked(phaseApi.getPhase);
const mockDeletePhase = vi.mocked(phaseApi.deletePhase);
const mockPatchPhaseAggregate = vi.mocked(phaseApi.patchPhaseAggregate);

const mockPhase = attachNativeMutationMetadata(
  {
    id: "phase-1",
    entryId: "entry-1",
    anchorNodeId: "scene-1",
    label: "フェーズ1",
    summaryOverride: "変化後のsummary",
    contentOverride: null,
    contextModeOverride: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } satisfies CodexEntryPhase,
  { maintenanceTransactionId: "phase-root-tx" },
);

const withReceipt = (phase: CodexEntryPhase, id = "phase-root-tx") =>
  attachNativeMutationMetadata(phase, { maintenanceTransactionId: id });

const mockOverride: CodexPhaseDetailOverride = {
  phaseId: "phase-1",
  definitionId: "def-1",
  value: "新しい値",
};

const mockScene: TreeNodeData = {
  id: "scene-1",
  projectId: "proj-1",
  parentId: null,
  nodeType: "scene",
  title: "シーン 1",
  synopsis: null,

  intent: null,
  sortOrder: "a1",
  status: "draft",
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

describe("phaseStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(phaseApi.deletePhaseWithReceipt).mockImplementation(
      async (...args) => ({
        deleted: await phaseApi.deletePhase(...args),
        maintenanceTransactionId: "phase-delete-tx",
      }),
    );
    useGlobalHistoryStore.getState().clear();
    useExternalWriteStore.getState().clear();
    usePhaseStore.getState().resetForProject();
    usePhaseStore.setState({
      projectEpoch: 0,
      phasesByEntry: {},
      detailOverrides: {},
      globalSceneOrder: new Map(),
      sceneTimeIndex: buildSceneTimeIndex([]),
      resolvedStates: {},
      resolutionMode: "reading",
      cachedNodes: [],
    });
  });

  describe("loadPhasesForEntry", () => {
    it("フェーズとoverridesをロードする", async () => {
      mockListPhasesByEntry.mockResolvedValue([mockPhase]);
      mockListDetailOverridesByPhaseIds.mockResolvedValue([mockOverride]);

      await usePhaseStore.getState().loadPhasesForEntry("entry-1");

      expect(mockListPhasesByEntry).toHaveBeenCalledWith("entry-1");
      expect(mockListDetailOverridesByPhaseIds).toHaveBeenCalledWith([
        "phase-1",
      ]);
      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        mockPhase,
      ]);
      expect(usePhaseStore.getState().detailOverrides["phase-1"]).toEqual([
        mockOverride,
      ]);
    });

    it("フェーズがない場合は空配列を設定する", async () => {
      mockListPhasesByEntry.mockResolvedValue([]);
      mockListDetailOverridesByPhaseIds.mockResolvedValue([]);

      await usePhaseStore.getState().loadPhasesForEntry("entry-2");

      expect(usePhaseStore.getState().phasesByEntry["entry-2"]).toEqual([]);
    });

    it("再ロード結果が空なら以前の detail override も破棄する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
        detailOverrides: { "phase-1": [mockOverride] },
      });
      mockListPhasesByEntry.mockResolvedValue([]);
      mockListDetailOverridesByPhaseIds.mockResolvedValue([]);

      await usePhaseStore.getState().loadPhasesForEntry("entry-1");

      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([]);
      expect(
        usePhaseStore.getState().detailOverrides["phase-1"],
      ).toBeUndefined();
    });

    it("Project reset より前に開始したロード結果を公開しない", async () => {
      const pending = deferred<CodexEntryPhase[]>();
      mockListPhasesByEntry.mockReturnValue(pending.promise);

      const load = usePhaseStore.getState().loadPhasesForEntry("entry-1");
      usePhaseStore.getState().resetForProject();
      pending.resolve([mockPhase]);
      await load;

      expect(usePhaseStore.getState().phasesByEntry).toEqual({});
      expect(mockListDetailOverridesByPhaseIds).not.toHaveBeenCalled();
    });

    it("mutation 中に完了した古い同一 entry load を破棄して再取得する", async () => {
      const oldList = deferred<CodexEntryPhase[]>();
      const authoritativeList = deferred<CodexEntryPhase[]>();
      const created = {
        ...mockPhase,
        id: "phase-created",
        label: "Created",
      };
      const stale = { ...mockPhase, id: "phase-stale", label: "Stale" };
      mockListPhasesByEntry
        .mockReturnValueOnce(oldList.promise)
        .mockReturnValueOnce(authoritativeList.promise);
      mockListDetailOverridesByPhaseIds.mockResolvedValue([]);
      mockCreatePhase.mockResolvedValue(withReceipt(created));

      const load = usePhaseStore.getState().loadPhasesForEntry("entry-1");
      await usePhaseStore.getState().createPhase({
        entryId: "entry-1",
        label: "Created",
      });
      oldList.resolve([stale]);
      await load;

      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        created,
      ]);
      await vi.waitFor(() =>
        expect(mockListPhasesByEntry).toHaveBeenCalledTimes(2),
      );
      authoritativeList.resolve([created]);
      await vi.waitFor(() =>
        expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
          created,
        ]),
      );
    });

    it("先に出した読み込みが後に返っても、古い行に戻さない", async () => {
      const older = deferred<CodexEntryPhase[]>();
      const newer = { ...mockPhase, summaryOverride: "外の要約", version: 1 };
      mockListPhasesByEntry
        .mockReturnValueOnce(older.promise)
        .mockResolvedValueOnce([newer]);
      mockListDetailOverridesByPhaseIds.mockResolvedValue([]);

      const first = usePhaseStore.getState().loadPhasesForEntry("entry-1");
      await usePhaseStore.getState().loadPhasesForEntry("entry-1");
      older.resolve([mockPhase]);
      await first;

      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        newer,
      ]);
    });

    it("後に出した読み込みが失敗した時は、先の応答を使う", async () => {
      const older = deferred<CodexEntryPhase[]>();
      mockListPhasesByEntry
        .mockReturnValueOnce(older.promise)
        .mockRejectedValueOnce(new Error("read failed"));
      mockListDetailOverridesByPhaseIds.mockResolvedValue([]);

      const first = usePhaseStore.getState().loadPhasesForEntry("entry-1");
      await usePhaseStore.getState().loadPhasesForEntry("entry-1");
      older.resolve([mockPhase]);
      await first;

      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        mockPhase,
      ]);
    });

    it("読み込みの後に保存が済んだら、後に着く古い応答で戻さない", async () => {
      const older = deferred<CodexEntryPhase[]>();
      const saved = {
        ...mockPhase,
        summaryOverride: "保存した要約",
        version: 1,
      };
      usePhaseStore.setState({ phasesByEntry: { "entry-1": [mockPhase] } });
      mockListPhasesByEntry
        .mockReturnValueOnce(older.promise)
        .mockResolvedValue([saved]);
      mockListDetailOverridesByPhaseIds.mockResolvedValue([]);
      mockUpdatePhase.mockResolvedValue(withReceipt(saved));

      const load = usePhaseStore.getState().loadPhasesForEntry("entry-1");
      await usePhaseStore
        .getState()
        .updatePhase(
          "phase-1",
          { summaryOverride: "保存した要約" },
          { baseVersion: 0 },
        );
      older.resolve([mockPhase]);
      await load;

      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        saved,
      ]);
      await vi.waitFor(() =>
        expect(mockListPhasesByEntry).toHaveBeenCalledTimes(2),
      );
      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        saved,
      ]);
    });
  });

  describe("受領がない更新・削除", () => {
    it("更新は一覧を反映し、履歴を積まない", async () => {
      usePhaseStore.setState({
        phasesByEntry: { [mockPhase.entryId]: [mockPhase] },
      });
      mockUpdatePhase.mockResolvedValue({ ...mockPhase, label: "更新" });

      await usePhaseStore
        .getState()
        .updatePhase(mockPhase.id, { label: "更新" });

      expect(usePhaseStore.getState().phasesByEntry[mockPhase.entryId]).toEqual(
        [{ ...mockPhase, label: "更新" }],
      );
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });

    it("削除は一覧を更新し、履歴を積まない", async () => {
      usePhaseStore.setState({
        phasesByEntry: { [mockPhase.entryId]: [mockPhase] },
      });
      vi.mocked(phaseApi.deletePhaseWithReceipt).mockResolvedValueOnce({
        deleted: true,
      });

      await usePhaseStore.getState().deletePhase(mockPhase.id);

      expect(usePhaseStore.getState().phasesByEntry[mockPhase.entryId]).toEqual(
        [],
      );
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });
  });

  describe("createPhase", () => {
    const createdPhase = attachWrittenVersion(
      withReceipt({ ...mockPhase }),
      mockPhase.version,
    );

    it("受領がない作成は一覧と通知を反映し、履歴を積まない", async () => {
      const errorSpy = vi.spyOn(debugLog, "error");
      mockCreatePhase.mockResolvedValue({ ...mockPhase });

      await usePhaseStore.getState().createPhase({
        entryId: mockPhase.entryId,
        label: mockPhase.label,
      });

      expect(usePhaseStore.getState().phasesByEntry[mockPhase.entryId]).toEqual(
        [expect.objectContaining({ id: mockPhase.id })],
      );
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it("フェーズを作成してstoreに追加する", async () => {
      mockCreatePhase.mockResolvedValue(mockPhase);

      const result = await usePhaseStore.getState().createPhase({
        entryId: "entry-1",
        label: "フェーズ1",
        anchorNodeId: "scene-1",
      });

      expect(result).toEqual(mockPhase);
      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toContain(
        mockPhase,
      );
      expect(
        useExternalWriteStore.getState().reloadNonce[
          externalDocumentStateKey({
            kind: "codex",
            id: mockPhase.entryId,
            phaseId: mockPhase.id,
          })
        ],
      ).toBe(1);
    });

    it("Project reset 後に完了した作成を store と履歴へ公開しない", async () => {
      const pending = deferred<CodexEntryPhase>();
      mockCreatePhase.mockReturnValue(pending.promise);

      const creation = usePhaseStore.getState().createPhase({
        entryId: "entry-1",
        label: "フェーズ1",
      });
      usePhaseStore.getState().resetForProject();
      pending.resolve(mockPhase);
      await creation;

      expect(usePhaseStore.getState().phasesByEntry).toEqual({});
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
    });

    it("再生の作成が来歴エラーなら、その error を投げて履歴を進めない", async () => {
      const failure = new Error("restoration provenance rejected");
      mockCreatePhase
        .mockResolvedValueOnce(createdPhase)
        .mockRejectedValueOnce(failure);
      mockDeletePhase.mockResolvedValue(true);
      await usePhaseStore.getState().createPhase({
        entryId: mockPhase.entryId,
        label: mockPhase.label,
      });
      await useGlobalHistoryStore.getState().undo();
      await expect(useGlobalHistoryStore.getState().redo()).rejects.toBe(
        failure,
      );

      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(useGlobalHistoryStore.getState().future).toEqual([]);
      expect(usePhaseStore.getState().phasesByEntry[mockPhase.entryId]).toEqual(
        [],
      );
    });

    it.each([summaryDocFromPlain("文D"), '{"type": "doc"}', '{"type":"doc"}'])(
      "作成のやり直しは段階の概要の保存値をそのまま送る（%#）",
      async (summaryOverride) => {
        mockCreatePhase.mockResolvedValue(
          attachWrittenVersion(
            withReceipt({ ...mockPhase, summaryOverride }),
            mockPhase.version,
          ),
        );
        mockDeletePhase.mockResolvedValue(true);
        await usePhaseStore.getState().createPhase({
          entryId: mockPhase.entryId,
          label: mockPhase.label,
          summaryOverride: "入力",
        });
        await useGlobalHistoryStore.getState().undo();
        await useGlobalHistoryStore.getState().redo();
        expect(mockCreatePhase.mock.calls[1][0].summaryOverride).toBe(
          summaryOverride,
        );
      },
    );

    it("redo で元の createdAt と updatedAt を復元する", async () => {
      mockCreatePhase
        .mockResolvedValueOnce(createdPhase)
        .mockImplementation(async (input) => ({
          ...mockPhase,
          id: input.id,
          version: input.version ?? 0,
        }));
      mockDeletePhase.mockResolvedValue(true);
      await usePhaseStore.getState().createPhase({
        entryId: "entry-1",
        label: "フェーズ1",
      });

      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().redo();

      expect(mockDeletePhase).toHaveBeenCalledWith(mockPhase.id, {
        expectedVersion: mockPhase.version,
        replay: { origin: "undo", originalTransactionId: "phase-root-tx" },
      });
      expect(mockCreatePhase).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          id: mockPhase.id,
          version: 1,
          createdAt: mockPhase.createdAt,
          updatedAt: mockPhase.updatedAt,
        }),
        { replay: { origin: "redo", originalTransactionId: "phase-root-tx" } },
      );
      expect(
        useExternalWriteStore.getState().reloadNonce[
          externalDocumentStateKey({
            kind: "codex",
            id: mockPhase.entryId,
            phaseId: mockPhase.id,
          })
        ],
      ).toBe(3);
    });

    it("create と後続 update を跨ぐ undo/redo でも再作成 token を伝播する", async () => {
      mockCreatePhase
        .mockResolvedValueOnce(createdPhase)
        .mockImplementation(async (input) => ({
          ...mockPhase,
          id: input.id,
          version: input.version ?? 0,
        }));
      let persisted: CodexEntryPhase = { ...mockPhase };
      mockUpdatePhase.mockImplementation(async (_id, patch, options) => {
        persisted = withReceipt({
          ...persisted,
          ...patch,
          version: options.baseVersion + 1,
        });
        return persisted;
      });
      mockDeletePhase.mockResolvedValue(true);

      await usePhaseStore.getState().createPhase({
        entryId: mockPhase.entryId,
        label: mockPhase.label,
      });
      await usePhaseStore
        .getState()
        .updatePhase(mockPhase.id, { label: "更新済み" });
      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().undo();

      expect(mockDeletePhase).toHaveBeenLastCalledWith(mockPhase.id, {
        expectedVersion: 2,
        replay: { origin: "undo", originalTransactionId: "phase-root-tx" },
      });

      await useGlobalHistoryStore.getState().redo();
      await useGlobalHistoryStore.getState().redo();

      expect(mockCreatePhase).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: mockPhase.id, version: 3 }),
        { replay: { origin: "redo", originalTransactionId: "phase-root-tx" } },
      );
      expect(mockUpdatePhase).toHaveBeenLastCalledWith(
        mockPhase.id,
        { label: "更新済み" },
        {
          baseVersion: 3,
          replay: { origin: "redo", originalTransactionId: "phase-root-tx" },
        },
      );
    });
  });

  describe("作成と削除の取り消しは、書込みの直後に入った外の変更を消さない", () => {
    // 実物の API は書いた後に行を読み直すので、返る行は外の変更を含みうる。
    let row: CodexEntryPhase | undefined;
    let afterWrite: (() => void) | null = null;
    const hideOutside = () => {
      row = {
        ...row!,
        contextModeOverride: "hidden",
        version: row!.version + 1,
      };
    };
    const create = () =>
      usePhaseStore.getState().createPhase({
        entryId: "entry-1",
        anchorNodeId: "scene-1",
        label: "作った段階",
      });
    const replay = (direction: "undo" | "redo") =>
      useGlobalHistoryStore.getState()[direction]();

    beforeEach(() => {
      row = undefined;
      afterWrite = null;
      mockCreatePhase.mockImplementation(async (data) => {
        row = { ...mockPhase, ...data, version: data.version ?? 0 };
        const written = row.version;
        afterWrite?.();
        afterWrite = null;
        return attachNativeMutationMetadata(
          attachWrittenVersion({ ...row }, written),
          { maintenanceTransactionId: "phase-root-tx" },
        );
      });
      mockDeletePhase.mockImplementation(async (_id, opts) => {
        if (!row) return false;
        if (
          opts?.expectedVersion !== undefined &&
          opts.expectedVersion !== row.version
        ) {
          throw new PhaseVersionConflictError(row.id);
        }
        row = undefined;
        return true;
      });
    });

    afterEach(() => {
      mockCreatePhase.mockReset();
      mockDeletePhase.mockReset();
    });

    it("作成の直後に外が変えた段階を、Undo が消さない", async () => {
      afterWrite = hideOutside;
      await create();
      await replay("undo");
      expect(row?.contextModeOverride).toBe("hidden");
    });

    it("作成の Redo の直後に外が変えた段階を、次の Undo が消さない", async () => {
      await create();
      await replay("undo");
      afterWrite = hideOutside;
      await replay("redo");
      await replay("undo");
      expect(row?.contextModeOverride).toBe("hidden");
    });

    it("削除の Undo の直後に外が変えた段階を、Redo が消さない", async () => {
      const phase = await create();
      await usePhaseStore.getState().deletePhase(phase.id);
      afterWrite = hideOutside;
      await replay("undo");
      await replay("redo");
      expect(row?.contextModeOverride).toBe("hidden");
    });

    it("間に何も無ければ作成と削除の Undo／Redo は通る", async () => {
      const phase = await create();
      await usePhaseStore.getState().deletePhase(phase.id);
      await replay("undo");
      expect(row).toBeDefined();
      await replay("redo");
      expect(row).toBeUndefined();
    });
  });

  describe("updatePhase の失敗の cause", () => {
    it("quarantine の拒否は onFailure に元の error を渡し、sticky の案内を 1 つだけ出す", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        const quarantined = Object.assign(
          new Error("WORKSPACE_QUARANTINED: fenced"),
          { code: "WORKSPACE_QUARANTINED" },
        );
        mockUpdatePhase.mockRejectedValueOnce(quarantined);
        const onFailure = vi.fn();

        const result = await usePhaseStore
          .getState()
          .updatePhase(
            mockPhase.id,
            { label: "x" },
            { baseVersion: 1, onFailure },
          );

        expect(result).toBeNull();
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(quarantined);
        expect(toastSpy).toHaveBeenCalledTimes(1);
        expect(toastSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ id: "autosave-workspace-quarantined" }),
        );
        // The backend call itself must not carry the callback.
        expect(mockUpdatePhase).toHaveBeenLastCalledWith(
          mockPhase.id,
          { label: "x" },
          { baseVersion: 1 },
        );
      } finally {
        toastSpy.mockRestore();
      }
    });

    it.each([false, true])(
      "版の競合は呼び手に通知を任せた場合だけ toast を出さない（委任: %s）",
      async (delegate) => {
        const { toast } = await import("sonner");
        const { default: i18next } = await import("@/lib/i18n");
        const notify = vi.spyOn(toast, "error").mockImplementation(() => 0);
        try {
          const conflict = new PhaseVersionConflictError(mockPhase.id);
          mockUpdatePhase.mockRejectedValueOnce(conflict);
          const onConflict = vi.fn();
          const result = await usePhaseStore.getState().updatePhase(
            mockPhase.id,
            { label: "x" },
            {
              baseVersion: 1,
              onConflict,
              ...(delegate ? { callerNotifiesConflict: true } : {}),
            },
          );
          expect(result).toBeNull();
          expect(onConflict).toHaveBeenCalledExactlyOnceWith(conflict);
          expect(notify.mock.calls).toEqual(
            delegate ? [] : [[i18next.t("phase.editConflict")]],
          );
        } finally {
          notify.mockRestore();
        }
      },
    );

    it("衝突（PhaseVersionConflictError）では onFailure を呼ばない", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        const { PhaseVersionConflictError } = await import("./phaseOcc");
        mockUpdatePhase.mockRejectedValueOnce(
          new PhaseVersionConflictError(mockPhase.id),
        );
        const onFailure = vi.fn();
        const result = await usePhaseStore
          .getState()
          .updatePhase(
            mockPhase.id,
            { label: "x" },
            { baseVersion: 1, onFailure },
          );
        expect(result).toBeNull();
        expect(onFailure).not.toHaveBeenCalled();
        expect(toastSpy).toHaveBeenCalledTimes(1);
      } finally {
        toastSpy.mockRestore();
      }
    });

    it("quarantine 以外の失敗は従来の toast のまま cause を渡す", async () => {
      const { toast } = await import("sonner");
      const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
      try {
        const boom = new Error("boom");
        mockUpdatePhase.mockRejectedValueOnce(boom);
        const onFailure = vi.fn();
        await usePhaseStore
          .getState()
          .updatePhase(
            mockPhase.id,
            { label: "x" },
            { baseVersion: 1, onFailure },
          );
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(boom);
        expect(toastSpy).toHaveBeenCalledTimes(1);
        expect(toastSpy).toHaveBeenCalledWith(expect.any(String));
      } finally {
        toastSpy.mockRestore();
      }
    });
  });

  describe("resetForProject", () => {
    it("Project 所有 cache を破棄し epoch を進めて mode を保持する", () => {
      usePhaseStore.setState({
        projectEpoch: 6,
        phasesByEntry: { "entry-1": [mockPhase] },
        detailOverrides: { "phase-1": [mockOverride] },
        sceneTimeIndex: buildSceneTimeIndex([mockScene], 9),
        resolutionMode: "story",
        cachedNodes: [mockScene],
      });

      usePhaseStore.getState().resetForProject();

      const state = usePhaseStore.getState();
      expect(state.projectEpoch).toBe(7);
      expect(state.phasesByEntry).toEqual({});
      expect(state.detailOverrides).toEqual({});
      expect(state.sceneTimeIndex.revision).toBe(10);
      expect(state.resolutionMode).toBe("story");
      expect(state.cachedNodes).toEqual([]);
    });
  });

  describe("updatePhase", () => {
    it("フェーズを更新してstoreに反映する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
      });
      const updated = { ...mockPhase, label: "更新済み" };
      mockUpdatePhase.mockResolvedValue(withReceipt(updated));

      const result = await usePhaseStore
        .getState()
        .updatePhase("phase-1", { label: "更新済み" });

      expect(result).toEqual(updated);
      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "phase-1",
        { label: "更新済み" },
        { baseVersion: 0 },
      );
      expect(usePhaseStore.getState().phasesByEntry["entry-1"]![0]!.label).toBe(
        "更新済み",
      );
      expect(useGlobalHistoryStore.getState().past.at(-1)).toMatchObject({
        kind: "phase",
        entityId: "phase-1",
        documentKey: {
          kind: "codex",
          id: "entry-1",
          phaseId: "phase-1",
        },
      });
    });

    it("store に未ロードなら最新行の version を読み、CAS する", async () => {
      mockGetPhase.mockResolvedValue({ ...mockPhase, version: 4 });
      mockUpdatePhase.mockResolvedValue({
        ...mockPhase,
        label: "更新済み",
        version: 5,
      });

      const result = await usePhaseStore
        .getState()
        .updatePhase("phase-1", { label: "更新済み" });

      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "phase-1",
        { label: "更新済み" },
        { baseVersion: 4 },
      );
      expect(result?.version).toBe(5);
    });

    it("複数履歴を連続 undo/redo しても logical endpoint の OCC token を伝播する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
      });
      let persisted: CodexEntryPhase = { ...mockPhase };
      mockUpdatePhase.mockImplementation(async (_id, patch, options) => {
        if (options.baseVersion !== persisted.version) {
          throw new Error(
            `stale ${options.baseVersion}, current ${persisted.version}`,
          );
        }
        persisted = withReceipt({
          ...persisted,
          ...patch,
          version: options.baseVersion + 1,
        });
        return attachWrittenVersion(persisted, persisted.version);
      });

      await usePhaseStore.getState().updatePhase("phase-1", { label: "更新A" });
      await usePhaseStore
        .getState()
        .updatePhase("phase-1", { summaryOverride: "更新B" });
      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().undo();
      await useGlobalHistoryStore.getState().redo();
      await useGlobalHistoryStore.getState().redo();

      expect(
        mockUpdatePhase.mock.calls.map((call) => call[2].baseVersion),
      ).toEqual([0, 1, 2, 3, 4, 5]);
      expect(
        usePhaseStore.getState().phasesByEntry["entry-1"]![0],
      ).toMatchObject({
        label: "更新A",
        summaryOverride: "更新B",
        version: 6,
      });
    });

    it("OCC 衝突時は store を変更せず null を返す", async () => {
      const { PhaseVersionConflictError } = await import("./phaseOcc");
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [{ ...mockPhase, version: 2 }] },
      });
      mockUpdatePhase.mockRejectedValue(
        new PhaseVersionConflictError("phase-1"),
      );

      const result = await usePhaseStore
        .getState()
        .updatePhase("phase-1", { label: "競合する更新" });

      expect(result).toBeNull();
      expect(usePhaseStore.getState().phasesByEntry["entry-1"]![0]).toEqual({
        ...mockPhase,
        version: 2,
      });
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });

    it("明示 baseVersion を優先する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [{ ...mockPhase, version: 8 }] },
      });
      mockUpdatePhase.mockResolvedValue({ ...mockPhase, version: 4 });

      await usePhaseStore
        .getState()
        .updatePhase("phase-1", { label: "更新済み" }, { baseVersion: 3 });

      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "phase-1",
        { label: "更新済み" },
        { baseVersion: 3 },
      );
    });

    it("forwards a preexisting-draft permit to the Phase API", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [{ ...mockPhase, version: 3 }] },
      });
      mockUpdatePhase.mockResolvedValue({ ...mockPhase, version: 4 });

      const options = { baseVersion: 3, preexistingDraft: true };
      await usePhaseStore
        .getState()
        .updatePhase("phase-1", { contentOverride: "draft" }, options);

      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "phase-1",
        { contentOverride: "draft" },
        { baseVersion: 3, preexistingDraft: true },
      );
    });

    it("does not add a preexisting-draft permit to ordinary Phase saves", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [{ ...mockPhase, version: 3 }] },
      });
      mockUpdatePhase.mockResolvedValue({ ...mockPhase, version: 4 });

      await usePhaseStore.getState().updatePhase(
        "phase-1",
        { contentOverride: "ordinary" },
        {
          baseVersion: 3,
        },
      );

      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "phase-1",
        { contentOverride: "ordinary" },
        { baseVersion: 3 },
      );
    });

    it("履歴 undo の OCC 衝突時はコマンドを外す", async () => {
      const { PhaseVersionConflictError } = await import("./phaseOcc");
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [{ ...mockPhase, version: 2 }] },
      });
      mockUpdatePhase
        .mockResolvedValueOnce(
          withReceipt({ ...mockPhase, label: "更新済み", version: 3 }),
        )
        .mockRejectedValueOnce(new PhaseVersionConflictError("phase-1"));

      await usePhaseStore
        .getState()
        .updatePhase("phase-1", { label: "更新済み" });

      await useGlobalHistoryStore.getState().undo();

      expect(mockUpdatePhase).toHaveBeenLastCalledWith(
        "phase-1",
        { label: mockPhase.label },
        {
          baseVersion: 3,
          replay: { origin: "undo", originalTransactionId: "phase-root-tx" },
        },
      );
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(useGlobalHistoryStore.getState().future).toEqual([]);
    });
  });

  describe("deletePhase", () => {
    it("フェーズを削除してstoreから除去する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
        detailOverrides: { "phase-1": [mockOverride] },
      });
      mockDeletePhase.mockResolvedValue(true);

      await usePhaseStore.getState().deletePhase("phase-1");

      expect(mockDeletePhase).toHaveBeenCalledWith("phase-1", {
        expectedVersion: 0,
      });
      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([]);
      expect(
        usePhaseStore.getState().detailOverrides["phase-1"],
      ).toBeUndefined();
      expect(
        useExternalWriteStore.getState().reloadNonce[
          externalDocumentStateKey({
            kind: "codex",
            id: mockPhase.entryId,
            phaseId: mockPhase.id,
          })
        ],
      ).toBe(1);
    });

    it("再作成と独自項目が書いた版で削除前の更新まで取り消し、やり直せる", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
        detailOverrides: { "phase-1": [mockOverride] },
      });
      const updated = { ...mockPhase, label: "更新" };
      mockUpdatePhase
        .mockResolvedValueOnce(withReceipt({ ...updated, version: 1 }))
        .mockResolvedValueOnce(withReceipt({ ...mockPhase, version: 42 }))
        .mockResolvedValueOnce(withReceipt({ ...updated, version: 43 }));
      mockDeletePhase.mockResolvedValue(true);
      mockCreatePhase.mockResolvedValueOnce(
        attachWrittenVersion({ ...updated, version: 40 }, 40),
      );
      mockPatchPhaseAggregate.mockResolvedValueOnce({
        phase: { ...updated, version: 41 },
        overrides: [mockOverride],
      });
      const history = useGlobalHistoryStore.getState;
      await usePhaseStore
        .getState()
        .updatePhase(mockPhase.id, { label: "更新" });
      await usePhaseStore.getState().deletePhase(mockPhase.id);
      await history().undo();
      expect(mockPatchPhaseAggregate).toHaveBeenCalledWith({
        phaseId: mockPhase.id,
        baseVersion: 40,
        detailOverrides: [{ definitionId: "def-1", value: mockOverride.value }],
      });
      await history().undo();
      await history().redo();
      await history().redo();
      expect(mockUpdatePhase.mock.calls.map((c) => c[2].baseVersion)).toEqual([
        0, 41, 42,
      ]);
      expect(mockDeletePhase).toHaveBeenLastCalledWith(mockPhase.id, {
        expectedVersion: 43,
        replay: { origin: "redo", originalTransactionId: "phase-delete-tx" },
      });
    });

    it("undo で削除前の createdAt と updatedAt を復元する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
      });
      mockDeletePhase.mockResolvedValue(true);
      mockCreatePhase.mockImplementation(async (input) =>
        withReceipt({
          ...mockPhase,
          id: input.id,
          version: input.version ?? 0,
        }),
      );

      await usePhaseStore.getState().deletePhase("phase-1");
      await useGlobalHistoryStore.getState().undo();

      expect(mockCreatePhase).toHaveBeenCalledWith(
        expect.objectContaining({
          id: mockPhase.id,
          version: 1,
          createdAt: mockPhase.createdAt,
          updatedAt: mockPhase.updatedAt,
        }),
        {
          replay: { origin: "undo", originalTransactionId: "phase-delete-tx" },
        },
      );

      await useGlobalHistoryStore.getState().redo();
      expect(mockDeletePhase).toHaveBeenLastCalledWith("phase-1", {
        expectedVersion: 1,
        replay: { origin: "redo", originalTransactionId: "phase-delete-tx" },
      });

      await useGlobalHistoryStore.getState().undo();
      expect(mockCreatePhase).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: mockPhase.id, version: 2 }),
        {
          replay: { origin: "undo", originalTransactionId: "phase-delete-tx" },
        },
      );
      expect(
        useExternalWriteStore.getState().reloadNonce[
          externalDocumentStateKey({
            kind: "codex",
            id: mockPhase.entryId,
            phaseId: mockPhase.id,
          })
        ],
      ).toBe(4);
    });

    it("OCC衝突時は削除せずstoreと履歴を維持する", async () => {
      const { PhaseVersionConflictError } = await import("./phaseOcc");
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [{ ...mockPhase, version: 4 }] },
      });
      mockDeletePhase.mockRejectedValue(
        new PhaseVersionConflictError("phase-1"),
      );

      await usePhaseStore.getState().deletePhase("phase-1");

      expect(usePhaseStore.getState().phasesByEntry["entry-1"]).toEqual([
        { ...mockPhase, version: 4 },
      ]);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });
  });

  describe("upsertDetailOverride", () => {
    it("overrideをupsertしてstoreに反映する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
      });
      mockPatchPhaseAggregate.mockResolvedValue({
        phase: { ...mockPhase, version: mockPhase.version + 1 },
        overrides: [mockOverride],
      });

      await usePhaseStore
        .getState()
        .upsertDetailOverride("phase-1", "def-1", "新しい値");

      expect(mockPatchPhaseAggregate).toHaveBeenCalledWith({
        phaseId: "phase-1",
        baseVersion: mockPhase.version,
        detailOverrides: [{ definitionId: "def-1", value: "新しい値" }],
      });
      expect(usePhaseStore.getState().detailOverrides["phase-1"]).toContain(
        mockOverride,
      );
    });
  });

  describe("deleteDetailOverride", () => {
    it("overrideを削除してstoreから除去する", async () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
        detailOverrides: { "phase-1": [mockOverride] },
      });
      mockPatchPhaseAggregate.mockResolvedValue({
        phase: { ...mockPhase, version: mockPhase.version + 1 },
        overrides: [],
      });

      await usePhaseStore.getState().deleteDetailOverride("phase-1", "def-1");

      expect(mockPatchPhaseAggregate).toHaveBeenCalledWith({
        phaseId: "phase-1",
        baseVersion: mockPhase.version,
        detailOverrides: [],
      });
      expect(usePhaseStore.getState().detailOverrides["phase-1"]).toEqual([]);
    });
  });

  describe("recomputeSceneOrder", () => {
    it("ノード配列からシーン順序を計算する", () => {
      usePhaseStore.getState().recomputeSceneOrder([mockScene]);

      expect(usePhaseStore.getState().globalSceneOrder.get("scene-1")).toBe(0);
    });

    it("空配列を渡すと空のMapになる", () => {
      usePhaseStore.getState().recomputeSceneOrder([]);

      expect(usePhaseStore.getState().globalSceneOrder.size).toBe(0);
    });

    it("story モード時: storyTimeOrder 順でインデックスを割り当てる", () => {
      usePhaseStore.getState().setResolutionMode("story");
      const scene1 = {
        ...mockScene,
        id: "s1",
        sortOrder: "a1",
        storyTimeOrder: "a2",
      };
      const scene2 = {
        ...mockScene,
        id: "s2",
        sortOrder: "a2",
        storyTimeOrder: "a1",
      };
      usePhaseStore.getState().recomputeSceneOrder([scene1, scene2]);

      expect(usePhaseStore.getState().globalSceneOrder.get("s2")).toBe(0);
      expect(usePhaseStore.getState().globalSceneOrder.get("s1")).toBe(1);
    });
  });

  describe("setResolutionMode", () => {
    it("モードを変更してノードをキャッシュして再計算する", () => {
      const scene1 = {
        ...mockScene,
        id: "s1",
        sortOrder: "a1",
        storyTimeOrder: "a2",
      };
      const scene2 = {
        ...mockScene,
        id: "s2",
        sortOrder: "a2",
        storyTimeOrder: "a1",
      };
      // まず reading モードでロード
      usePhaseStore.getState().recomputeSceneOrder([scene1, scene2]);
      expect(usePhaseStore.getState().globalSceneOrder.get("s1")).toBe(0); // reading order

      // story モードに切り替え → キャッシュ済みノードで再計算
      usePhaseStore.getState().setResolutionMode("story");
      expect(usePhaseStore.getState().globalSceneOrder.get("s2")).toBe(0); // story order
      expect(usePhaseStore.getState().globalSceneOrder.get("s1")).toBe(1);
    });

    it("モード変更後に recomputeSceneOrder を呼ぶと新モードで計算される", () => {
      const scene1 = {
        ...mockScene,
        id: "s1",
        sortOrder: "a1",
        storyTimeOrder: "a2",
      };
      const scene2 = {
        ...mockScene,
        id: "s2",
        sortOrder: "a2",
        storyTimeOrder: "a1",
      };
      usePhaseStore.getState().setResolutionMode("story");
      usePhaseStore.getState().recomputeSceneOrder([scene1, scene2]);

      expect(usePhaseStore.getState().globalSceneOrder.get("s2")).toBe(0);
    });

    it("reading モードに戻すと reading-order が復元される", () => {
      const scene1 = {
        ...mockScene,
        id: "s1",
        sortOrder: "a1",
        storyTimeOrder: "a2",
      };
      const scene2 = {
        ...mockScene,
        id: "s2",
        sortOrder: "a2",
        storyTimeOrder: "a1",
      };
      usePhaseStore.getState().recomputeSceneOrder([scene1, scene2]);
      usePhaseStore.getState().setResolutionMode("story");
      // story: s2=0, s1=1
      expect(usePhaseStore.getState().globalSceneOrder.get("s2")).toBe(0);

      usePhaseStore.getState().setResolutionMode("reading");
      // reading: s1=0, s2=1
      expect(usePhaseStore.getState().globalSceneOrder.get("s1")).toBe(0);
      expect(usePhaseStore.getState().globalSceneOrder.get("s2")).toBe(1);
    });
  });

  describe("resolveForScene", () => {
    it("フェーズなしの場合はBase stateを返す", () => {
      usePhaseStore.setState({
        phasesByEntry: {},
        globalSceneOrder: new Map([["scene-1", 0]]),
      });

      const entry = {
        id: "entry-1",
        projectId: "proj-1",
        parentId: null,
        type: "character",
        name: "アリス",
        summary: "主人公",
        content: "{}",
        icon: null,
        aliases: "[]",
        excludedAliases: "[]",
        readings: null,
        tagsCache: null,
        contextMode: "mentioned",
        childrenBudget: "compact",
        sourceChatMessageId: null,
        notes: null,
        version: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };

      usePhaseStore.getState().resolveForScene([entry], new Map(), "scene-1");

      const resolved = usePhaseStore.getState().getResolvedState("entry-1");
      expect(resolved).not.toBeNull();
      expect(resolved!.summary).toBe("主人公");
      expect(resolved!.appliedPhaseIds).toEqual([]);
    });

    it("currentSceneId=nullの場合はBase stateを返す", () => {
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [mockPhase] },
        globalSceneOrder: new Map([["scene-1", 0]]),
      });

      const entry = {
        id: "entry-1",
        projectId: "proj-1",
        parentId: null,
        type: "character",
        name: "アリス",
        summary: "元のsummary",
        content: "{}",
        icon: null,
        aliases: "[]",
        excludedAliases: "[]",
        readings: null,
        tagsCache: null,
        contextMode: "mentioned",
        childrenBudget: "compact",
        sourceChatMessageId: null,
        notes: null,
        version: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };

      usePhaseStore.getState().resolveForScene([entry], new Map(), null);

      const resolved = usePhaseStore.getState().getResolvedState("entry-1");
      expect(resolved!.summary).toBe("元のsummary");
      expect(resolved!.appliedPhaseIds).toEqual([]);
    });

    it("auto の部分設定では reading に倒して未来 Phase を適用しない", () => {
      const chapter1 = {
        ...mockScene,
        id: "chapter-1",
        sortOrder: "a0",
        storyTimeOrder: null,
      };
      const chapter8 = {
        ...mockScene,
        id: "chapter-8",
        sortOrder: "a1",
        storyTimeOrder: "a0",
      };
      const futurePhase = {
        ...mockPhase,
        id: "future",
        anchorNodeId: "chapter-8",
      };
      usePhaseStore.setState({
        phasesByEntry: { "entry-1": [futurePhase] },
        resolutionMode: "auto",
      });
      usePhaseStore.getState().recomputeSceneOrder([chapter1, chapter8]);

      const entry = {
        id: "entry-1",
        projectId: "proj-1",
        parentId: null,
        type: "character",
        name: "アリス",
        summary: "元のsummary",
        content: "{}",
        icon: null,
        aliases: "[]",
        excludedAliases: "[]",
        readings: null,
        tagsCache: null,
        contextMode: "mentioned",
        childrenBudget: "compact",
        sourceChatMessageId: null,
        notes: null,
        version: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };
      usePhaseStore.getState().resolveForScene([entry], new Map(), "chapter-1");

      const resolved = usePhaseStore.getState().getResolvedState("entry-1");
      expect(resolved?.summary).toBe("元のsummary");
      expect(resolved?.appliedPhaseIds).toEqual([]);
      expect(resolved?.axisUsed).toBe("reading");
      expect(resolved?.fallbackReason).toBe("auto-incomplete-story-coverage");
      expect(usePhaseStore.getState().sceneTimeIndex.liveSceneCount).toBe(2);
      expect(usePhaseStore.getState().sceneTimeIndex.scheduledSceneCount).toBe(
        1,
      );
    });
  });

  describe("getResolvedState", () => {
    it("存在しないentryIdはnullを返す", () => {
      const result = usePhaseStore.getState().getResolvedState("non-existent");
      expect(result).toBeNull();
    });
  });
});
