// @vitest-environment happy-dom
// 段階の削除の取り消しは、段階を作り直してから、独自項目を版つきで書き戻す。
// その土台の版は「作り直しの書込みが返した版」で、読み戻した行の版ではない。
// 実 router・実 gate・実 Native で、割り込みが無ければ書けることと、作り直しの
// 直後に入った外の保存を上書きしないことを確かめる。
//
// 実 addon が要るので `vitest.electron-native.config.ts` だけが走らせる。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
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
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: vi.fn(() => "t-session"),
  recordChangeEvent: vi.fn(),
  flushStrict: vi.fn(async () => {}),
}));
vi.mock("@/features/layout/multiwindow/panelWindow", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isPanelWindow: () => false,
  getPanelWindowHandle: async () => null,
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleEventIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: mocks.toastError,
    warning: mocks.toastWarning,
    success: vi.fn(),
    info: vi.fn(),
  }),
}));

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};

let backend: NapiBackendLike | undefined;
let root: string | undefined;

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

// `tsc -p electron/tsconfig.json` が renderer の木を型検査しないよう、指定子は
// リテラルにしない。
function renderer<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

type Override = { definitionId: string; value: string };
type PhaseRow = {
  id: string;
  label: string;
  summaryOverride: string | null;
  version: number;
  __writtenVersion?: number;
};

