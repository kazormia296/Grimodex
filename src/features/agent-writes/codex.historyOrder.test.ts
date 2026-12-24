import { beforeEach, describe, expect, it, vi } from "vitest";

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useCodexStore } from "@/features/codex/codexStore";
import { _resetTimelapseGenesisBarriersForTests } from "@/features/timelapse/genesisBarrier";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  useGlobalHistoryStore,
  type HistoryCommand,
} from "@/store/globalHistoryStore";

import { agentUpdateCodexEntry } from "./codex";

// 版を持つ小さな native の fake。書込みの IPC と、DB の読みだけを差し替える。
// 取り消しの版の判定は src-tauri/crates/grimodex-core/src/undo_journal.rs の規則に合わせる：
//   - AI の取り消し（agent_apply_undo_journal）は、すべての行の版をつなぎ替える。
//   - 画面からの取り消し・やり直し（codex_update の origin）は、取り消した行と
//     surface=manual の行だけをつなぎ替える。AI の行はつなぎ替えない。
// 読みは実物の codexStore と API を通し、DB の行だけを fake の行から返す。

const h = vi.hoisted(() => {
  interface Row {
    id: string;
    projectId: string;
    type: string;
    name: string;
    summary: string | null;
    content: string | null;
    notes: string | null;
    aliases: string | null;
    excludedAliases: string | null;
    readings: string | null;
    tagsCache: string | null;
    parentId: string | null;
    contextMode: string;
    icon: string | null;
    childrenBudget: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
  }
  interface Journal {
    id: string;
    surface: string;
    base: number;
    result: number;
    before: string;
    after: string;
  }
  interface Signal {
    promise: Promise<void>;
    resolve: () => void;
  }
  interface Gate {
    reached: Signal;
    release: Signal;
    /** 読みの結果を「行が無い」にする時だけ true。 */
    missing?: boolean;
  }
  const signal = (): Signal => {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const gate = (missing = false): Gate => ({
    reached: signal(),
    release: signal(),
    missing,
  });
  const ENTRY = "codex-1";
  const initialRow = (): Row => ({
    id: ENTRY,
    projectId: "project-1",
    type: "character",
    name: "初版",
    summary: null,
    content: null,
    notes: null,
    aliases: null,
    excludedAliases: null,
    readings: null,
    tagsCache: null,
    parentId: null,
    contextMode: "mentioned",
    icon: null,
    childrenBudget: null,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const s = {
    row: initialRow(),
    journals: new Map<string, Journal>(),
    calls: [] as Array<{ cmd: string; payload: Record<string, unknown> }>,
    currentProject: "project-1",
    /** 次の一覧の読み（一回だけ止める）。 */
    listGate: undefined as Gate | undefined,
    /** 次の codex の行の読み（API の getCodexEntry、一回だけ止める）。 */
    getGate: undefined as Gate | undefined,
    /** 次の AI 書込みの応答（一回だけ止める）。 */
    writeGate: undefined as Gate | undefined,
    writeFails: false,
    seq: 0,
  };
  const reset = (): void => {
    s.row = initialRow();
    s.journals.clear();
    s.calls.length = 0;
    s.currentProject = "project-1";
    s.listGate = undefined;
    s.getGate = undefined;
    s.writeGate = undefined;
    s.writeFails = false;
    s.seq = 0;
  };
  const conflict = (id: string): never => {
    throw new Error(
      `Codex entry '${id}' version conflict during journal restore`,
    );
  };
  const nextId = (prefix: string): string => `${prefix}-${++s.seq}`;

  async function invoke(
    cmd: string,
    args: { payload: Record<string, unknown> },
  ): Promise<unknown> {
    const p = args.payload;
    s.calls.push({ cmd, payload: p });
    const row = s.row;
    switch (cmd) {
      case "agent_codex_update": {
        if (s.writeGate) {
          const g = s.writeGate;
          s.writeGate = undefined;
          g.reached.resolve();
          await g.release.promise;
        }
        if (s.writeFails) throw new Error("ipc failed");
        if (p.baseVersion !== row.version) conflict(row.id);
        const jid = `j-${String(p.requestId)}`;
        const after = typeof p.name === "string" ? p.name : row.name;
        s.journals.set(jid, {
          id: jid,
          surface: "chat",
          base: row.version,
          result: row.version + 1,
          before: row.name,
          after,
        });
        row.name = after;
        row.version += 1;
        return {
          entityId: row.id,
          version: row.version,
          changeEventUid: nextId("change"),
          undoJournalId: jid,
          maintenanceTransactionId: nextId("maint"),
        };
      }
      case "codex_update": {
        const origin = p.origin;
        if (origin === "undo" || origin === "redo") {
          const j = s.journals.get(String(p.undoJournalId));
          if (!j) throw new Error(`journal ${String(p.undoJournalId)} missing`);
          const undo = origin === "undo";
          if (row.version !== (undo ? j.result : j.base)) conflict(row.id);
          const token = undo ? j.base : j.result;
          const replay = row.version + 1;
          for (const other of s.journals.values()) {
            if (other.id !== j.id && other.surface !== "manual") continue;
            if (other.base === token) other.base = replay;
            if (other.result === token) other.result = replay;
          }
          row.name = undo ? j.before : j.after;
          row.version = replay;
          return {
            entityId: row.id,
            version: replay,
            changeEventUid: nextId("change"),
            undoJournalId: j.id,
            maintenanceTransactionId: nextId("maint"),
          };
        }
        if (p.baseVersion !== row.version) conflict(row.id);
        const jid = `j-${String(p.requestId)}`;
        const after = typeof p.name === "string" ? p.name : row.name;
        s.journals.set(jid, {
          id: jid,
          surface: "manual",
          base: row.version,
          result: row.version + 1,
          before: row.name,
          after,
        });
        row.name = after;
        row.version += 1;
        return {
          entityId: row.id,
          version: row.version,
          changeEventUid: nextId("change"),
          undoJournalId: jid,
          maintenanceTransactionId: nextId("maint"),
        };
      }
      case "agent_apply_undo_journal": {
        const j = s.journals.get(String(p.journalId));
        if (!j) throw new Error(`journal ${String(p.journalId)} missing`);
        const undo = p.direction === "undo";
        if (row.version !== (undo ? j.result : j.base)) conflict(row.id);
        const token = undo ? j.base : j.result;
        const replay = (undo ? j.result : j.base) + 1;
        for (const other of s.journals.values()) {
          if (other.base === token) other.base = replay;
          if (other.result === token) other.result = replay;
        }
        row.name = undo ? j.before : j.after;
        row.version = replay;
        return undefined;
      }
      default:
        throw new Error(`unexpected native command: ${cmd}`);
    }
  }

  /** DB の行の読み。一覧の読み（cols なし）だけを止められる。読んだ時点の行を返す。 */
  async function readRows(
    cols: Record<string, unknown> | undefined,
    codex: boolean,
  ): Promise<unknown[]> {
    if (!codex) return [];
    const snapshot = { ...s.row };
    if (!cols && s.listGate) {
      const g = s.listGate;
      s.listGate = undefined;
      g.reached.resolve();
      await g.release.promise;
    }
    if (!cols) return [snapshot];
    return [
      Object.fromEntries(
        Object.keys(cols).map((key) => [
          key,
          (snapshot as unknown as Record<string, unknown>)[key],
        ]),
      ),
    ];
  }

  return { s, gate, reset, invoke, readRows, ENTRY };
});

vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "session-1",
  flushStrict: () => Promise.resolve(),
  acquireTimelapseReplacementFence: () => ({
    commit: () => undefined,
    release: () => undefined,
  }),
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => h.s.currentProject,
}));
vi.mock("@/features/license/gate", () => ({
  blockIfUnlicensed: () => false,
  LICENSE_WRITE_RESTRICTED_ERROR: "license",
}));
vi.mock("@/features/codex/typeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/typeApi")>()),
  listCodexTypes: async () => [],
}));
vi.mock("@/features/codex/codexMatchTargets", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/codex/codexMatchTargets")
  >()),
  listCodexMatchTargets: async () => [],
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: vi.fn(),
}));
// 行の読みだけを差し替える。API の内側の呼びは実物のまま DB の fake を通る。
vi.mock("@/features/codex/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/codex/api")>();
  return {
    ...actual,
    getCodexEntry: async (projectId: string, id: string) => {
      const g = h.s.getGate;
      if (g) {
        h.s.getGate = undefined;
        g.reached.resolve();
        await g.release.promise;
        if (g.missing) return undefined;
      }
      return actual.getCodexEntry(projectId, id);
    },
  };
});
vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  const query = (cols?: Record<string, unknown>) => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      where: () => chain,
      limit: () => chain,
      then: (
        resolve: (v: unknown[]) => unknown,
        reject: (r: unknown) => unknown,
      ) => h.readRows(cols, table === codexEntries).then(resolve, reject),
    };
    return chain;
  };
  return { db: { select: query, selectDistinct: query } };
});

