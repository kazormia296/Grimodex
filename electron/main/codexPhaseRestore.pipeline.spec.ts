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

import { afterAll, describe, expect, it, vi } from "vitest";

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
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: vi.fn(() => "t-session"),
  recordChangeEvent: vi.fn(),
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
  delete (globalThis as Record<string, unknown>).window;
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
  version: number;
  __writtenVersion?: number;
};

interface PhaseApi {
  createPhase(
    data: {
      id: string;
      entryId: string;
      label: string;
      version?: number;
    },
    options?: {
      replay?: { origin: "undo" | "redo"; originalTransactionId: string };
    },
  ): Promise<PhaseRow>;
  updatePhase(
    id: string,
    data: { label: string },
    options: {
      baseVersion: number;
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
  it("実Nativeで作成・更新・削除のUndo/Redo往復と段階の復元を確認する", async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "grimodex-phase-restore-"));
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    backend = new Backend(appData);
    const nativeCodexMutate = backend.codexMutate!.bind(backend);
    const nativePayloads: Record<string, unknown>[] = [];
    const rendererPayloads: Record<string, unknown>[] = [];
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
    const event = {
      sender: { id: 7, isDestroyed: () => false, once: () => undefined },
    };
    const route = (cmd: string, args: Record<string, unknown> = {}) =>
      handler(event, cmd, args);

    // 次の phase.create の応答を返す前（読み戻しの前）に挟む処理。
    let afterPhaseCreate: ((version: number) => Promise<unknown>) | null = null;
    (globalThis as Record<string, unknown>).window = {
      grimodex: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === "codex_mutate" && args?.payload) {
            rendererPayloads.push(args.payload as Record<string, unknown>);
          }
          const envelope = await route(cmd, args);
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
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    };

    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const { projectId } = seeded;
    const { setCurrentWorkspaceIdentity } = await renderer<{
      setCurrentWorkspaceIdentity(identity: {
        path: string;
        openRevision: number;
      }): void;
    }>("@/runtime/workspaceIdentity");
    setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });
    const { publishCurrentProjectId } = await renderer<{
      publishCurrentProjectId(projectId: string | null): void;
    }>("@/application/project/currentProjectAuthority");
    publishCurrentProjectId(projectId);

    const {
      rows: [{ id: entryId }],
    } = ok<{ rows: { id: string }[] }>(
      await route("db_execute", {
        sql: "SELECT id FROM codex_entries WHERE project_id = ? ORDER BY id LIMIT 1",
        params: [projectId],
        method: "all",
      }),
    );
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
      { ...replayPhase, version: createdPhase.version + 1 },
      {
        replay: { origin: "redo", originalTransactionId: createTransactionId },
      },
    );
    expect(await replayed(recreatedPhase)).toEqual(expect.any(String));
    expect(await phaseApi.listPhasesByEntry(entryId)).toContainEqual(
      expect.objectContaining({ id: replayPhaseId, label: "作成時" }),
    );

    const updatedPhase = await phaseApi.updatePhase(
      replayPhaseId,
      { label: "更新後" },
      { baseVersion: recreatedPhase.version },
    );
    expect(updatedPhase).toBeDefined();
    const updateTransactionId = await replayed(updatedPhase!);
    const undoneUpdate = await phaseApi.updatePhase(
      replayPhaseId,
      { label: "作成時" },
      {
        baseVersion: updatedPhase!.version,
        replay: { origin: "undo", originalTransactionId: updateTransactionId },
      },
    );
    expect(undoneUpdate?.label).toBe("作成時");
    expect(await replayed(undoneUpdate!)).toEqual(expect.any(String));
    const redoneUpdate = await phaseApi.updatePhase(
      replayPhaseId,
      { label: "更新後" },
      {
        baseVersion: undoneUpdate!.version,
        replay: { origin: "redo", originalTransactionId: updateTransactionId },
      },
    );
    expect(redoneUpdate?.label).toBe("更新後");
    expect(await replayed(redoneUpdate!)).toEqual(expect.any(String));

    const deleteRoot = await phaseApi.deletePhaseWithReceipt(replayPhaseId, {
      expectedVersion: redoneUpdate!.version,
    });
    expect(deleteRoot.deleted).toBe(true);
    expect(deleteRoot.maintenanceTransactionId).toEqual(expect.any(String));
    const deleteUndo = await phaseApi.createPhase(
      { ...replayPhase, version: redoneUpdate!.version + 1 },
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
});
