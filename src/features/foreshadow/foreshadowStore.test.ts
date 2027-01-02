import { Schema } from "@tiptap/pm/model";
import { toast } from "sonner";
import { sceneHtml } from "@/lib/__fixtures__/sceneBodies";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  reloadForeshadowsAfterCommit,
  useForeshadowStore,
} from "./foreshadowStore";
import type { ForeshadowRow, ForeshadowSetupRow } from "./types";
import { findMentionedEntries } from "@/features/codex/codexMatcher";
import { attachCreateResultMetadata } from "@/lib/createResultMetadata";
import { IpcInvokeError } from "@/lib/tauri";
import { debugLog } from "@/lib/debugLog";
import { getNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";

// ── Fixtures ────────────────────────────────────────────────────────

function makeRow(overrides: Partial<ForeshadowRow> = {}): ForeshadowRow {
  return {
    id: "f-1",
    projectId: "proj-1",
    title: "白鯨の前兆",
    intent: null,
    notes: null,
    payoffSceneId: null,
    payoffFromPos: null,
    payoffToPos: null,
    payoffConfirmed: false,
    abandoned: false,
    secret: false,
    loadBearing: null,
    version: 0,
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-01"),
    ...overrides,
  };
}

function makeSetup(
  overrides: Partial<ForeshadowSetupRow> = {},
): ForeshadowSetupRow {
  return {
    id: "s-1",
    foreshadowId: "f-1",
    sceneId: "scene-1",
    fromPos: 0,
    toPos: 5,
    kind: "designated_existing",
    strength: null,
    aiStrength: null,
    aiReasoning: null,
    attribution: "human",
    aiRationale: null,
    lastEvaluatedAt: null,
    isOrphan: false,
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-01"),
    ...overrides,
  };
}

function unknownCreateError(): IpcInvokeError {
  return new IpcInvokeError("foreshadow_create", {
    code: "IPC_TIMEOUT",
    message: "IPC timeout: foreshadow_create",
    retryable: true,
    outcome: "unknown",
  });
}

function makeDeleteReceipt(
  overrides: Partial<{
    entityId: string;
    projectId: string;
    version: number;
    changeEventUid: string;
    undoJournalId: string;
    maintenanceTransactionId: string;
  }> = {},
) {
  return {
    entityId: "f-1",
    projectId: "proj-1",
    version: 1,
    changeEventUid: "delete-event-1",
    undoJournalId: "delete-journal-1",
    maintenanceTransactionId: "delete-maintenance-tx-1",
    ...overrides,
  };
}

// ── Mocks ───────────────────────────────────────────────────────────

vi.mock("./api", () => ({
  listForeshadowsWithLabels: vi.fn(),
  createForeshadow: vi.fn(),
  deleteForeshadow: vi.fn(),
  listSetups: vi.fn(),
  deleteSetup: vi.fn(),
  discardOrphanSetup: vi.fn(),
  reanchorOrphanSetup: vi.fn(),
  reinsertOrphanSetup: vi.fn(),
  proposePastSetups: vi.fn(),
  auditChapter: vi.fn(),
  readAiVisibleForeshadowIds: vi.fn().mockResolvedValue(new Set(["f-1"])),
  detectRelatedCodex: vi.fn(),
}));

vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: { getState: vi.fn() },
}));

vi.mock("@/features/tree/store", () => ({
  useSceneStore: { getState: vi.fn() },
}));

const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({
  getNode,
  loadSceneContents: vi.fn(),
  saveSceneContent: vi.fn(),
}));

vi.mock("@/features/editor/editorSaveRegistry", () => ({
  saveScene: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
vi.mock("i18next", () => ({
  default: { t: (key: string, fallback?: string) => fallback ?? key },
}));
vi.mock("@/lib/debugLog", () => ({
  debugLog: { error: vi.fn() },
  errorDetail: vi.fn(),
  rootCause: vi.fn((e: unknown) => String(e)),
}));
vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
}));
vi.mock("@/lib/nativeMutationMetadata", () => ({
  getNativeMutationMetadata: vi.fn(() => ({
    maintenanceTransactionId: "foreshadow-test-transaction",
    undoJournalId: "foreshadow-test-journal",
  })),
}));
vi.mock("@/features/agent-writes/undoJournal", () => ({
  applyUndoJournal: vi.fn(),
}));

import {
  listForeshadowsWithLabels,
  createForeshadow,
  deleteForeshadow,
  listSetups,
  deleteSetup,
  discardOrphanSetup,
  reanchorOrphanSetup,
  reinsertOrphanSetup,
  proposePastSetups,
  auditChapter,
  detectRelatedCodex,
} from "./api";
import { loadSceneContents } from "@/features/tree/api";
import { saveScene } from "@/features/editor/editorSaveRegistry";
import {
  publishAuthoritativeForeshadowRows,
  publishForeshadowsMovedWithBody,
} from "./authoritativeRows";
import { useEditorStore } from "@/features/editor/editorStore";
import { useSceneStore } from "@/features/tree/store";
import { recordChangeEvent } from "@/features/timelapse/recorder";
import { applyUndoJournal } from "@/features/agent-writes/undoJournal";

const mockListForeshadowsWithLabels = vi.mocked(listForeshadowsWithLabels);
const mockCreateForeshadow = vi.mocked(createForeshadow);
const mockDeleteForeshadow = vi.mocked(deleteForeshadow);
const mockListSetups = vi.mocked(listSetups);
const mockDeleteSetup = vi.mocked(deleteSetup);
const mockDiscardOrphanSetup = vi.mocked(discardOrphanSetup);
const mockReanchorOrphanSetup = vi.mocked(reanchorOrphanSetup);
const mockReinsertOrphanSetup = vi.mocked(reinsertOrphanSetup);
const mockProposePastSetups = vi.mocked(proposePastSetups);
const mockAuditChapter = vi.mocked(auditChapter);
const mockDetectRelatedCodex = vi.mocked(detectRelatedCodex);
const mockLoadSceneContents = vi.mocked(loadSceneContents);
const mockSaveScene = vi.mocked(saveScene);
const mockApplyUndoJournal = vi.mocked(applyUndoJournal);
const mockUseEditorStore = vi.mocked(useEditorStore);
const mockUseSceneStore = vi.mocked(useSceneStore);

const bodySchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: {},
  },
});
const bodyDoc = (text: string) =>
  bodySchema.node("doc", null, [
    bodySchema.node("paragraph", null, [bodySchema.text(text)]),
  ]);

function makeEditorChainMock() {
  const run = vi.fn();
  const setMark = vi.fn(() => ({ run }));
  const setTextSelection = vi.fn(() => ({ setMark }));
  return {
    chain: vi.fn(() => ({ setTextSelection })),
    state: {
      selection: { from: 10, to: 20 },
      doc: bodyDoc("あ".repeat(30)),
    },
    _run: run,
    _setMark: setMark,
    _setTextSelection: setTextSelection,
  };
}

// ── Tests ───────────────────────────────────────────────────────────