const labelOf = (command: HistoryCommand): string =>
  command.operationId ?? "manual";
const past = (): HistoryCommand[] => useGlobalHistoryStore.getState().past;
const replayCalls = () =>
  h.s.calls.filter(
    (c) =>
      c.cmd === "agent_apply_undo_journal" ||
      (c.cmd === "codex_update" &&
        (c.payload.origin === "undo" || c.payload.origin === "redo")),
  );
const aiUpdate = (name: string) =>
  agentUpdateCodexEntry(
    { requestId: "req-ai", entryId: h.ENTRY, name },
    "chat-1",
    { writeOpts: { surface: "chat" } },
  );
const setCurrentProject = (projectId: string): void => {
  h.s.currentProject = projectId;
  publishCurrentProjectId(projectId);
};

/**
 * AI の更新が確定した後、一覧と行の読みの途中で、利用者が手で同じ項目を変える。
 * その後で AI の投影を終わらせる。
 */
async function aiUpdateThenManualEditInWindow(): Promise<void> {
  const g = h.gate();
  h.s.getGate = g;
  const ai = aiUpdate("AI名");
  await g.reached.promise;
  await useCodexStore
    .getState()
    .update(h.ENTRY, { name: "手の名" }, { baseVersion: 2 });
  g.release.resolve();
  await ai;
}

