// @vitest-environment happy-dom
// 手動のスニペット作成を、renderer の store（snippetStore.create）から実 main の router と
// 実 Native の addon へ流す。作成の確定の後の読み直し（作成した id で引く snippets の SELECT）
// だけを 1 回失敗させ、次を見る：作成は成功で返る、行は 1 件、取り消しの履歴は 1 件で、
// 取り消すと行は 0 件になる。実 Native を要するので、vitest.electron-native.config.ts
// だけが拾う。
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/ipcContract.js";
import type {
  CommandArgs,
  Envelope,
  NapiBackendLike,
} from "../shared/ipcContract.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => unknown>(),
);
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
// 録画と通知は、この試験の外の副作用なので差し替える。
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "snippet-manual-create",
  recordChangeEvent: vi.fn(),
  acquireTimelapseReplacementFence: () => ({
    commit: vi.fn(),
    release: vi.fn(),
  }),
  flushStrict: vi.fn(async () => {}),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const addon = path.resolve(
  __dirname,
  "../native/grimodex-node/grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => NapiBackendLike;
};

interface SnippetStore {
  getState(): {
    entries: Array<{ id: string }>;
    create(data: {
      title: string;
      content: string;
    }): Promise<{ id: string; projectId: string; readBack?: string }>;
  };
}
interface GlobalHistory {
  getState(): {
    past: Array<{ kind: string; entityId: string }>;
    future: Array<{ kind: string; entityId: string }>;
    undo(): Promise<void>;
    clear(): void;
  };
}

// レンダラーの別名は Vitest が解決する。Electron の TypeScript 計画の外に置く。
async function renderer<T>(specifier: string): Promise<T> {
  return import(specifier);
}

// 作成の確定の後に、作成した id で引く snippets の SELECT を、この回の 1 回だけ失敗させる。
const readBackFault = { armed: false, snippetId: "", fired: 0 };

function isSnippetReadBack(args: CommandArgs): boolean {
  const sql = String(args.sql);
  const params = Array.isArray(args.params) ? args.params : [];
  return (
    args.method === "all" &&
    /\bfrom\s+"?snippets"?(\s|$)/i.test(sql) &&
    params.includes(readBackFault.snippetId)
  );
}

const route = (command: string, args: CommandArgs = {}) =>
  handlers.get(IPC.invoke)!(
    { sender: { id: 7, isDestroyed: () => false, once: () => undefined } },
    command,
    args,
  ) as Promise<Envelope>;

function ok<T>(reply: Envelope): T {
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

const rows = async <T>(sql: string, params: unknown[] = []) =>
  ok<{ rows: T[] }>(await route("db_execute", { sql, params, method: "all" }))
    .rows;

// 作品の行数。主キーで引く確認では、別の id の行が増えても見逃すので、件数で数える。
const countOf = async (projectId: string): Promise<number> => {
  const counted = await rows<{ n: number }>(
    "SELECT count(*) AS n FROM snippets WHERE project_id = ?",
    [projectId],
  );
  return counted[0]?.n ?? -1;
};

const roots: string[] = [];
const backends: NapiBackendLike[] = [];

afterAll(async () => {
  for (const backend of backends) {
    expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
      "closed",
    );
  }
  vi.unstubAllGlobals();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("手動のスニペット作成（実 main・実 Native）", () => {
  it("確定後の読み直しだけが失敗しても、作成は成功で返り、行は 1 件で、取り消すと 0 件になる", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-snippet-manual-create-"),
    );
    roots.push(root);
    const backend = new Backend(path.join(root, "app-data"));
    backends.push(backend);
    const { createProfileEgressGate } = await import("./profileEgress.js");
    const { activateThroughMain } =
      await import("./profileActivation.test.support.js");
    const { registerEventBus } = await import("./events.js");
    const { registerIpcRouter } = await import("./ipc.js");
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

    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    expect(await activateThroughMain(backend, gate)).toEqual({
      status: "activated",
    });

    // 実 main の router へ流す。失敗は、作成の確定の後の読み直しに 1 回だけ注入する。
    vi.stubGlobal("grimodex", {
      async invoke(command: string, args: CommandArgs = {}) {
        if (command === "snippet_create") {
          readBackFault.snippetId = String(
            (args.payload as { snippetId: unknown }).snippetId,
          );
        }
        if (
          command === "db_execute" &&
          readBackFault.armed &&
          isSnippetReadBack(args)
        ) {
          readBackFault.armed = false;
          readBackFault.fired += 1;
          const failed: Envelope = {
            ok: false,
            error: "snippet read-back failed (test fault)",
          };
          return failed;
        }
        return route(command, args);
      },
    });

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
    publishCurrentProjectId(seeded.projectId);
    const { useSnippetStore } = await renderer<{
      useSnippetStore: SnippetStore;
    }>("@/features/snippets/snippetStore");
    const { useGlobalHistoryStore } = await renderer<{
      useGlobalHistoryStore: GlobalHistory;
    }>("@/store/globalHistoryStore");
    const history = useGlobalHistoryStore.getState;
    history().clear();

    const countBefore = await countOf(seeded.projectId);
    readBackFault.armed = true;
    const created = await useSnippetStore
      .getState()
      .create({ title: "手動の作成", content: "本文" });

    // 読み直しだけが失敗し、作成は成功で返った。
    expect(readBackFault.fired).toBe(1);
    expect(await countOf(seeded.projectId)).toBe(countBefore + 1);
    expect(created).toMatchObject({
      projectId: seeded.projectId,
      readBack: "unavailable",
    });
    const rowsOf = (id: string) =>
      rows<{ id: string }>("SELECT id FROM snippets WHERE id = ?", [id]);
    expect(await rowsOf(created.id)).toHaveLength(1);
    expect(useSnippetStore.getState().entries.map((e) => e.id)).toContain(
      created.id,
    );
    expect(history().past).toMatchObject([
      { kind: "snippets", entityId: created.id },
    ]);

    await history().undo();
    expect(await rowsOf(created.id)).toHaveLength(0);
    expect(await countOf(seeded.projectId)).toBe(countBefore);
    expect(useSnippetStore.getState().entries.map((e) => e.id)).not.toContain(
      created.id,
    );
    expect(history().past).toHaveLength(0);
    expect(history().future).toHaveLength(1);
  });
});
