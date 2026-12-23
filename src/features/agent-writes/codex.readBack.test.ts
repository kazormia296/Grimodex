import { beforeEach, describe, expect, it, vi } from "vitest";

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { _resetTimelapseGenesisBarriersForTests } from "@/features/timelapse/genesisBarrier";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { HistoryCommand } from "@/store/globalHistoryStore";

import { agentCreateCodexEntry, agentUpdateCodexEntry } from "./codex";

// 書込みの後に読み直した行を AI へ返すかは、共通の判定（canResolveCodexEntry）の
// 結果だけで決まる。判定は本物を通し、読みの入力（DB の行・段階の公開・木）だけを
// 差し替える。fake の DB は where を解釈せず、project の全行を返す。

interface FakeEntry {
  id: string;
  projectId: string;
  parentId: string | null;
  name: string;
  type: string;
  aliases: string | null;
  summary: string | null;
  content: string;
  tagsCache: string | null;
  contextMode: string;
}

// 履歴の store の代わり。実物と同じく、積んだ段は残り、同じ操作は二度積まず、
// 指定の段は参照で外す。残った段を records で見る。
const h = vi.hoisted(() => {
  const records: HistoryCommand[] = [];
  return {
    entries: [] as FakeEntry[],
    phases: [] as Array<Record<string, unknown>>,
    storeEntries: [] as Array<Record<string, unknown>>,
    readEntry: vi.fn(),
    invoke: vi.fn(),
    records,
    push: vi.fn((command: HistoryCommand): boolean => {
      if (records.some((r) => r.operationId === command.operationId))
        return false;
      records.push(command);
      return true;
    }),
    discard: vi.fn((command: HistoryCommand): void => {
      const index = records.lastIndexOf(command);
      if (index >= 0) records.splice(index, 1);
    }),
    dbFails: false,
    activeSceneId: "scene-1" as string | null,
    writeResult: {
      entityId: "e-1",
      version: 5,
      changeEventUid: "change-1",
      undoJournalId: "undo-1",
      maintenanceTransactionId: "maint-1",
    },
  };
});

vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "session-1",
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: {
    getState: () => ({
      entries: h.storeEntries,
      loadEntries: async () => undefined,
    }),
  },
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => ({
      isReplaying: false,
      push: h.push,
      discard: h.discard,
    }),
    subscribe: () => () => undefined,
  },
}));
vi.mock("@/features/attribution/aiAuthorship", () => ({
  aiAuthorshipAttrs: () => ({}),
}));
vi.mock("./authorshipSpans", () => ({
  extractAiSpansFromPmJson: () => [],
  syntheticAiSpans: () => [],
}));
vi.mock("./undoJournal", () => ({ applyUndoJournal: vi.fn() }));
vi.mock("@/features/codex/api", () => ({ getCodexEntry: h.readEntry }));
vi.mock("@/features/codex/version", () => ({
  getCodexEntryVersion: async () => 4,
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
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async (ids: string[]) =>
    h.phases.filter((p) => ids.includes(String(p["entryId"]))),
  listDetailOverridesByPhaseIds: async () => [],
}));
vi.mock("@/features/codex/prosemirrorTextExtractor", () => ({
  extractPlainText: (s: string) => s,
}));
vi.mock("@/features/chat/contextBuilder", () => ({
  countTokens: (s: string) => s.length,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      projectId: "project-1",
      activeSceneId: h.activeSceneId,
    }),
  },
}));
vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  const rows = (cols: Record<string, unknown> | undefined) =>
    h.entries.map((entry) => {
      if (!cols) return { ...entry };
      const row: Record<string, unknown> = {};
      for (const [key, column] of Object.entries(cols)) {
        row[key] =
          column === codexEntries.summary
            ? entry.summary
            : (entry as unknown as Record<string, unknown>)[key];
      }
      return row;
    });
  const query = (cols: Record<string, unknown> | undefined) => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (
        resolve: (v: unknown[]) => unknown,
        reject: (r: unknown) => unknown,
      ) =>
        (h.dbFails
          ? Promise.reject(new Error("read failure"))
          : Promise.resolve(table === codexEntries ? rows(cols) : [])
        ).then(resolve, reject),
    };
    return chain;
  };
  return { db: { select: query, selectDistinct: query } };
});

const NOW = "2026-01-01T00:00:00.000Z";

