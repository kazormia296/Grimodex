import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import type { AgentMessagePayload } from "./agent/agentTypes";

// 候補探しの実行中に作品が切り替わっても、切替先の作品の内容を AI に送らない。
// 繰り返しと検索の道具は本物を使い、送信だけを記録する。DB は作品の id で絞る。

interface Row {
  id: string;
  projectId: string;
  name: string;
  type: string;
  summary: string;
  contextMode: string;
}

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  snippets: [] as Array<{ id: string; projectId: string; title: string }>,
  send: vi.fn(),
  recordUsage: vi.fn(),
  queries: 0,
  onQuery: null as null | (() => void),
  onTokenizer: null as null | (() => void),
}));

vi.mock("./chatApi", () => ({ sendAgentMessage: h.send }));
vi.mock("./contextBuilder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./contextBuilder")>()),
  ensureTokenizer: async () => h.onTokenizer?.(),
  countTokens: (text: string) => Math.ceil(text.length / 4),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: h.recordUsage,
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/codex/phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/phaseApi")>()),
  listPhasesByEntryIds: () => Promise.resolve([]),
}));
vi.mock("@/db/client", async () => {
  const { codexEntries, snippets } = await import("@/db/schema");
  const { SQLiteSyncDialect } = await import("drizzle-orm/sqlite-core");
  const dialect = new SQLiteSyncDialect();
  const query = () => {
    let table: unknown;
    let params: unknown[] = [];
    const chain: Record<string, unknown> = {
      from: (value: unknown) => ((table = value), chain),
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: (condition: SQL) => {
        params = dialect.sqlToQuery(condition).params;
        return chain;
      },
      groupBy: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown[]) => unknown) => {
        const found =
          table === codexEntries
            ? h.rows
                .filter(
                  (row) =>
                    params.includes(row.projectId) || params.includes(row.id),
                )
                .map((row) => ({
                  ...row,
                  storedSummary: row.summary,
                  parentId: null,
                  aliases: null,
                  content: "{}",
                  tagsCache: "[]",
                }))
            : table === snippets
              ? h.snippets
                  .filter((row) => params.includes(row.projectId))
                  .map((row) => ({ ...row, content: "夜", tagsCache: "[]" }))
              : [];
        return Promise.resolve(found).then((value) => {
          h.queries++;
          h.onQuery?.();
          return resolve(value);
        });
      },
    };
    return chain;
  };
  return { db: { select: query, selectDistinct: query } };
});

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { runContextCreator } from "./contextCreatorApi";

function openProject(projectId: string) {
  publishCurrentProjectId(projectId);
  useTreeStore.setState({ projectId, activeSceneId: undefined });
  usePhaseStore.setState((state) => ({
    projectEpoch: state.projectEpoch + 1,
    sceneTimeIndex: buildSceneTimeIndex([]),
  }));
}

const reply = (blocks: unknown[], stopReason: string) => ({
  blocks,
  stopReason,
  inputTokens: null,
  outputTokens: null,
});
let call = 0;
const callTool = (name: string, input: Record<string, unknown>) =>
  reply([{ type: "tool_use", id: `call-${++call}`, name, input }], "tool_use");
const search = () => callTool("list_codex_by_type", { type: "character" });
const searchSnippets = () => callTool("search_snippets", { query: "夜" });
const finish = () =>
  reply([{ type: "text", content: '[{"id":"a-1"}]' }], "end_turn");

/** 送った内容。会話の配列は後から伸びるので、送った時点の写しを取る。 */
let sent: string[] = [];
function onSend(steps: Array<() => unknown>) {
  h.send.mockImplementation((messages: AgentMessagePayload[]) => {
    sent.push(JSON.stringify(messages));
    return Promise.resolve(steps[sent.length - 1]!());
  });
}