interface PhaseApi {
  createPhase(
    data: {
      id: string;
      entryId: string;
      label: string;
      summaryOverride?: string | null;
      version?: number;
    },
    options?: {
      storedSummaryForm?: boolean;
      replay?: { origin: "undo" | "redo"; originalTransactionId: string };
    },
  ): Promise<PhaseRow>;
  updatePhase(
    id: string,
    data: { label: string; summaryOverride?: string | null },
    options: {
      baseVersion: number;
      storedSummaryForm?: boolean;
      replay?: { origin: "undo" | "redo"; originalTransactionId: string };
    },
  ): Promise<PhaseRow | undefined>;
  patchPhaseAggregate(input: {
    phaseId: string;
    baseVersion: number;
    detailOverrides: Override[];
  }): Promise<unknown>;
  deletePhase(id: string, opts: { expectedVersion: number }): Promise<boolean>;
  deletePhaseWithReceipt(
    id: string,
    opts: {
      expectedVersion: number;
      replay?: { origin: "undo" | "redo"; originalTransactionId: string };
    },
  ): Promise<{ deleted: boolean; maintenanceTransactionId?: string }>;
  listPhasesByEntry(entryId: string): Promise<PhaseRow[]>;
  listDetailOverridesByPhase(phaseId: string): Promise<Override[]>;
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

describe("段階の作り直しと独自項目の書き戻し（実 Native）", () => {
  type Route = (
    cmd: string,
    args?: Record<string, unknown>,
  ) => Promise<Envelope>;
  let route: Route;
  let otherWindow: Route;
  const nativePayloads: Record<string, unknown>[] = [];
  const rendererPayloads: Record<string, unknown>[] = [];
  let afterPhaseCreate: ((version: number) => Promise<unknown>) | null = null;
  let lastMutation: Envelope | undefined;

  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "grimodex-phase-restore-"));
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    backend = new Backend(appData);
    const nativeCodexMutate = backend.codexMutate!.bind(backend);
    backend.codexMutate = async (payload) => {
      nativePayloads.push(payload as Record<string, unknown>);
      return nativeCodexMutate(payload);
    };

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
    const fromWindow = (id: number): Route => {
      const sender = { id, isDestroyed: () => false, once: () => undefined };
      return (cmd, args = {}) => handler({ sender }, cmd, args);
    };
    route = fromWindow(7);
    otherWindow = fromWindow(8);
    vi.stubGlobal("grimodex", {
      listen: () => () => {},
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "codex_mutate" && args?.payload) {
          rendererPayloads.push(args.payload as Record<string, unknown>);
        }
        const envelope = await route(cmd, args);
        if (cmd === "codex_mutate") lastMutation = envelope;
        const payload = args?.payload as { operation?: string } | undefined;
        if (
          cmd === "codex_mutate" &&
          payload?.operation === "phase.create" &&
          afterPhaseCreate
        ) {
          const interrupt = afterPhaseCreate;
          afterPhaseCreate = null;
          await interrupt(ok<PhaseRow>(envelope).version);
        }
        return envelope;
      },
    });
  });

  async function openWorkspace(
    workspacePath: string,
    projectId: string,
    openRevision: number,
  ) {
    ok(await route("open_workspace", { path: workspacePath }));
    const { setCurrentWorkspaceIdentity } = await renderer<{
      setCurrentWorkspaceIdentity(identity: {
        path: string;
        openRevision: number;
      }): void;
    }>("@/runtime/workspaceIdentity");
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision });
    const { publishCurrentProjectId } = await renderer<{
      publishCurrentProjectId(projectId: string | null): void;
    }>("@/application/project/currentProjectAuthority");
    publishCurrentProjectId(projectId);

    // 欄の定義は生の SQL では書けないので、アプリの書込みの口で作る。
    const { createDefinition } = await renderer<{
      createDefinition(data: {
        id: string;
        projectId: string;
        typeSlug: string;
        name: string;
      }): Promise<unknown>;
    }>("@/features/codex/detailApi");
    await createDefinition({
      id: "def-restore",
      projectId,
      typeSlug: "character",
      name: "欄",
    });
  }

  async function query<T>(sql: string, params: unknown[] = []) {
    return ok<{ rows: T[] }>(
      await route("db_execute", { sql, params, method: "all" }),
    ).rows;
  }

  it("実Nativeで作成・更新・削除のUndo/Redo往復と段階の復元を確認する", async () => {
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    const { projectId } = seeded;
    await openWorkspace(seeded.path, projectId, 1);
    const [{ id: entryId }] = await query<{ id: string }>(
      "SELECT id FROM codex_entries WHERE project_id = ? ORDER BY id LIMIT 1",
      [projectId],
    );
    const phaseApi = await renderer<PhaseApi>("@/features/codex/phaseApi");
    const { invoke } = await renderer<{
      invoke(cmd: string, args: Record<string, unknown>): Promise<unknown>;
    }>("@/lib/tauri");
    const { createCanonicalWriteContext } = await renderer<{
      createCanonicalWriteContext(): Record<string, unknown>;
    }>("@/features/native-writes/writeContext");

    const phaseId = "phase-restore";
    const phase = { id: phaseId, entryId, label: "段階" };
    const override = (value: string) => [
      { definitionId: "def-restore", value },
    ];
    const savedValues = async () =>
      (await phaseApi.listDetailOverridesByPhase(phaseId)).map(
        (item) => item.value,
      );

    await phaseApi.createPhase(phase);
    await phaseApi.patchPhaseAggregate({
      phaseId,
      baseVersion: 0,
      detailOverrides: override("削除前"),
    });
    expect(await phaseApi.deletePhase(phaseId, { expectedVersion: 1 })).toBe(
      true,
    );

    // 割り込みなし：書込みが返した版が添えられ、その版を土台に書き戻せる。
    const restored = await phaseApi.createPhase({ ...phase, version: 2 });
    expect(restored.version).toBeGreaterThan(1);
    expect(restored.__writtenVersion).toBe(restored.version);
    await phaseApi.patchPhaseAggregate({
      phaseId,
      baseVersion: restored.__writtenVersion!,
      detailOverrides: override("削除前"),
    });
    expect(await savedValues()).toEqual(["削除前"]);
    const deletedVersion = restored.version + 1;
    expect(
      await phaseApi.deletePhase(phaseId, { expectedVersion: deletedVersion }),
    ).toBe(true);

    // 作成の書込みと読み戻しの間に、外が値を保存する。
    afterPhaseCreate = (written) =>
      invoke("codex_mutate", {
        payload: {
          operation: "phase.aggregate",
          projectId,
          ...createCanonicalWriteContext(),
          surface: "manual",
          phaseId,
          baseVersion: written,
          detailOverrides: override("外"),
        },
      });
    const interrupted = await phaseApi.createPhase({
      ...phase,
      version: deletedVersion + 1,
    });
    expect(interrupted.__writtenVersion).toBeGreaterThan(deletedVersion);
    expect(interrupted.version).toBe(interrupted.__writtenVersion! + 1);
    await expect(
      phaseApi.patchPhaseAggregate({
        phaseId,
        baseVersion: interrupted.__writtenVersion!,
        detailOverrides: override("削除前"),
      }),
    ).rejects.toMatchObject({ name: "PhaseVersionConflictError" });
    expect(await savedValues()).toEqual(["外"]);

    const { getNativeMutationMetadata } = await renderer<{
      getNativeMutationMetadata(
        value: object,
      ): { maintenanceTransactionId?: string } | undefined;
    }>("@/lib/nativeMutationMetadata");
    const replayPayloads = () =>
      nativePayloads.filter((payload) =>
        ["undo", "redo"].includes(String(payload.origin)),
      );
    const replayed = async (value: object) => {
      const transactionId =
        getNativeMutationMetadata(value)?.maintenanceTransactionId;
      expect(transactionId).toEqual(expect.any(String));
      return transactionId!;
    };
    const replayPhaseId = "phase-replay-roundtrip";
    const replayPhase = {
      id: replayPhaseId,
      entryId,
      label: "作成時",
      summaryOverride: "作成時の概要",
    };
    const createdPhase = await phaseApi.createPhase(replayPhase);
    const createTransactionId = await replayed(createdPhase);
    const createUndo = await phaseApi.deletePhaseWithReceipt(replayPhaseId, {
      expectedVersion: createdPhase.version,
      replay: { origin: "undo", originalTransactionId: createTransactionId },
    });
    expect(createUndo.deleted).toBe(true);
    expect(createUndo.maintenanceTransactionId).toEqual(expect.any(String));
    expect(await phaseApi.listPhasesByEntry(entryId)).not.toContainEqual(
      expect.objectContaining({ id: replayPhaseId }),
    );
    const recreatedPhase = await phaseApi.createPhase(
      {
        ...replayPhase,
        summaryOverride: createdPhase.summaryOverride,
        version: createdPhase.version + 1,
      },
      {
        storedSummaryForm: true,
        replay: { origin: "redo", originalTransactionId: createTransactionId },
      },
    );
    expect(replayPayloads().at(-1)).toMatchObject({
      summaryOverride: createdPhase.summaryOverride,
      summaryForm: "stored",
    });
    expect(await replayed(recreatedPhase)).toEqual(expect.any(String));
    expect(await phaseApi.listPhasesByEntry(entryId)).toContainEqual(
      expect.objectContaining({ id: replayPhaseId, label: "作成時" }),
    );

    const updatedPhase = await phaseApi.updatePhase(
      replayPhaseId,
      { label: "更新後", summaryOverride: "更新後の概要" },
      { baseVersion: recreatedPhase.version },
    );
    expect(updatedPhase).toBeDefined();
    const updateTransactionId = await replayed(updatedPhase!);
    const undoneUpdate = await phaseApi.updatePhase(
      replayPhaseId,
      { label: "作成時", summaryOverride: recreatedPhase.summaryOverride },
      {
        baseVersion: updatedPhase!.version,
        replay: { origin: "undo", originalTransactionId: updateTransactionId },
      },
    );
    expect(replayPayloads().at(-1)).not.toHaveProperty("summaryForm");
    expect(undoneUpdate?.label).toBe("作成時");
    expect(await replayed(undoneUpdate!)).toEqual(expect.any(String));
    const redoneUpdate = await phaseApi.updatePhase(
      replayPhaseId,
      { label: "更新後", summaryOverride: updatedPhase!.summaryOverride },
      {
        baseVersion: undoneUpdate!.version,
        storedSummaryForm: true,
        replay: { origin: "redo", originalTransactionId: updateTransactionId },
      },
    );
    expect(replayPayloads().at(-1)).toMatchObject({
      summaryOverride: updatedPhase!.summaryOverride,
      summaryForm: "stored",
    });
    expect(redoneUpdate?.label).toBe("更新後");
    expect(await replayed(redoneUpdate!)).toEqual(expect.any(String));

    const deleteRoot = await phaseApi.deletePhaseWithReceipt(replayPhaseId, {
      expectedVersion: redoneUpdate!.version,
    });
    expect(deleteRoot.deleted).toBe(true);
    expect(deleteRoot.maintenanceTransactionId).toEqual(expect.any(String));
    const deleteUndo = await phaseApi.createPhase(
      {
        ...replayPhase,
        summaryOverride: redoneUpdate!.summaryOverride,
        version: redoneUpdate!.version + 1,
      },
      {
        replay: {
          origin: "undo",
          originalTransactionId: deleteRoot.maintenanceTransactionId!,
        },
      },
    );
    expect(await replayed(deleteUndo)).toEqual(expect.any(String));
    expect(await phaseApi.listPhasesByEntry(entryId)).toContainEqual(
      expect.objectContaining({ id: replayPhaseId, label: "作成時" }),
    );
    const deleteRedo = await phaseApi.deletePhaseWithReceipt(replayPhaseId, {
      expectedVersion: deleteUndo.version,
      replay: {
        origin: "redo",
        originalTransactionId: deleteRoot.maintenanceTransactionId!,
      },
    });
    expect(deleteRedo.deleted).toBe(true);
    expect(deleteRedo.maintenanceTransactionId).toEqual(expect.any(String));
    expect(await phaseApi.listPhasesByEntry(entryId)).not.toContainEqual(
      expect.objectContaining({ id: replayPhaseId }),
    );

    expect(replayPayloads()).toHaveLength(6);
    for (const payload of rendererPayloads.filter((item) =>
      ["undo", "redo"].includes(String(item.origin)),
    )) {
      expect(payload).not.toHaveProperty("undoJournalId");
    }
    for (const payload of replayPayloads()) {
      expect(payload.undoJournalId).toEqual(expect.any(String));
    }
    expect(await savedValues()).toEqual(["外"]);
  });

  describe("別の窓の保存・復元と段階の履歴", () => {
    const projectId = "default-project";
    const definitionId = "def-restore";
    type Direction = "undo" | "redo";
    type History = {
      past: unknown[];
      future: unknown[];
      clear(): void;
      undo(): Promise<void>;
      redo(): Promise<void>;
    };
    type Phases = {
      createPhase(data: { entryId: string; label: string }): Promise<PhaseRow>;
      updatePhase(id: string, data: { label: string }): Promise<PhaseRow>;
      deletePhase(id: string): Promise<void>;
      upsertDetailOverride(
        id: string,
        field: string,
        value: string,
      ): Promise<void>;
      deleteDetailOverride(id: string, field: string): Promise<void>;
    };
    type Codex = {
      create(data: {
        type: string;
        name: string;
      }): Promise<{ id: string; version: number }>;
      update(
        id: string,
        data: { name: string },
        options: { baseVersion: number },
      ): Promise<{ persisted: boolean }>;
    };
    let history: () => History;
    let phases: () => Phases;
    let codex: () => Codex;
    let writeContext: () => Record<string, unknown>;
    let entryId: string;
    let phaseId: string;

    beforeAll(async () => {
      const { default: i18next } = await import("i18next");
      await i18next.init({ lng: "ja", fallbackLng: false, resources: {} });
      await openWorkspace(
        path.join(realpathSync(root!), "workspace"),
        projectId,
        2,
      );
      const runtime = await renderer<{
        setCurrentRuntimeProjectId(id: string): void;
      }>("@/runtime/projectIdentity");
      runtime.setCurrentRuntimeProjectId(projectId);
      const project = await renderer<{
        useProjectStore: {
          setState(state: { currentProjectId: string }): void;
        };
      }>("@/features/project/projectStore");
      project.useProjectStore.setState({ currentProjectId: projectId });
      history = (
        await renderer<{ useGlobalHistoryStore: { getState(): History } }>(
          "@/store/globalHistoryStore",
        )
      ).useGlobalHistoryStore.getState;
      await renderer("@/features/concurrency/historyConflictSurface");
      phases = (
        await renderer<{ usePhaseStore: { getState(): Phases } }>(
          "@/features/codex/phaseStore",
        )
      ).usePhaseStore.getState;
      codex = (
        await renderer<{ useCodexStore: { getState(): Codex } }>(
          "@/features/codex/codexStore",
        )
      ).useCodexStore.getState;
      writeContext = (
        await renderer<{
          createCanonicalWriteContext(): Record<string, unknown>;
        }>("@/features/native-writes/writeContext")
      ).createCanonicalWriteContext;
    });

    const createEntry = (name: string) =>
      codex().create({ type: "character", name });
    async function createPhase() {
      const phase = await phases().createPhase({ entryId, label: "冬" });
      phaseId = phase.id;
      expect(phase.version).toBe(0);
    }
    beforeEach(async () => {
      mocks.toastWarning.mockClear();
      mocks.toastError.mockClear();
      entryId = (await createEntry("季節")).id;
      history().clear();
    });
    afterEach(() => {
      expect(mocks.toastWarning).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    async function saved() {
      const rows = await query<{ label: string; version: number }>(
        "SELECT label, version FROM codex_entry_phases WHERE id = ?",
        [phaseId],
      );
      const overrides = await query<{ value: string }>(
        "SELECT value FROM codex_phase_detail_overrides WHERE phase_id = ?",
        [phaseId],
      );
      return { rows, overrides };
    }
    const expected = (version: number, value?: string) => ({
      rows: [{ label: "冬", version }],
      overrides: value === undefined ? [] : [{ value }],
    });
    const setField = (value: string) =>
      phases().upsertDetailOverride(phaseId, definitionId, value);
    async function transaction(
      origin: "human" | Direction,
      original: string | null = null,
      payload = nativePayloads.at(-1)!,
    ) {
      expect(payload).toMatchObject({ phaseId, origin });
      const rows = await query<{ id: string }>(
        `SELECT id, origin, original_transaction_id, undo_journal_id FROM narrative_change_transactions
         WHERE project_id = ? AND request_id = ?`,
        [projectId, payload.requestId],
      );
      expect(rows).toEqual([
        {
          id: expect.any(String),
          origin,
          original_transaction_id: original,
          undo_journal_id: null,
        },
      ]);
      return rows[0].id;
    }

    it("CP1 独自項目の追加・変更・解除を二周し、元の取引と版を保つ", async () => {
      await createPhase();
      history().clear();
      const values = [undefined, "雪", "雨", undefined];
      const roots: string[] = [];
      let version = 0;
      for (const value of values.slice(1)) {
        if (value === undefined)
          await phases().deleteDetailOverride(phaseId, definitionId);
        else await setField(value);
        expect(await saved()).toEqual(expected(++version, value));
        roots.push(await transaction("human"));
      }
      expect(new Set(roots).size).toBe(3);
      for (let cycle = 0; cycle < 2; cycle++) {
        for (const direction of ["undo", "redo"] as const) {
          for (const index of direction === "undo" ? [2, 1, 0] : [0, 1, 2]) {
            await history()[direction]();
            expect(nativePayloads.at(-1)?.baseVersion).toBe(version);
            const value = values[direction === "undo" ? index : index + 1];
            expect(await saved()).toEqual(expected(++version, value));
            await transaction(direction, roots[index]);
          }
        }
      }
    });

    it.each(["作成", "名前変更"])(
      "%s の Redo に続けて積み直した独自項目を Redo できる",
      async (step) => {
        await createPhase();
        const label = step === "作成" ? "冬" : "春";
        if (step === "名前変更") await phases().updatePhase(phaseId, { label });
        await setField("雪");
        await history().undo();
        await setField("雨");
        const original = await transaction("human");
        await history().undo();
        const before = await saved();
        await history().undo();
        expect(await saved()).toEqual(
          step === "作成" ? { rows: [], overrides: [] } : expected(6),
        );
        await history().redo();
        const { version } = (await saved()).rows[0];
        expect(version).toBeGreaterThan(before.rows[0].version);
        await history().redo();
        expect(nativePayloads.at(-1)?.baseVersion).toBe(version);
        expect(await saved()).toEqual({
          rows: [{ label, version: version + 1 }],
          overrides: [{ value: "雨" }],
        });
        await transaction("redo", original);
      },
    );

    it("段階の削除をやり直して再び戻した後も独自項目を Undo できる", async () => {
      await createPhase();
      await setField("雪");
      const field = await transaction("human");
      // 項目を追加した版と削除時の版を分ける。値は「雪」に戻しておく。
      await setField("雨");
      await history().undo();
      expect(await saved()).toEqual(expected(3, "雪"));
      await phases().deletePhase(phaseId);
      expect(await saved()).toEqual({ rows: [], overrides: [] });
      const deletion = await transaction("human");

      async function undoDeletion(deletedVersion: number) {
        const start = nativePayloads.length;
        await history().undo();
        const [create, patch] = nativePayloads.slice(start);
        expect(create.operation).toBe("phase.create");
        await transaction("undo", deletion, create);
        const restored = await saved();
        const { version } = restored.rows[0];
        expect(patch).toMatchObject({
          operation: "phase.aggregate",
          baseVersion: version - 1,
        });
        expect(patch.baseVersion).toBeGreaterThan(deletedVersion);
        await transaction("human", null, patch);
        expect(restored).toEqual(expected(version, "雪"));
        return version;
      }

      const first = await undoDeletion(3);
      await history().undo();
      expect(nativePayloads.at(-1)?.baseVersion).toBe(first);
      expect(await saved()).toEqual(expected(first + 1));
      await transaction("undo", field);
      await history().redo();
      expect(nativePayloads.at(-1)?.baseVersion).toBe(first + 1);
      expect(await saved()).toEqual(expected(first + 2, "雪"));
      await transaction("redo", field);
      await history().redo();
      expect(nativePayloads.at(-1)?.expectedVersion).toBe(first + 2);
      expect(await saved()).toEqual({ rows: [], overrides: [] });
      await transaction("redo", deletion);

      const second = await undoDeletion(first + 2);
      await history().undo();
      expect(nativePayloads.at(-1)?.baseVersion).toBe(second);
      expect(await saved()).toEqual(expected(second + 1));
      await transaction("undo", field);
    });

    async function outside(operation: string, fields: Record<string, unknown>) {
      ok(
        await otherWindow("codex_mutate", {
          payload: {
            ...writeContext(),
            projectId,
            surface: "manual",
            operation,
            phaseId,
            ...fields,
          },
        }),
      );
    }

    // この試験の項目はすべて本文なし。段階と独自項目は Native が採った補助行を使う。
    async function snapshot() {
      const snapshotId = crypto.randomUUID();
      const codexRows = await query(
        `SELECT ? AS snapshot_id, id AS entry_id, type, name, parent_id, aliases, excluded_aliases,
         summary, icon, context_mode, children_budget, notes, NULL AS body_version_id, created_at, updated_at
         FROM codex_entries WHERE project_id = ? ORDER BY id`,
        [snapshotId, projectId],
      );
      ok(
        await otherWindow("project_snapshot_create", {
          payload: {
            projectId,
            snapshotId,
            name: snapshotId,
            description: null,
            createdAt: new Date().toISOString(),
            treeRows: [],
            codexRows,
            snippetRows: [],
            versionIds: [],
          },
        }),
      );
      return snapshotId;
    }
    async function restore(snapshotId: string) {
      const scopes = ["codex"];
      const { auxRows } = ok<{
        auxRows: { scope: string; payloadJson: string }[];
      }>(
        await otherWindow("project_snapshot_restore_context", {
          projectId,
          snapshotId,
          scopes,
        }),
      );
      const entries = await query(
        `SELECT entry_id AS id, ? AS project_id, type, name, parent_id, aliases, excluded_aliases,
         summary, icon, context_mode, children_budget, notes, '{}' AS content, NULL AS tags_cache,
         NULL AS source_chat_message_id, created_at, updated_at FROM project_snapshot_codex_entries
         WHERE snapshot_id = ? ORDER BY entry_id`,
        [projectId, snapshotId],
      );
      const inserts = [
        "codex_types",
        "codex_entries",
        "codex_tags",
        "codex_detail_definitions",
        "codex_detail_semantic_bindings",
        "codex_entry_tags",
        "codex_detail_values",
        "codex_entry_phases",
        "codex_phase_detail_overrides",
        "codex_quick_pins",
        "codex_dismissed_relations",
        "codex_relations",
      ].flatMap((table) => {
        const aux = auxRows.find(({ scope }) => scope === table);
        const rows: unknown[] =
          table === "codex_entries"
            ? entries
            : aux
              ? JSON.parse(aux.payloadJson).rows
              : [];
        return rows.map((row) => ({
          table,
          row,
          mode: table === "codex_types" ? "replace" : "insert",
        }));
      });
      const markers = () =>
        query(
          `SELECT e.id FROM narrative_change_events e JOIN narrative_change_transactions t ON t.id = e.transaction_id
         WHERE t.project_id = ? AND t.origin = 'restore' AND t.source_domain = 'project.snapshot.restore'
         AND json_extract(e.structural_impact_json, '$.event') = 'project-restored'`,
          [projectId],
        );
      const count = (await markers()).length;
      const restored = ok<{ noOp: boolean }>(
        await otherWindow("project_snapshot_apply_restore", {
          payload: {
            requestId: crypto.randomUUID(),
            sessionId: "other-window",
            projectId,
            snapshotId,
            scopes,
            inserts,
          },
        }),
      );
      expect(restored.noOp).toBe(false);
      expect(await markers()).toHaveLength(count + 1);
    }

    async function refused(
      direction: Direction,
      original: string,
      restored: boolean,
    ) {
      const before = await saved();
      const counts = () =>
        query(`SELECT (SELECT count(*) FROM change_events) AS events,
        (SELECT count(*) FROM narrative_change_transactions) AS transactions,
        (SELECT count(*) FROM narrative_change_events) AS feed,
        (SELECT count(*) FROM narrative_change_object_heads) AS heads,
        (SELECT count(*) FROM narrative_change_cursors) AS cursors,
        (SELECT count(*) FROM narrative_change_sets) AS sets,
        (SELECT count(*) FROM idempotency_requests) AS receipts`);
      const writes = await counts();
      const calls = nativePayloads.length;
      if (restored) {
        await expect(history()[direction]()).rejects.toThrow(
          "NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE",
        );
        expect(history().past).toHaveLength(0);
      } else {
        await history()[direction]();
        expect(lastMutation).toMatchObject({
          ok: false,
          error: expect.stringMatching(/phase version conflict/i),
        });
        expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
        mocks.toastWarning.mockClear();
        expect(history().past).toHaveLength(1);
      }
      expect(history().future).toHaveLength(0);
      expect(nativePayloads).toHaveLength(calls + 1);
      expect(nativePayloads.at(-1)).toMatchObject({
        phaseId,
        origin: direction,
        originalTransactionId: original,
      });
      expect(await saved()).toEqual(before);
      expect(await counts()).toEqual(writes);
    }

    it("CP2 値と版が同じでも復元より前の独自項目は取り消せない", async () => {
      const other = await phases().createPhase({
        entryId: (await createEntry("別の項目")).id,
        label: "朝",
      });
      await createPhase();
      await setField("雪");
      const original = await transaction("human");
      const id = await snapshot();
      await outside("phase.update", {
        phaseId: other.id,
        baseVersion: other.version,
        label: "昼",
      });
      await restore(id);
      expect(await saved()).toEqual(expected(1, "雪"));
      await refused("undo", original, true);
      expect(nativePayloads.at(-1)?.baseVersion).toBe(1);
    });

    it("CP3 復元で独自項目と版が変わっても版の競合より復元を優先する", async () => {
      await createPhase();
      await setField("雪");
      const id = await snapshot();
      await setField("雨");
      const original = await transaction("human");
      await restore(id);
      const restored = await saved();
      expect(restored.rows[0].version).toBeGreaterThan(2);
      expect(restored).toEqual(expected(restored.rows[0].version, "雪"));
      await refused("undo", original, true);
      expect(nativePayloads.at(-1)?.baseVersion).toBe(-1);
    });

    it.each(["undo", "redo"] as const)(
      "CP4 復元で消えた段階の更新の %s は履歴を空にする",
      async (direction) => {
        const id = await snapshot();
        await createPhase();
        await phases().updatePhase(phaseId, { label: "春" });
        const original = await transaction("human");
        if (direction === "redo") {
          await history().undo();
          expect(await saved()).toEqual(expected(2));
        }
        await restore(id);
        expect(await saved()).toEqual({ rows: [], overrides: [] });
        await refused(direction, original, true);
      },
    );

    async function renameOtherEntry() {
      const other = await createEntry("朝");
      history().clear();
      expect(
        await codex().update(
          other.id,
          { name: "昼" },
          { baseVersion: other.version },
        ),
      ).toMatchObject({ persisted: true });
      const name = () =>
        query("SELECT name FROM codex_entries WHERE id = ?", [other.id]);
      expect(await name()).toEqual([{ name: "昼" }]);
      return async () => {
        await history().undo();
        expect(await name()).toEqual([{ name: "朝" }]);
      };
    }

    it.each(["undo", "redo"] as const)(
      "CP5 別窓で削除された段階の %s はその段だけ外す",
      async (direction) => {
        await createPhase();
        const undoRename = await renameOtherEntry();
        await phases().updatePhase(phaseId, { label: "春" });
        const original = await transaction("human");
        if (direction === "redo") await history().undo();
        await outside("phase.delete", {
          expectedVersion: direction === "undo" ? 1 : 2,
        });
        expect(await saved()).toEqual({ rows: [], overrides: [] });
        await refused(direction, original, false);
        await undoRename();
      },
    );

    it("CP6 別窓で変えた独自項目の値を残し、その段だけ外す", async () => {
      await createPhase();
      const undoRename = await renameOtherEntry();
      await setField("雪");
      const original = await transaction("human");
      await outside("phase.aggregate", {
        baseVersion: 1,
        detailOverrides: [{ definitionId, value: "雨" }],
      });
      expect(await saved()).toEqual(expected(2, "雨"));
      await refused("undo", original, false);
      expect(nativePayloads.at(-1)?.baseVersion).toBe(-1);
      await undoRename();
    });
  });
});