function node(id: string, sortOrder: string) {
  return {
    id,
    projectId: "project-1",
    parentId: null,
    nodeType: "scene" as const,
    title: id,
    synopsis: null,
    intent: null,
    sortOrder,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function dbRow(id: string, contextMode: string): FakeEntry {
  return {
    id,
    projectId: "project-1",
    parentId: null,
    name: "行の名前",
    type: "character",
    aliases: null,
    summary: "行の要約",
    content: "行の本文",
    tagsCache: null,
    contextMode,
  };
}

/** scene-2 から効く段階の文（scene-1 では効かない）。 */
function phaseAt(entryId: string, contextModeOverride: string) {
  return {
    id: `ph-${entryId}-${contextModeOverride}`,
    entryId,
    anchorNodeId: "scene-2",
    label: "後半",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride,
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** 読み直しで返る行（Codex の行の形）。名前は書込み後の値。 */
function readBackRow(id: string, contextMode: string) {
  return {
    id,
    projectId: "project-1",
    name: "書込み後の名前",
    type: "character",
    contextMode,
    summary: "行の要約",
    content: "行の本文",
    version: 5,
  };
}

/** 行を返さない時の成功の形（書込みの応答の ID と入力だけ）。 */
function ack(id: string, name: string, type: string) {
  return {
    id,
    name,
    type,
    version: 5,
    changeEventUid: "change-1",
  };
}

const update = (sceneId?: string | null) =>
  agentUpdateCodexEntry(
    { requestId: "req-1", entryId: "e-1", name: "入力の名前" },
    null,
    {
      writeOpts: {
        skipPolicyGate: true,
        ...(sceneId !== undefined ? { sceneId } : {}),
      },
    },
  );

const create = (requestId: string) =>
  agentCreateCodexEntry(
    { requestId, name: "作成の名前", type: "character" },
    null,
    { skipPolicyGate: true, sceneId: "scene-1" },
  );

beforeEach(() => {
  _resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId("project-1");
  setCurrentWorkspaceIdentity({
    path: "/workspace/codex-read-back.test.gdx",
    openRevision: 1,
  });
  h.entries = [dbRow("e-1", "mentioned")];
  h.phases = [];
  h.storeEntries = [
    {
      id: "e-1",
      name: "更新前の名前",
      type: "character",
      contextMode: "mentioned",
    },
  ];
  h.dbFails = false;
  h.activeSceneId = "scene-1";
  h.readEntry.mockReset();
  h.readEntry.mockResolvedValue(readBackRow("e-1", "mentioned"));
  h.push.mockClear();
  h.discard.mockClear();
  h.records.splice(0);
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(h.writeResult);
  usePhaseStore.setState({
    sceneTimeIndex: buildSceneTimeIndex([
      node("scene-1", "a0"),
      node("scene-2", "a1"),
    ]),
    resolutionMode: "reading",
  });
});

describe("書込みの後の読み直し：AI へ返すかは共通の判定で決める（判定は実物）", () => {
  it("基本が mentioned で段階の除外が無ければ、読み直した行を返し、取り消しの記録を 1 件積む", async () => {
    await expect(update("scene-2")).resolves.toMatchObject({
      id: "e-1",
      name: "書込み後の名前",
      summary: "行の要約",
    });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("場面が無い（null）で基本が mentioned なら、読み直した行を返す", async () => {
    await expect(update(null)).resolves.toMatchObject({
      id: "e-1",
      name: "書込み後の名前",
      summary: "行の要約",
    });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("基本が hidden でも、今の場面で段階が公開されていれば、読み直した行を返す", async () => {
    h.entries = [dbRow("e-1", "hidden")];
    h.phases = [phaseAt("e-1", "mentioned")];
    h.readEntry.mockResolvedValue(readBackRow("e-1", "hidden"));
    await expect(update("scene-2")).resolves.toMatchObject({
      id: "e-1",
      name: "書込み後の名前",
    });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("基本が hidden で、段階の公開が今の場面に届かなければ、名前と種類を返さず、入力と ID だけで成功の形を返す", async () => {
    h.entries = [dbRow("e-1", "hidden")];
    h.phases = [phaseAt("e-1", "mentioned")];
    h.readEntry.mockResolvedValue(readBackRow("e-1", "hidden"));
    await expect(update("scene-1")).resolves.toEqual(
      ack("e-1", "入力の名前", ""),
    );
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("基本が mentioned でも、段階の文の起点が無く AI から閉じていれば、名前と種類を返さない", async () => {
    h.phases = [{ ...phaseAt("e-1", "unknown-mode"), anchorNodeId: null }];
    await expect(update("scene-2")).resolves.toEqual(
      ack("e-1", "入力の名前", ""),
    );
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("場面の欄を省略したら、読み直した行の値は返さず、入力と ID だけを返す", async () => {
    h.entries = [dbRow("e-1", "hidden")];
    h.phases = [phaseAt("e-1", "mentioned")];
    h.readEntry.mockResolvedValue(readBackRow("e-1", "hidden"));
    h.activeSceneId = "scene-2";
    await expect(update()).resolves.toEqual(ack("e-1", "入力の名前", ""));
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("ターンの場面で除外の項目は、書込みの途中で画面の場面が公開に変わっても、名前と種類を返さない", async () => {
    h.entries = [dbRow("e-1", "hidden")];
    h.phases = [phaseAt("e-1", "mentioned")];
    h.readEntry.mockResolvedValue(readBackRow("e-1", "hidden"));
    h.invoke.mockImplementation(async () => {
      h.activeSceneId = "scene-2";
      return h.writeResult;
    });
    const result = await agentUpdateCodexEntry(
      { requestId: "req-1", entryId: "e-1", summary: "入力の要約" },
      null,
      { writeOpts: { skipPolicyGate: true, sceneId: "scene-1" } },
    );
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual(ack("e-1", "", ""));
    expect(JSON.stringify(result)).not.toContain("書込み後の名前");
  });

  it("ターンの場面で公開の項目は、書込みの途中で画面の場面が除外に変わっても、読み直した行を返す", async () => {
    h.entries = [dbRow("e-1", "hidden")];
    h.phases = [phaseAt("e-1", "mentioned")];
    h.readEntry.mockResolvedValue(readBackRow("e-1", "hidden"));
    h.invoke.mockImplementation(async () => {
      h.activeSceneId = "scene-1";
      return h.writeResult;
    });
    await expect(
      agentUpdateCodexEntry(
        { requestId: "req-1", entryId: "e-1", name: "入力の名前" },
        null,
        { writeOpts: { skipPolicyGate: true, sceneId: "scene-2" } },
      ),
    ).resolves.toMatchObject({ id: "e-1", name: "書込み後の名前" });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("作成も、ターンの場面で除外の項目は、切り替え先の場面で公開でも、読み直した行は返さず、入力の名前と種類だけを返す", async () => {
    h.entries = [dbRow("codex-entry:req-4", "hidden")];
    h.phases = [phaseAt("codex-entry:req-4", "mentioned")];
    h.readEntry.mockResolvedValue(readBackRow("codex-entry:req-4", "hidden"));
    h.invoke.mockImplementation(async () => {
      h.activeSceneId = "scene-2";
      return { ...h.writeResult, entityId: "codex-entry:req-4" };
    });
    const result = await agentCreateCodexEntry(
      { requestId: "req-4", name: "作成の名前", type: "character" },
      null,
      { skipPolicyGate: true, sceneId: "scene-1" },
    );
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual({
      id: "codex-entry:req-4",
      name: "作成の名前",
      type: "character",
      version: 5,
      changeEventUid: "change-1",
    });
    expect(JSON.stringify(result)).not.toContain("書込み後の名前");
  });

  it("判定の読みが失敗しても、成功の形で返し、名前と種類は入力だけにする", async () => {
    h.dbFails = true;
    await expect(update("scene-2")).resolves.toEqual(
      ack("e-1", "入力の名前", ""),
    );
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("読み直しが失敗しても、AI への返事は書込みが済んだ成功の形で、更新前の名前と種類は使わない", async () => {
    h.readEntry.mockRejectedValue(new Error("read failure"));
    const result = await update();
    expect(result).toEqual(ack("e-1", "入力の名前", ""));
    expect(JSON.stringify(result)).not.toContain("更新前の名前");
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("読み直しで行が見つからなければ、取り消しの記録は残さず、入力と ID だけで成功の形を返す", async () => {
    h.readEntry.mockResolvedValue(undefined);
    await expect(update()).resolves.toEqual(ack("e-1", "入力の名前", ""));
    // 書込みの応答の直後に積み、行が無いと分かったら、その段だけを外す。
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledTimes(1);
    expect(h.records).toEqual([]);
  });

  it("作成：判定が通れば、読み直した行を返す", async () => {
    h.entries = [dbRow("codex-entry:req-2", "mentioned")];
    h.invoke.mockResolvedValue({
      ...h.writeResult,
      entityId: "codex-entry:req-2",
    });
    h.readEntry.mockResolvedValue(
      readBackRow("codex-entry:req-2", "mentioned"),
    );
    await expect(create("req-2")).resolves.toMatchObject({
      id: "codex-entry:req-2",
      name: "書込み後の名前",
    });
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("作成：判定が通らなければ、入力の名前と種類で成功の形を返す", async () => {
    h.entries = [];
    h.invoke.mockResolvedValue({
      ...h.writeResult,
      entityId: "codex-entry:req-3",
    });
    h.readEntry.mockResolvedValue(
      readBackRow("codex-entry:req-3", "mentioned"),
    );
    await expect(create("req-3")).resolves.toEqual({
      id: "codex-entry:req-3",
      name: "作成の名前",
      type: "character",
      version: 5,
      changeEventUid: "change-1",
    });
    expect(h.push).toHaveBeenCalledTimes(1);
  });
});