describe("候補探しの実行中の作品の切替", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent = [];
    h.queries = 0;
    h.onQuery = null;
    h.onTokenizer = null;
    h.rows = [
      ["a-1", "A", "元の作品の人物", "mentioned"],
      ["b-1", "B", "切替先の人物", "mentioned"],
      ["b-2", "B", "切替先の非表示の人物", "hidden"],
    ].map(([id, projectId, name, contextMode]) => ({
      id: id!,
      projectId: projectId!,
      name: name!,
      type: "character",
      summary: `${name}の概要`,
      contextMode: contextMode!,
    }));
    h.snippets = [
      { id: "s-a", projectId: "A", title: "夜 元の作品の断片" },
      { id: "s-b", projectId: "B", title: "夜 切替先の断片" },
    ];
    setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
    useWorkspaceStore.setState({
      activeWorkspacePath: "/workspace",
      workspaceSwitchInProgress: false,
    });
    openProject("A");
  });

  const run = (signal?: AbortSignal) =>
    runContextCreator("人物", [], "claude-sonnet-4-5", signal);
  const expectNothingFromB = () => {
    expect(sent.join("\n")).not.toContain("切替先");
  };

  // 止まり方には触れず、送った文だけを見る。作りを替えても受入れの条件に使える。
  describe.each([
    { kind: "Codex", tool: search, own: "元の作品の人物" },
    { kind: "スニペット", tool: searchSnippets, own: "元の作品の断片" },
  ])("$kind の検索", ({ tool, own }) => {
    it("切り替えなければ、元の作品の結果を送る", async () => {
      onSend([tool, finish]);
      await run();
      expect(sent.join("\n")).toContain(own);
      expectNothingFromB();
    });

    it("道具を呼ぶ前に切り替えても、切替先の内容を送らない", async () => {
      onSend([
        () => {
          openProject("B");
          return tool();
        },
        finish,
      ]);
      await run().catch(() => undefined);
      expect(sent.length).toBeGreaterThan(0);
      expectNothingFromB();
    });

    it("検索の途中で切り替えても、次の検索で切替先の内容を送らない", async () => {
      // 切替は 1 回だけ。問い合わせのたびに切り替えると、全項目が非表示の扱いになる。
      h.onQuery = () => {
        h.onQuery = null;
        openProject("B");
      };
      onSend([tool, tool, finish]);
      await run().catch(() => undefined);
      expect(sent.length).toBeGreaterThan(0);
      expectNothingFromB();
    });
  });

  it("監査は、始めた作品と作業場に、1 回の候補探しで 1 つの操作として付ける", async () => {
    onSend([search, finish]);
    await run();
    const audits = h.send.mock.calls.map(
      (args) => args[2] as Record<string, unknown>,
    );
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(audit).toMatchObject({
        projectId: "A",
        expectedWorkspacePath: "/workspace",
        operationId: audits[0]!.operationId,
      });
    }

    sent = [];
    onSend([finish]);
    await run();
    const next = h.send.mock.calls[2]![2] as Record<string, unknown>;
    expect(next.operationId).not.toBe(audits[0]!.operationId);
  });

  it("切り替えなければ、元の作品の検索結果を送る", async () => {
    onSend([search, finish]);
    const found = await run();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("元の作品の人物");
    expect(found.map((entry) => entry.id)).toEqual(["a-1"]);
    expect(h.recordUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: "A" }),
    );
  });

  it("道具を呼ぶ前に切り替わったら、切替先を検索せず、次も送らない", async () => {
    onSend([
      () => {
        openProject("B");
        return search();
      },
      finish,
    ]);
    await expect(run()).rejects.toThrow("authority changed");
    expect(h.queries).toBe(0);
    expect(sent).toHaveLength(1);
    expectNothingFromB();
  });

  it("検索の途中で切り替わったら、次を送らずに止まる", async () => {
    h.onQuery = () => openProject("B");
    onSend([search, finish]);
    await expect(run()).rejects.toThrow("authority changed");
    expect(sent).toHaveLength(1);
    expectNothingFromB();
  });

  it("作品の id が同じでも、作業場が替わったら止まる", async () => {
    onSend([
      () => {
        useWorkspaceStore.setState({ activeWorkspacePath: "/copy" });
        return search();
      },
      finish,
    ]);
    await expect(run()).rejects.toThrow("authority changed");
    expect(sent).toHaveLength(1);
  });

  it("送る前の確認の間に切り替わったら、指示も送らない", async () => {
    h.onTokenizer = () => openProject("B");
    onSend([finish]);
    await expect(run()).rejects.toThrow("authority changed");
    expect(sent).toHaveLength(0);
  });

  it("最後の応答の間に切り替わったら、元の作品の候補を返さない", async () => {
    onSend([
      () => {
        openProject("B");
        return finish();
      },
    ]);
    await expect(run()).rejects.toThrow("authority changed");
    expect(h.recordUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: "A" }),
    );
  });

  it("監査の記録を待つ間に切り替わったら、送る直前の関門が断る", async () => {
    onSend([finish]);
    await run();
    const allowDispatch = h.send.mock.calls[0]!.at(-1) as () => boolean;
    expect(allowDispatch()).toBe(true);
    openProject("B");
    expect(allowDispatch()).toBe(false);
  });

  it("中止したら、検索の後に次を送らない", async () => {
    const abort = new AbortController();
    h.onQuery = () => abort.abort();
    onSend([search, finish]);
    await expect(run(abort.signal)).resolves.toEqual([]);
    expect(sent).toHaveLength(1);
    expect(h.send.mock.calls[0]!.at(-2)).toBe(abort.signal);
  });
});