describe("foreshadowStore", () => {
  beforeEach(() => {
    // 作成と再生の続きは、今の作品が行の作品と同じ時だけ一覧と履歴に入る。
    publishCurrentProjectId("proj-1");
    useWorkspaceStore.setState({ activeWorkspacePath: "workspace" });
    vi.clearAllMocks();
    mockCreateForeshadow.mockReset();
    mockApplyUndoJournal.mockReset().mockResolvedValue(undefined);
    useGlobalHistoryStore.getState().clear();
    useForeshadowStore.getState().resetForProject();
  });

  // ── load ──────────────────────────────────────────────────────────

  describe("load", () => {
    it("reads again after an outstanding pre-commit list settles", async () => {
      const result = {
        items: [{ ...makeRow(), label: "planned" as const, setupCount: 0 }],
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      };
      let finishEarlier!: (value: typeof result) => void;
      mockListForeshadowsWithLabels
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishEarlier = resolve;
            }),
        )
        .mockResolvedValueOnce(result);
      const before = useForeshadowStore.getState().load("proj-1");
      const after = reloadForeshadowsAfterCommit("proj-1", () => true);
      finishEarlier({ ...result, items: [] });
      await Promise.all([before, after]);
      expect(mockListForeshadowsWithLabels).toHaveBeenCalledTimes(2);
      expect(useForeshadowStore.getState().items).toEqual(result.items);
    });

    it("discards a completion read when its scope changes before the list arrives", async () => {
      let current = true;
      const item = { ...makeRow(), label: "planned" as const, setupCount: 0 };
      mockListForeshadowsWithLabels.mockImplementationOnce(async () => {
        current = false;
        return {
          items: [item],
          sceneInfoBySceneId: {},
          setupScenesByForeshadowId: {},
        };
      });
      await reloadForeshadowsAfterCommit("proj-1", () => current);
      expect(useForeshadowStore.getState().items).toEqual([]);
      expect(useForeshadowStore.getState().isLoading).toBe(false);
    });

    it("preserves a committed undo when only its refresh fails", async () => {
      mockListForeshadowsWithLabels.mockRejectedValueOnce(new Error("refresh"));
      await expect(
        reloadForeshadowsAfterCommit("proj-1", () => true, false),
      ).resolves.toBeUndefined();
      expect(toast.error).toHaveBeenCalled();
    });

    it("sets items from listForeshadowsWithLabels", async () => {
      const items = [
        { ...makeRow(), label: "planned" as const, setupCount: 0 },
      ];
      mockListForeshadowsWithLabels.mockResolvedValue({
        items,
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      });

      await useForeshadowStore.getState().load("proj-1");

      expect(mockListForeshadowsWithLabels).toHaveBeenCalledWith("proj-1");
      expect(useForeshadowStore.getState().items).toEqual(items);
      expect(useForeshadowStore.getState().isLoading).toBe(false);
    });

    it("clears loading state on failure", async () => {
      mockListForeshadowsWithLabels.mockRejectedValue(new Error("IPC timeout"));

      await useForeshadowStore.getState().load("proj-1");

      expect(useForeshadowStore.getState().items).toEqual([]);
      expect(useForeshadowStore.getState().isLoading).toBe(false);
    });

    it("shows a D2a refusal of the list as the load failure, keeping the previous items (DR-DA2B-R5)", async () => {
      const items = [
        { ...makeRow(), label: "planned" as const, setupCount: 0 },
      ];
      useForeshadowStore.setState({ items });
      vi.mocked(toast.error).mockClear();
      mockListForeshadowsWithLabels.mockRejectedValueOnce(
        new Error(
          "D2A_EGRESS_DENIED: plaintext-publication: route foreshadow_list_with_labels is unavailable",
        ),
      );

      await useForeshadowStore.getState().load("proj-1");

      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(toast.error).mock.calls[0][0])).not.toContain(
        "D2A_EGRESS_DENIED",
      );
      expect(useForeshadowStore.getState().items).toEqual(items);
      expect(mockListForeshadowsWithLabels).toHaveBeenCalledTimes(1);
    });

    it("lets lifecycle strict callers observe a shared load failure", async () => {
      const failure = new Error("foreshadow optional hydrate failed");
      mockListForeshadowsWithLabels.mockRejectedValueOnce(failure);

      const compatibleUiLoad = useForeshadowStore.getState().load("proj-1");
      const strictLifecycleLoad = useForeshadowStore
        .getState()
        .load("proj-1", { propagateError: true });
      const compatibleExpectation =
        expect(compatibleUiLoad).resolves.toBe(undefined);
      const strictExpectation =
        expect(strictLifecycleLoad).rejects.toBe(failure);

      await Promise.all([compatibleExpectation, strictExpectation]);
      expect(mockListForeshadowsWithLabels).toHaveBeenCalledTimes(1);
      expect(useForeshadowStore.getState().isLoading).toBe(false);
    });

    it("keeps a strict-first load authoritative when an ordinary caller joins", async () => {
      const failure = new Error("foreshadow strict-first hydrate failed");
      mockListForeshadowsWithLabels.mockRejectedValueOnce(failure);

      const strictLifecycleLoad = useForeshadowStore
        .getState()
        .load("proj-1", { propagateError: true });
      const compatibleUiLoad = useForeshadowStore.getState().load("proj-1");
      const strictExpectation =
        expect(strictLifecycleLoad).rejects.toBe(failure);
      const compatibleExpectation =
        expect(compatibleUiLoad).resolves.toBe(undefined);

      await Promise.all([strictExpectation, compatibleExpectation]);
      expect(mockListForeshadowsWithLabels).toHaveBeenCalledTimes(1);
      expect(useForeshadowStore.getState().isLoading).toBe(false);
    });

    it("does not publish a load invalidated by a Project reset", async () => {
      let resolveOldLoad!: (
        value: Awaited<ReturnType<typeof listForeshadowsWithLabels>>,
      ) => void;
      const currentItem = {
        ...makeRow({ id: "current-foreshadow" }),
        label: "planned" as const,
        setupCount: 0,
      };
      mockListForeshadowsWithLabels
        .mockReturnValueOnce(
          new Promise((resolve) => {
            resolveOldLoad = resolve;
          }),
        )
        .mockResolvedValueOnce({
          items: [currentItem],
          sceneInfoBySceneId: {},
          setupScenesByForeshadowId: {},
        });

      const oldLoad = useForeshadowStore.getState().load("proj-old");
      useForeshadowStore.getState().resetForProject();
      await useForeshadowStore.getState().load("proj-current");
      resolveOldLoad({
        items: [
          {
            ...makeRow({ id: "old-foreshadow" }),
            label: "planned",
            setupCount: 0,
          },
        ],
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      });
      await oldLoad;

      expect(useForeshadowStore.getState().items).toEqual([currentItem]);
      expect(useForeshadowStore.getState().isLoading).toBe(false);
    });
  });

  // ── create ────────────────────────────────────────────────────────

  describe("create", () => {
    async function createWithoutLineage() {
      const metadata = vi.mocked(getNativeMutationMetadata, { partial: true });
      const original = metadata.getMockImplementation()!;
      metadata.mockImplementation(() => ({}));
      try {
        const row = makeRow();
        mockCreateForeshadow.mockResolvedValue(row);
        return await useForeshadowStore.getState().create(row);
      } finally {
        metadata.mockImplementation(original);
      }
    }

    it("作成の確定後に系譜が無くても、作成は成功として返り、一覧に入る", async () => {
      const item = await createWithoutLineage();
      expect(item.id).toBe("f-1");
      expect(useForeshadowStore.getState().items).toEqual([item]);
    });

    it("系譜が無い作成は、取り消しの記録を積まず、警告の記録だけを残す", async () => {
      await createWithoutLineage();
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(debugLog.error).toHaveBeenCalledExactlyOnceWith(
        "ForeshadowStore",
        "create lineage missing",
      );
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("returns ForeshadowWithLabel and prepends to items", async () => {
      const row = makeRow();
      mockCreateForeshadow.mockResolvedValue(row);
      useForeshadowStore.setState({
        items: [
          { ...makeRow({ id: "f-existing" }), label: "planned", setupCount: 0 },
        ],
      });

      const result = await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "白鯨の前兆",
        intent: null,
        loadBearing: null,
      });

      expect(result.id).toBe("f-1");
      expect(result.label).toBe("planned");
      expect(result.setupCount).toBe(0);

      const items = useForeshadowStore.getState().items;
      expect(items[0].id).toBe("f-1");
      expect(items[1].id).toBe("f-existing");
    });

    it("throws and does not modify items on API failure", async () => {
      mockCreateForeshadow.mockRejectedValue(new Error("DB error"));

      await expect(
        useForeshadowStore.getState().create({
          projectId: "proj-1",
          title: "失敗",
          intent: null,
          loadBearing: null,
        }),
      ).rejects.toThrow("DB error");

      expect(useForeshadowStore.getState().items).toEqual([]);
    });

    it("削除済み request replay を items/history に幽霊復活させない", async () => {
      const existing = {
        ...makeRow({ id: "f-existing" }),
        label: "planned" as const,
        setupCount: 0,
      };
      useForeshadowStore.setState({ items: [existing] });
      mockCreateForeshadow.mockResolvedValue(
        attachCreateResultMetadata(makeRow(), {
          __idempotency: { replayed: true, entityPresent: false },
        }),
      );

      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "遅延リトライ",
        intent: null,
        loadBearing: null,
      });

      expect(useForeshadowStore.getState().items).toEqual([existing]);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });

    it("現存する exact replay は既存 item/history を重複させない", async () => {
      const existing = {
        ...makeRow(),
        label: "planned" as const,
        setupCount: 0,
      };
      useForeshadowStore.setState({ items: [existing] });
      mockCreateForeshadow.mockResolvedValue(
        attachCreateResultMetadata(makeRow(), {
          __idempotency: { replayed: true, entityPresent: true },
        }),
      );

      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "同一リトライ",
        intent: null,
        loadBearing: null,
      });

      expect(useForeshadowStore.getState().items).toEqual([existing]);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    });

    it("lost response の現存 replay は未掲載 item だけ公開し history は増やさない", async () => {
      mockCreateForeshadow.mockResolvedValue(
        attachCreateResultMetadata(makeRow(), {
          __idempotency: { replayed: true, entityPresent: true },
        }),
      );

      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "応答喪失リトライ",
        intent: null,
        loadBearing: null,
      });

      expect(useForeshadowStore.getState().items.map(({ id }) => id)).toEqual([
        "f-1",
      ]);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
      expect(recordChangeEvent).not.toHaveBeenCalled();
    });

    it("unknown 後の明示リトライは同じ request ID を再利用し、成功後は解放する", async () => {
      mockCreateForeshadow
        .mockRejectedValueOnce(unknownCreateError())
        .mockImplementationOnce(async (data) =>
          attachCreateResultMetadata(
            makeRow({ id: data.id, title: data.title }),
            {
              __idempotency: { replayed: true, entityPresent: true },
            },
          ),
        )
        .mockImplementationOnce(async (data) =>
          makeRow({ id: data.id, title: data.title }),
        );
      const input = {
        projectId: "proj-1",
        title: "応答喪失",
        intent: null,
        loadBearing: null,
      };

      await expect(
        useForeshadowStore.getState().create(input),
      ).rejects.toBeInstanceOf(IpcInvokeError);
      await useForeshadowStore.getState().create(input);

      const [firstPayload] = mockCreateForeshadow.mock.calls[0];
      const [retryPayload] = mockCreateForeshadow.mock.calls[1];
      expect(retryPayload).toEqual(firstPayload);
      expect(firstPayload.id).toBeTruthy();
      expect(
        useForeshadowStore
          .getState()
          .items.filter(({ id }) => id === firstPayload.id),
      ).toHaveLength(1);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
      expect(recordChangeEvent).not.toHaveBeenCalled();

      await useForeshadowStore.getState().create(input);
      const [afterSuccessPayload] = mockCreateForeshadow.mock.calls[2];
      expect(afterSuccessPayload.id).not.toBe(firstPayload.id);
    });

    it("unknown 後に payload を変更すると保留 request ID を解放する", async () => {
      mockCreateForeshadow
        .mockRejectedValueOnce(unknownCreateError())
        .mockImplementationOnce(async (data) =>
          makeRow({ id: data.id, title: data.title }),
        );

      await expect(
        useForeshadowStore.getState().create({
          projectId: "proj-1",
          title: "変更前",
          intent: null,
          loadBearing: null,
        }),
      ).rejects.toBeInstanceOf(IpcInvokeError);
      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "変更後",
        intent: null,
        loadBearing: null,
      });

      const [firstPayload] = mockCreateForeshadow.mock.calls[0];
      const [changedPayload] = mockCreateForeshadow.mock.calls[1];
      expect(changedPayload.title).toBe("変更後");
      expect(changedPayload.id).not.toBe(firstPayload.id);
    });

    it("異なる unknown create を並べても各 Foreshadow の retry ID を保持する", async () => {
      mockCreateForeshadow
        .mockRejectedValueOnce(unknownCreateError())
        .mockRejectedValueOnce(unknownCreateError())
        .mockImplementationOnce(async (data) =>
          attachCreateResultMetadata(
            makeRow({ id: data.id, title: data.title }),
            {
              __idempotency: { replayed: true, entityPresent: true },
            },
          ),
        );
      const first = {
        projectId: "proj-1",
        title: "first",
        intent: null,
        loadBearing: null,
      };
      const second = { ...first, title: "second" };

      await expect(
        useForeshadowStore.getState().create(first),
      ).rejects.toBeInstanceOf(IpcInvokeError);
      await expect(
        useForeshadowStore.getState().create(second),
      ).rejects.toBeInstanceOf(IpcInvokeError);
      await useForeshadowStore.getState().create(first);

      const [firstPayload] = mockCreateForeshadow.mock.calls[0];
      const [secondPayload] = mockCreateForeshadow.mock.calls[1];
      const [firstRetryPayload] = mockCreateForeshadow.mock.calls[2];
      expect(firstRetryPayload).toEqual(firstPayload);
      expect(secondPayload.id).not.toBe(firstPayload.id);
    });

    it("create history は delete journal を undo/redo 方向で再生する", async () => {
      let created = makeRow();
      mockCreateForeshadow.mockImplementation(async (data) => {
        created = makeRow({ id: data.id, title: data.title });
        return created;
      });
      mockDeleteForeshadow.mockImplementation(async (id, _version, projectId) =>
        makeDeleteReceipt({ entityId: id, projectId }),
      );
      mockListForeshadowsWithLabels.mockImplementation(async () => ({
        items: [{ ...created, label: "planned", setupCount: 0 }],
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      }));

      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "redo cycle",
        intent: null,
        loadBearing: null,
      });
      const history = useGlobalHistoryStore.getState();
      await history.undo();
      await history.redo();
      await history.undo();
      await history.redo();

      expect(mockCreateForeshadow).toHaveBeenCalledTimes(1);
      expect(mockDeleteForeshadow).toHaveBeenCalledTimes(1);
      expect(mockApplyUndoJournal.mock.calls).toEqual([
        ["delete-journal-1", "undo"],
        ["delete-journal-1", "redo"],
        ["delete-journal-1", "undo"],
      ]);
      expect(useForeshadowStore.getState().items).toHaveLength(1);
    });

    it("create history redo は authoritative reload で行不在なら失敗する", async () => {
      mockCreateForeshadow.mockImplementationOnce(async (data) =>
        makeRow({ id: data.id, title: data.title }),
      );
      mockDeleteForeshadow.mockImplementation(async (id, _version, projectId) =>
        makeDeleteReceipt({ entityId: id, projectId }),
      );
      mockListForeshadowsWithLabels.mockResolvedValue({
        items: [],
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      });

      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "deleted replay",
        intent: null,
        loadBearing: null,
      });
      await useGlobalHistoryStore.getState().undo();
      await expect(useGlobalHistoryStore.getState().redo()).rejects.toThrow(
        "foreshadow create redo restore is missing",
      );

      expect(useForeshadowStore.getState().items).toEqual([]);
    });
  });

  // ── remove ────────────────────────────────────────────────────────

  describe("remove", () => {
    it("一覧の仕込みがゼロでも削除応答に結びがあればゴミ箱に入れる", async () => {
      const enqueue = vi
        .spyOn(useTrashBinStore.getState(), "enqueuePending")
        .mockReturnValue(true);
      try {
        const receipt = { ...makeDeleteReceipt(), linkCount: 1 };
        mockDeleteForeshadow.mockResolvedValue(receipt);
        useForeshadowStore.setState({
          items: [{ ...makeRow(), label: "planned", setupCount: 0 }],
        });
        await useForeshadowStore.getState().remove("f-1");
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue.mock.calls[0][0].payload).not.toHaveProperty(
          "linkCount",
        );
      } finally {
        enqueue.mockRestore();
      }
    });

    it("removes item from list on success", async () => {
      mockDeleteForeshadow.mockResolvedValue(makeDeleteReceipt());
      useForeshadowStore.setState({
        items: [
          { ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 },
          { ...makeRow({ id: "f-2" }), label: "seeded", setupCount: 1 },
        ],
      });

      await useForeshadowStore.getState().remove("f-1");

      const items = useForeshadowStore.getState().items;
      expect(items).toHaveLength(1);
      expect(items[0].id).toBe("f-2");
    });

    it("keeps items unchanged on API failure", async () => {
      mockDeleteForeshadow.mockRejectedValue(new Error("DB error"));
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 }],
      });

      await useForeshadowStore.getState().remove("f-1");

      expect(useForeshadowStore.getState().items).toHaveLength(1);
    });

    it("delete history は同じ delete journal を undo/redo 方向で再生する", async () => {
      const codexLinkDirtyAt = new Date("2024-01-02T03:04:05.000Z");
      const existing = {
        ...makeRow({
          intent: "restore me",
          secret: false,
          codexLinkDirtyAt,
        }),
        label: "planned" as const,
        setupCount: 0,
      };
      useForeshadowStore.setState({ items: [existing] });
      mockDeleteForeshadow.mockResolvedValue(
        makeDeleteReceipt({ entityId: existing.id }),
      );
      mockListForeshadowsWithLabels.mockResolvedValue({
        items: [existing],
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      });

      await useForeshadowStore.getState().remove(existing.id);
      const history = useGlobalHistoryStore.getState();
      await history.undo();
      await history.redo();
      await history.undo();

      expect(mockCreateForeshadow).not.toHaveBeenCalled();
      expect(mockApplyUndoJournal.mock.calls).toEqual([
        ["delete-journal-1", "undo"],
        ["delete-journal-1", "redo"],
        ["delete-journal-1", "undo"],
      ]);
      expect(useForeshadowStore.getState().items).toHaveLength(1);
    });

    it("復元先に子があると削除の取り消しだけを外し、全体の履歴は消さない", async () => {
      const history = useGlobalHistoryStore.getState();
      const undo = vi.fn(async () => {});
      history.push({
        kind: "snippets",
        label: "前の操作",
        undo,
        redo: async () => {},
      });
      useForeshadowStore.setState({
        items: [{ ...makeRow(), label: "planned", setupCount: 1 }],
      });
      mockDeleteForeshadow.mockResolvedValueOnce(makeDeleteReceipt());
      await useForeshadowStore.getState().remove("f-1");
      mockApplyUndoJournal.mockRejectedValueOnce(
        new Error("foreshadow version conflict during journal restore"),
      );
      const clear = vi.fn(history.clear);
      useGlobalHistoryStore.setState({ clear });
      try {
        await history.undo();
        expect(mockApplyUndoJournal).toHaveBeenCalledWith(
          "delete-journal-1",
          "undo",
        );
        expect(clear).not.toHaveBeenCalled();
        expect(useGlobalHistoryStore.getState().future).toEqual([]);
        await history.undo();
        expect(undo).toHaveBeenCalledOnce();
      } finally {
        useGlobalHistoryStore.setState({ clear: history.clear });
      }
    });

    it("delete history undo は authoritative reload で行不在なら失敗する", async () => {
      const existing = {
        ...makeRow({ intent: "restore me" }),
        label: "planned" as const,
        setupCount: 0,
      };
      useForeshadowStore.setState({ items: [existing] });
      mockDeleteForeshadow.mockResolvedValue(
        makeDeleteReceipt({ entityId: existing.id }),
      );
      mockListForeshadowsWithLabels.mockResolvedValue({
        items: [],
        sceneInfoBySceneId: {},
        setupScenesByForeshadowId: {},
      });

      await useForeshadowStore.getState().remove(existing.id);
      await expect(useGlobalHistoryStore.getState().undo()).rejects.toThrow(
        "foreshadow delete undo restore is missing",
      );

      expect(useForeshadowStore.getState().items).toEqual([]);
    });
  });

  // 窓の中の本物の切替では Timelapse の門が undo journal の再生を断るため、
  // 作品の切替は現在の作品の差し替えで模す（本物の切替を通す試験は
  // features/project/staleContinuationGuard.test.tsx）。
  describe("undo journal の再生の続きが作品の切替をまたぐ", () => {
    function holdReplay() {
      let release!: () => void;
      mockApplyUndoJournal.mockReturnValueOnce(
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
      );
      return () => release();
    }
    function switchProject() {
      useForeshadowStore.getState().resetForProject();
      publishCurrentProjectId("proj-other");
    }

    it("作成のやり直し: 前の作品を読み直さず、失敗にしない", async () => {
      mockCreateForeshadow.mockResolvedValue(makeRow());
      mockDeleteForeshadow.mockResolvedValue(makeDeleteReceipt());
      await useForeshadowStore.getState().create({
        projectId: "proj-1",
        title: "白鯨の前兆",
        intent: null,
        loadBearing: null,
      });
      await useGlobalHistoryStore.getState().undo();
      const release = holdReplay();

      const redoing = useGlobalHistoryStore.getState().future[0]!.redo();
      switchProject();
      release();
      await redoing;

      expect(mockListForeshadowsWithLabels).not.toHaveBeenCalled();
      expect(useForeshadowStore.getState().items).toEqual([]);
    });

    it("削除の取り消し: 前の作品を読み直さず、失敗にしない", async () => {
      useForeshadowStore.setState({
        items: [{ ...makeRow(), label: "planned", setupCount: 0 }],
      });
      mockDeleteForeshadow.mockResolvedValue(makeDeleteReceipt());
      await useForeshadowStore.getState().remove("f-1");
      const release = holdReplay();

      const undoing = useGlobalHistoryStore.getState().past.at(-1)!.undo();
      switchProject();
      release();
      await undoing;

      expect(mockListForeshadowsWithLabels).not.toHaveBeenCalled();
      expect(useForeshadowStore.getState().items).toEqual([]);
    });
  });

  // ── loadSetups ────────────────────────────────────────────────────

  describe("loadSetups", () => {
    it("populates setupsByForeshadowId for the given id", async () => {
      const setup = makeSetup({ id: "s-1", foreshadowId: "f-1" });
      mockListSetups.mockResolvedValue([setup]);

      await useForeshadowStore.getState().loadSetups("f-1");

      expect(useForeshadowStore.getState().setupsByForeshadowId["f-1"]).toEqual(
        [setup],
      );
    });

    it("stores empty array when no setups exist", async () => {
      mockListSetups.mockResolvedValue([]);

      await useForeshadowStore.getState().loadSetups("f-1");

      expect(useForeshadowStore.getState().setupsByForeshadowId["f-1"]).toEqual(
        [],
      );
    });

    it("does not affect other foreshadow entries", async () => {
      const setupA = makeSetup({ id: "s-a", foreshadowId: "f-a" });
      useForeshadowStore.setState({
        setupsByForeshadowId: { "f-a": [setupA] },
      });
      mockListSetups.mockResolvedValue([]);

      await useForeshadowStore.getState().loadSetups("f-b");

      expect(useForeshadowStore.getState().setupsByForeshadowId["f-a"]).toEqual(
        [setupA],
      );
    });

    it("silently swallows API errors without modifying state", async () => {
      mockListSetups.mockRejectedValue(new Error("DB error"));
      useForeshadowStore.setState({ setupsByForeshadowId: {} });

      await useForeshadowStore.getState().loadSetups("f-1");

      expect(
        useForeshadowStore.getState().setupsByForeshadowId["f-1"],
      ).toBeUndefined();
    });
  });

  // ── a body write moved the setups ─────────────────────────────────

  describe("foreshadows moved with a body", () => {
    const live = makeSetup({ id: "s-1", foreshadowId: "f-1" });
    const shownWith = (setups: ForeshadowSetupRow[]) =>
      useForeshadowStore.setState({
        items: [
          { ...makeRow({ id: "f-1", version: 3 }), label: "x", setupCount: 9 },
        ] as never,
        setupsByForeshadowId: { "f-1": setups },
      });
    const shown = () => useForeshadowStore.getState();

    it("reads the shown setups again and counts them", async () => {
      const orphaned = { ...live, isOrphan: true };
      shownWith([live]);
      mockListSetups.mockResolvedValue([orphaned]);

      publishAuthoritativeForeshadowRows(
        [makeRow({ id: "f-1", version: 4 })],
        true,
      );
      await vi.waitFor(() => expect(shown().items[0]!.setupCount).toBe(0));

      expect(shown().setupsByForeshadowId["f-1"]).toEqual([orphaned]);
      expect(shown().items[0]).toMatchObject({ version: 4 });
      expect(shown().items[0]!.label).not.toBe("x");
    });

    it("reads nothing for an unchanged foreshadow or a list that is not shown", async () => {
      shownWith([live]);
      publishAuthoritativeForeshadowRows(
        [makeRow({ id: "f-1", version: 3 })],
        true,
      );
      useForeshadowStore.setState({ setupsByForeshadowId: {} });
      publishAuthoritativeForeshadowRows(
        [makeRow({ id: "f-1", version: 4 })],
        true,
      );
      await Promise.resolve();
      expect(mockListSetups).not.toHaveBeenCalled();
    });

    it("takes the rows a native body write returns, when it returns any", async () => {
      shownWith([live]);
      mockListSetups.mockResolvedValue([live]);
      publishForeshadowsMovedWithBody(null);
      publishForeshadowsMovedWithBody({ version: 5 });
      expect(shown().items[0]!.version).toBe(3);

      publishForeshadowsMovedWithBody({
        foreshadowRows: [makeRow({ id: "f-1", version: 4 })],
      });
      expect(shown().items[0]!.version).toBe(4);
      await vi.waitFor(() =>
        expect(mockListSetups).toHaveBeenCalledWith("f-1"),
      );
    });
  });

  // ── removeSetup ───────────────────────────────────────────────────

  describe("removeSetup", () => {
    it("removes the setup row from setupsByForeshadowId", async () => {
      const s1 = makeSetup({ id: "s-1", foreshadowId: "f-1" });
      const s2 = makeSetup({ id: "s-2", foreshadowId: "f-1" });
      mockDiscardOrphanSetup.mockResolvedValue(
        makeRow({ id: "f-1", version: 1 }),
      );
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "seeded", setupCount: 2 }],
        setupsByForeshadowId: { "f-1": [s1, s2] },
      });

      await useForeshadowStore.getState().removeSetup("s-1", "f-1");

      expect(useForeshadowStore.getState().setupsByForeshadowId["f-1"]).toEqual(
        [s2],
      );
      expect(mockDiscardOrphanSetup).toHaveBeenCalledWith("s-1", 0);
      expect(mockDeleteSetup).not.toHaveBeenCalled();
    });

    it("keeps other foreshadow entries untouched", async () => {
      const sa = makeSetup({ id: "s-a", foreshadowId: "f-a" });
      const sb = makeSetup({ id: "s-b", foreshadowId: "f-b" });
      mockDiscardOrphanSetup.mockResolvedValue(
        makeRow({ id: "f-b", version: 1 }),
      );
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-b" }), label: "seeded", setupCount: 1 }],
        setupsByForeshadowId: { "f-a": [sa], "f-b": [sb] },
      });

      await useForeshadowStore.getState().removeSetup("s-b", "f-b");

      expect(useForeshadowStore.getState().setupsByForeshadowId["f-a"]).toEqual(
        [sa],
      );
    });

    it("saves the open scene first, so an unsaved undo is seen", async () => {
      const order: string[] = [];
      mockSaveScene.mockImplementationOnce(async (sceneId) => {
        order.push("save " + sceneId);
      });
      mockDiscardOrphanSetup.mockImplementation(async () => {
        order.push("discard");
        return makeRow({ id: "f-1", version: 1 });
      });
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "seeded", setupCount: 1 }],
        setupsByForeshadowId: {
          "f-1": [
            makeSetup({ id: "s-1", foreshadowId: "f-1", sceneId: "scene-1" }),
          ],
        },
      });

      await useForeshadowStore.getState().removeSetup("s-1", "f-1");

      expect(order).toEqual(["save scene-1", "discard"]);
    });

    it("shows the setup as it is stored when the discard is refused", async () => {
      const { toast } = await import("sonner");
      const shown = makeSetup({
        id: "s-1",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const stored = makeSetup({
        id: "s-1",
        foreshadowId: "f-1",
        isOrphan: false,
      });
      mockDiscardOrphanSetup.mockRejectedValue(
        new Error("FORESHADOW_SETUP_NOT_ORPHANED"),
      );
      mockListSetups.mockResolvedValue([stored]);
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "seeded", setupCount: 1 }],
        setupsByForeshadowId: { "f-1": [shown] },
      });

      await useForeshadowStore.getState().removeSetup("s-1", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(useForeshadowStore.getState().setupsByForeshadowId["f-1"]).toEqual(
        [stored],
      );
    });
  });

  // ── reanchorSetup ─────────────────────────────────────────────────

  describe("reanchorSetup", () => {
    it("shows toast and returns if no editor open", async () => {
      const { toast } = await import("sonner");
      mockUseEditorStore.getState.mockReturnValue({ editor: null } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "scene-1",
      } as never);

      await useForeshadowStore.getState().reanchorSetup("s-1", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(mockReanchorOrphanSetup).not.toHaveBeenCalled();
    });

    it("shows toast and returns if selection is empty (from === to)", async () => {
      const { toast } = await import("sonner");
      const editor = makeEditorChainMock();
      editor.state.selection = { from: 5, to: 5 };
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "scene-1",
      } as never);

      await useForeshadowStore.getState().reanchorSetup("s-1", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(mockReanchorOrphanSetup).not.toHaveBeenCalled();
    });

    it("calls reanchorOrphanSetup with correct anchor and updates state", async () => {
      const orphanSetup = makeSetup({
        id: "s-1",
        foreshadowId: "f-1",
        isOrphan: true,
        sceneId: "old-scene",
      });
      const editor = makeEditorChainMock();
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "scene-new",
      } as never);
      mockReanchorOrphanSetup.mockResolvedValue(
        makeRow({ id: "f-1", version: 1 }),
      );
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 }],
        setupsByForeshadowId: { "f-1": [orphanSetup] },
      });

      await useForeshadowStore.getState().reanchorSetup("s-1", "f-1");

      expect(mockReanchorOrphanSetup).toHaveBeenCalledWith(
        "s-1",
        {
          sceneId: "scene-new",
          fromPos: 10,
          toPos: 20,
        },
        0,
      );
      const setups = useForeshadowStore.getState().setupsByForeshadowId["f-1"];
      const updated = setups?.find((s) => s.id === "s-1");
      expect(updated?.isOrphan).toBe(false);
      expect(updated?.sceneId).toBe("scene-new");
    });

    it("calls editor.chain setMark after successful reanchor", async () => {
      const orphanSetup = makeSetup({
        id: "s-1",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const editor = makeEditorChainMock();
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);
      mockReanchorOrphanSetup.mockResolvedValue(
        makeRow({ id: "f-1", version: 1 }),
      );
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 }],
        setupsByForeshadowId: { "f-1": [orphanSetup] },
      });

      await useForeshadowStore.getState().reanchorSetup("s-1", "f-1");

      expect(editor.chain).toHaveBeenCalled();
      expect(editor._setMark).toHaveBeenCalledWith("foreshadowSetup", {
        setupId: "s-1",
        foreshadowId: "f-1",
        baseVersion: 1,
      });
      expect(editor._run).toHaveBeenCalled();
    });

    it("shows toast and keeps state on API failure", async () => {
      const { toast } = await import("sonner");
      const orphanSetup = makeSetup({
        id: "s-1",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const editor = makeEditorChainMock();
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);
      mockReanchorOrphanSetup.mockRejectedValue(new Error("Tauri error"));
      useForeshadowStore.setState({
        setupsByForeshadowId: { "f-1": [orphanSetup] },
      });

      await useForeshadowStore.getState().reanchorSetup("s-1", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(
        useForeshadowStore.getState().setupsByForeshadowId["f-1"]?.[0]
          ?.isOrphan,
      ).toBe(true);
    });
  });

  it.each(["reanchorSetup", "reinsertSetup"] as const)(
    "%s takes the whole character when the selection ends inside it",
    async (action) => {
      const editor = makeEditorChainMock();
      // 「𠮷」は 2〜4。
      editor.state = {
        selection: { from: 3, to: 5 },
        doc: bodyDoc("あ𠮷いう"),
      };
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);
      const orphan = makeSetup({
        id: "s-1",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const row = makeRow({ id: "f-1", version: 1 });
      mockReanchorOrphanSetup.mockResolvedValue(row);
      mockReinsertOrphanSetup.mockResolvedValue({
        setup: { ...orphan, id: "s-2" },
        foreshadow: row,
      });
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 }],
        setupsByForeshadowId: { "f-1": [orphan] },
      });

      await useForeshadowStore.getState()[action]("s-1", "f-1");

      const write =
        action === "reanchorSetup"
          ? mockReanchorOrphanSetup
          : mockReinsertOrphanSetup;
      expect(write).toHaveBeenCalledWith(
        "s-1",
        { sceneId: "sc-1", fromPos: 2, toPos: 5 },
        0,
      );
      expect(editor._setTextSelection).toHaveBeenCalledWith({ from: 2, to: 5 });
      expect(
        useForeshadowStore.getState().setupsByForeshadowId["f-1"]?.[0],
      ).toMatchObject({ fromPos: 2, toPos: 5 });
    },
  );

  // ── reinsertSetup ─────────────────────────────────────────────────

  describe("reinsertSetup", () => {
    it("shows toast and returns if no editor open", async () => {
      const { toast } = await import("sonner");
      mockUseEditorStore.getState.mockReturnValue({ editor: null } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);

      await useForeshadowStore.getState().reinsertSetup("s-1", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(mockReinsertOrphanSetup).not.toHaveBeenCalled();
    });

    it("shows toast and returns if selection is empty", async () => {
      const { toast } = await import("sonner");
      const editor = makeEditorChainMock();
      editor.state.selection = { from: 3, to: 3 };
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);

      await useForeshadowStore.getState().reinsertSetup("s-1", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(mockReinsertOrphanSetup).not.toHaveBeenCalled();
    });

    it("calls reinsertOrphanSetup and replaces orphan with new setup in state", async () => {
      const orphanSetup = makeSetup({
        id: "s-old",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const newSetup = makeSetup({
        id: "s-new",
        foreshadowId: "f-1",
        isOrphan: false,
        sceneId: "sc-1",
        fromPos: 10,
        toPos: 20,
      });
      const editor = makeEditorChainMock();
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);
      mockReinsertOrphanSetup.mockResolvedValue({
        setup: newSetup,
        foreshadow: makeRow({ id: "f-1", version: 1 }),
      });
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 }],
        setupsByForeshadowId: { "f-1": [orphanSetup] },
      });

      await useForeshadowStore.getState().reinsertSetup("s-old", "f-1");

      const setups = useForeshadowStore.getState().setupsByForeshadowId["f-1"];
      expect(setups?.some((s) => s.id === "s-old")).toBe(false);
      expect(setups?.some((s) => s.id === "s-new")).toBe(true);
    });

    it("calls editor.chain setMark with new id after successful reinsert", async () => {
      const orphanSetup = makeSetup({
        id: "s-old",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const newSetup = makeSetup({
        id: "s-new",
        foreshadowId: "f-1",
        isOrphan: false,
      });
      const editor = makeEditorChainMock();
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);
      mockReinsertOrphanSetup.mockResolvedValue({
        setup: newSetup,
        foreshadow: makeRow({ id: "f-1", version: 1 }),
      });
      useForeshadowStore.setState({
        items: [{ ...makeRow({ id: "f-1" }), label: "planned", setupCount: 0 }],
        setupsByForeshadowId: { "f-1": [orphanSetup] },
      });

      await useForeshadowStore.getState().reinsertSetup("s-old", "f-1");

      expect(editor._setMark).toHaveBeenCalledWith("foreshadowSetup", {
        setupId: "s-new",
        foreshadowId: "f-1",
        baseVersion: 1,
      });
      expect(editor._run).toHaveBeenCalled();
    });

    it("shows toast and keeps state on API failure", async () => {
      const { toast } = await import("sonner");
      const orphanSetup = makeSetup({
        id: "s-old",
        foreshadowId: "f-1",
        isOrphan: true,
      });
      const editor = makeEditorChainMock();
      mockUseEditorStore.getState.mockReturnValue({ editor } as never);
      mockUseSceneStore.getState.mockReturnValue({
        activeSceneId: "sc-1",
      } as never);
      mockReinsertOrphanSetup.mockRejectedValue(new Error("Tauri error"));
      useForeshadowStore.setState({
        setupsByForeshadowId: { "f-1": [orphanSetup] },
      });

      await useForeshadowStore.getState().reinsertSetup("s-old", "f-1");

      expect(toast.error).toHaveBeenCalled();
      expect(
        useForeshadowStore.getState().setupsByForeshadowId["f-1"]?.[0]?.id,
      ).toBe("s-old");
    });
  });

  // ── proposeSetups ─────────────────────────────────────────────────

  describe("proposeSetups", () => {
    function makeSceneNode(
      id: string,
      sortOrder: string,
      parentId: string | null = null,
    ) {
      return {
        id,
        nodeType: "scene",
        title: `title-${id}`,
        sortOrder,
        parentId,
      };
    }

    beforeEach(() => {
      useForeshadowStore.setState({
        items: [
          {
            ...makeRow({ id: "f-1", payoffSceneId: "scene-payoff" }),
            label: "planned",
            setupCount: 0,
          },
        ],
        proposeResults: {},
      });
      mockLoadSceneContents.mockImplementation((ids: string[]) =>
        Promise.resolve(new Map(ids.map((id) => [id, `body-${id}`]))),
      );
      mockDetectRelatedCodex.mockResolvedValue([]);
      mockProposePastSetups.mockResolvedValue([]);
      mockSaveScene.mockResolvedValue(undefined);
    });

    it("回収が除外ノートなら本文を取得せず提案を終了する", async () => {
      getNode.mockResolvedValueOnce({
        nodeType: "note",
        contextMode: "hidden",
      });
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [],
        activeSceneId: null,
      } as never);
      await useForeshadowStore.getState().proposeSetups("f-1");
      expect(getNode).toHaveBeenCalledWith("scene-payoff", "ai");
      expect(mockLoadSceneContents).not.toHaveBeenCalled();
      expect(mockProposePastSetups).not.toHaveBeenCalled();
      expect(toast.info).toHaveBeenCalledWith("inlineAi.noteHidden", {
        id: "inlineAi.noteHidden",
      });
    });

    it("pastScenes を sortOrder 順に整列し、orderIndex に実際の物語順を渡す", async () => {
      // nodes 配列の並び（topological 順相当）は sortOrder 昇順ではない
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [
          makeSceneNode("scene-c", "a2"),
          makeSceneNode("scene-a", "a0"),
          makeSceneNode("scene-payoff", "a3"),
          makeSceneNode("scene-b", "a1"),
        ],
        activeSceneId: null,
      } as never);

      await useForeshadowStore.getState().proposeSetups("f-1");

      const req = mockProposePastSetups.mock.calls[0][0];
      expect(
        req.pastScenes.map((s) => ({
          sceneId: s.sceneId,
          orderIndex: s.orderIndex,
        })),
      ).toEqual([
        { sceneId: "scene-a", orderIndex: 1 },
        { sceneId: "scene-b", orderIndex: 2 },
        { sceneId: "scene-c", orderIndex: 3 },
      ]);
      expect(mockLoadSceneContents).toHaveBeenCalledOnce();
      expect(mockLoadSceneContents).toHaveBeenCalledWith([
        "scene-a",
        "scene-b",
        "scene-c",
        "scene-payoff",
      ]);
    });

    function makeFolderNode(
      id: string,
      sortOrder: string,
      parentId: string | null = null,
    ) {
      return {
        id,
        nodeType: "folder",
        title: `title-${id}`,
        sortOrder,
        parentId,
      };
    }

    // sortOrder は親ごとの fractional index なので、章をまたぐ比較には使えない。
    it("章をまたぐときは sortOrder でなく読む順（木の DFS 順）で回収場面より前を選ぶ", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [
          makeFolderNode("ch-1", "a0"),
          makeFolderNode("ch-2", "a1"),
          makeSceneNode("c1s1", "a0", "ch-1"),
          makeSceneNode("c1s2", "a1", "ch-1"),
          makeSceneNode("c2s1", "a0", "ch-2"),
          makeSceneNode("c2s2", "a1", "ch-2"),
        ],
        activeSceneId: null,
      } as never);

      // 回収場面が章 1 の 2 場面目：章 2 の場面（sortOrder は a0 でも後）は含めない
      useForeshadowStore.setState({
        items: [
          {
            ...makeRow({ id: "f-1", payoffSceneId: "c1s2" }),
            label: "planned",
            setupCount: 0,
          },
        ],
      });
      await useForeshadowStore.getState().proposeSetups("f-1");
      expect(
        mockProposePastSetups.mock.calls[0][0].pastScenes.map((s) => s.sceneId),
      ).toEqual(["c1s1"]);

      // 回収場面が章 2 の 1 場面目：章 1 の 2 場面目（sortOrder は a1 でも前）も含める
      mockProposePastSetups.mockClear();
      useForeshadowStore.setState({
        items: [
          {
            ...makeRow({ id: "f-1", payoffSceneId: "c2s1" }),
            label: "planned",
            setupCount: 0,
          },
        ],
      });
      await useForeshadowStore.getState().proposeSetups("f-1");
      expect(
        mockProposePastSetups.mock.calls[0][0].pastScenes.map((s) => ({
          sceneId: s.sceneId,
          orderIndex: s.orderIndex,
        })),
      ).toEqual([
        { sceneId: "c1s1", orderIndex: 1 },
        { sceneId: "c1s2", orderIndex: 2 },
      ]);
    });

    it("読む順で前の場面が 30 件を超えるときは、先頭の 30 件を読む順で渡す", async () => {
      // 章 1 に 35 場面（sortOrder は昇順）。回収場面は章 2 の先頭（sortOrder は a0）。
      const scenes = Array.from({ length: 35 }, (_, i) =>
        makeSceneNode(
          `s-${String(i).padStart(2, "0")}`,
          `a${String.fromCharCode(97 + i)}`,
          "ch-1",
        ),
      );
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [
          makeFolderNode("ch-1", "a0"),
          makeFolderNode("ch-2", "a1"),
          ...scenes,
          makeSceneNode("scene-payoff", "a0", "ch-2"),
        ],
        activeSceneId: null,
      } as never);

      await useForeshadowStore.getState().proposeSetups("f-1");

      const ids = mockProposePastSetups.mock.calls[0][0].pastScenes.map(
        (s) => s.sceneId,
      );
      expect(ids).toHaveLength(30);
      expect(ids[0]).toBe("s-00");
      expect(ids[29]).toBe("s-29");
    });

    it("回収場面の抜粋と Codex の言及検出にルビの親文字だけを使う", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [makeSceneNode("scene-payoff", "a0")],
        activeSceneId: null,
      } as never);
      const body = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "ruby", attrs: { base: "朱音", annotation: "あかね" } },
            ],
          },
        ],
      });
      mockLoadSceneContents.mockResolvedValueOnce(
        new Map([["scene-payoff", body]]),
      );

      await useForeshadowStore.getState().proposeSetups("f-1");

      const [text] = mockDetectRelatedCodex.mock.calls[0];
      const base = { id: "base", name: "朱音", type: "character" };
      const reading = { id: "reading", name: "あかね", type: "character" };
      expect(findMentionedEntries(text, [base, reading])).toEqual([base]);
      const { payoffExcerpt } = mockProposePastSetups.mock.calls[0][0];
      expect(payoffExcerpt).toBe("朱音\n");
    });

    it("検出した relatedCodex を空配列でなく実エントリで渡す", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [
          makeSceneNode("scene-a", "a0"),
          makeSceneNode("scene-payoff", "a3"),
        ],
        activeSceneId: null,
      } as never);
      mockDetectRelatedCodex.mockResolvedValue([
        { id: "c-1", name: "朱音", summary: "主人公" },
      ]);

      await useForeshadowStore.getState().proposeSetups("f-1");

      // hidden の判定は回収の場面の Phase 解決後で行う。
      expect(mockDetectRelatedCodex).toHaveBeenCalledWith(
        expect.stringContaining("body-scene-payoff"),
        { sceneIds: ["scene-payoff"] },
      );
      expect(mockDetectRelatedCodex).toHaveBeenCalledWith(
        expect.stringContaining("body-scene-a"),
        { sceneIds: ["scene-payoff"] },
      );
      const req = mockProposePastSetups.mock.calls[0][0];
      expect(req.relatedCodex).toEqual([
        { id: "c-1", name: "朱音", summary: "主人公" },
      ]);
    });

    it("実行前に active scene の保存を flush する (DB 読みより先)", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [
          makeSceneNode("scene-a", "a0"),
          makeSceneNode("scene-payoff", "a3"),
        ],
        activeSceneId: "scene-a",
      } as never);

      await useForeshadowStore.getState().proposeSetups("f-1");

      expect(mockSaveScene).toHaveBeenCalledWith("scene-a");
      expect(mockSaveScene.mock.invocationCallOrder[0]).toBeLessThan(
        mockLoadSceneContents.mock.invocationCallOrder[0],
      );
    });

    it("activeSceneId が無ければ flush しない", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [makeSceneNode("scene-payoff", "a3")],
        activeSceneId: null,
      } as never);

      await useForeshadowStore.getState().proposeSetups("f-1");

      expect(mockSaveScene).not.toHaveBeenCalled();
    });
  });

  // ── auditChapter ──────────────────────────────────────────────────

  describe("auditChapter", () => {
    function makeChapterScene(id: string, sortOrder: string) {
      return {
        id,
        nodeType: "scene",
        title: `title-${id}`,
        sortOrder,
        parentId: "ch-1",
      };
    }

    beforeEach(() => {
      useForeshadowStore.setState({ items: [], auditResults: {} });
      mockLoadSceneContents.mockImplementation((ids: string[]) =>
        Promise.resolve(new Map(ids.map((id) => [id, `body-${id}`]))),
      );
      mockDetectRelatedCodex.mockResolvedValue([]);
      mockAuditChapter.mockResolvedValue([]);
      mockSaveScene.mockResolvedValue(undefined);
    });

    it("HTML の言及を除いた本文で伏線を監査する", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [makeChapterScene("s-1", "a0")],
      } as never);
      mockLoadSceneContents.mockResolvedValueOnce(
        new Map([["s-1", sceneHtml]]),
      );
      await useForeshadowStore.getState().auditChapter("ch-1");
      expect(mockAuditChapter.mock.calls[0][0].scenes[0].bodyText).toBe(
        "前後\n",
      );
    });

    it("実行前に active scene の保存を flush し、検出 relatedCodex を渡す", async () => {
      mockUseSceneStore.getState.mockReturnValue({
        nodes: [makeChapterScene("s-2", "a1"), makeChapterScene("s-1", "a0")],
        activeSceneId: "s-1",
      } as never);
      mockDetectRelatedCodex.mockResolvedValue([
        { id: "c-1", name: "王家の印章", summary: "失われた紋章" },
      ]);

      await useForeshadowStore.getState().auditChapter("ch-1");

      expect(mockSaveScene).toHaveBeenCalledWith("s-1");
      expect(mockSaveScene.mock.invocationCallOrder[0]).toBeLessThan(
        mockLoadSceneContents.mock.invocationCallOrder[0],
      );
      // 章の中のどれかの場面で hidden（Phase 解決後）なら落とす。
      expect(mockDetectRelatedCodex).toHaveBeenCalledWith(
        expect.stringContaining("body-s-1"),
        { sceneIds: ["s-1", "s-2"] },
      );
      const req = mockAuditChapter.mock.calls[0][0];
      expect(req.relatedCodex).toEqual([
        { id: "c-1", name: "王家の印章", summary: "失われた紋章" },
      ]);
      expect(req.scenes.map((s) => s.sceneId)).toEqual(["s-1", "s-2"]);
      expect(mockLoadSceneContents).toHaveBeenCalledOnce();
      expect(mockLoadSceneContents).toHaveBeenCalledWith(["s-1", "s-2"]);
    });
  });
});