beforeEach(async () => {
  _resetTimelapseGenesisBarriersForTests();
  setCurrentProject("project-1");
  setCurrentWorkspaceIdentity({
    path: "/workspace/codex-history-order.test.gdx",
    openRevision: 1,
  });
  h.reset();
  useGlobalHistoryStore.getState().clear();
  useCodexStore.getState().resetForProject();
  await useCodexStore.getState().loadEntries();
});

describe("AI の項目更新と手の変更の取り消し順", () => {
  it("AI の記録は、読みの間に積まれた手の記録より先に段へ載る", async () => {
    await aiUpdateThenManualEditInWindow();

    expect(past().map(labelOf)).toEqual(["j-req-ai", "manual"]);
  });

  it("最初の取り消しは手の変更の記録を再生し、AI の記録は段に残る", async () => {
    await aiUpdateThenManualEditInWindow();

    await useGlobalHistoryStore.getState().undo();

    expect(replayCalls()[0]).toMatchObject({
      cmd: "codex_update",
      payload: { origin: "undo" },
    });
    expect(past().map(labelOf)).toEqual(["j-req-ai"]);
  });

  it("二回目の取り消しは AI の記録の journal を要求する", async () => {
    await aiUpdateThenManualEditInWindow();

    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().undo();

    expect(replayCalls().at(-1)).toMatchObject({
      cmd: "agent_apply_undo_journal",
      payload: { journalId: "j-req-ai" },
    });
  });

  it("書込みの応答が失敗したら、記録を積まない", async () => {
    h.s.writeFails = true;

    await expect(aiUpdate("AI名")).rejects.toThrow("ipc failed");

    expect(past()).toEqual([]);
  });

  it("作成後の行の読みが無いと分かったら、その記録だけを外し、間の手の記録は残す", async () => {
    const g = h.gate(true);
    h.s.getGate = g;
    const ai = aiUpdate("AI名");
    await g.reached.promise;
    await useCodexStore
      .getState()
      .update(h.ENTRY, { name: "手の名" }, { baseVersion: 2 });
    g.release.resolve();
    await ai;

    expect(past().map(labelOf)).toEqual(["manual"]);
  });

  it("書込みの最中に作品が切り替わったら、記録を積まない", async () => {
    const w = h.gate();
    h.s.writeGate = w;
    const ai = aiUpdate("AI名");
    await w.reached.promise;
    setCurrentProject("project-2");
    w.release.resolve();
    // 作品が変わった後の書込みの結果（拒まれても成功しても）は問わず、段だけを見る。
    try {
      await ai.catch(() => undefined);
    } finally {
      setCurrentProject("project-1");
    }

    expect(past()).toEqual([]);
  });

  it("記録を積んだ直後に取り消しても、投影の一覧の読みが後から届いて古い一覧が残らない", async () => {
    const l = h.gate();
    h.s.listGate = l;
    const ai = aiUpdate("AI名");
    await l.reached.promise;
    expect(past().map(labelOf)).toEqual(["j-req-ai"]);

    await useGlobalHistoryStore.getState().undo();
    expect(useCodexStore.getState().entries[0]?.name).toBe("初版");

    l.release.resolve();
    await ai;
    expect(useCodexStore.getState().entries[0]?.name).toBe("初版");
  });

  it("作品が変わった後は、一覧の読みの途中でも記録を段に載せない", async () => {
    const w = h.gate();
    h.s.writeGate = w;
    const l = h.gate();
    h.s.listGate = l;
    const ai = aiUpdate("AI名");
    await w.reached.promise;
    setCurrentProject("project-2");
    w.release.resolve();
    try {
      await l.reached.promise;
      expect(past()).toEqual([]);
    } finally {
      l.release.resolve();
      await ai.catch(() => undefined);
      setCurrentProject("project-1");
    }
  });
});

describe("fake の版の規則", () => {
  it("AI の取り消しは、手の変更で進んだ版に当たると版の衝突になる", async () => {
    await aiUpdateThenManualEditInWindow();

    await expect(
      h.invoke("agent_apply_undo_journal", {
        payload: { journalId: "j-req-ai", direction: "undo" },
      }),
    ).rejects.toThrow("version conflict");
  });
});
