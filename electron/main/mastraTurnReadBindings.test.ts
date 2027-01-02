import { expect, it, onTestFinished } from "vitest";
import { createAgentToolLoop } from "../shared/agentEventReads.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import { createTurnReadBindings } from "./mastraTurnReadBindings.js";

async function bindRead(
  tool: "search_snippets" | "get_scene" = "search_snippets",
) {
  const state = { anchorOrder: "Zz", failNames: false, failVisibility: false };
  const reads: unknown[] = [];
  const content =
    "<p>@手書き" +
    ["v", "h", "missing"]
      .map(
        (id) =>
          `<span data-label="旧名" data-type="mention" data-id="${id}">@旧名</span>`,
      )
      .join("") +
    "</p>";
  const read = (rows: unknown[]) =>
    JSON.stringify({ __grimodexDbResultKind: "read", rows });
  const dbExecute: NapiBackendLike["dbExecute"] = async (sql, params) => {
    if (sql.includes('from "projects"'))
      return read([{ phase_resolution_mode: "reading" }]);
    if (sql.includes('from "tree_nodes"')) {
      if (sql.startsWith('select "id", "title", "node_type"'))
        return read([{ id: "s", title: "場面", node_type: "scene" }]);
      if (sql.startsWith('select "content"')) {
        const body = JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                ...["v", "h", "missing"].map((id) => ({
                  type: "mention",
                  attrs: { id, label: "旧名" },
                })),
                { type: "text", text: "が笑った。" },
              ],
            },
          ],
        });
        return read([{ content: body }]);
      }
      const scene = {
        id: "s",
        parent_id: null,
        node_type: "scene",
        sort_order: "a0",
        story_time_order: null,
        archived_at: null,
        title: "場面",
        chronicle_start_time: null,
        chronicle_start_minute: null,
        chronicle_start_granularity: "minute",
        chronicle_precision: "minute",
        context_mode: "mentioned",
      };
      return read([
        scene,
        { ...scene, id: "anchor", sort_order: state.anchorOrder },
      ]);
    }
    if (sql.includes('from "snippets"'))
      return read([{ id: "sn", title: "題", tags_cache: null, content }]);
    if (sql.includes('from "codex_entry_phases"'))
      return read([
        {
          id: "phase",
          entry_id: "v",
          anchor_node_id: "anchor",
          label: "phase",
          summary_override: null,
          content_override: null,
          context_mode_override: "mentioned",
          created_at: "2026-01-01",
          updated_at: "2026-01-01",
          version: 1,
        },
      ]);
    if (sql.includes('from "codex_entries"')) {
      if (sql.includes('"context_mode"')) {
        reads.push(params);
        if (state.failVisibility) throw new Error("visibility");
        return read([
          { id: "v", summary: null, context_mode: "hidden" },
          { id: "h", summary: null, context_mode: "hidden" },
        ]);
      }
      reads.push("names");
      if (state.failNames) throw new Error("names");
      return read([
        { id: "v", name: "今の名", version: 0 },
        { id: "h", name: "秘名", version: 0 },
      ]);
    }
    return read([]);
  };
  const { bindings, clear } = await createTurnReadBindings({
    backend: {
      dbExecute,
      ftsSearch: async () =>
        JSON.stringify([{ sourceType: "snippet", id: "sn" }]),
    } as unknown as NapiBackendLike,
    identity: { senderId: 7, workspaceId: "workspace" } as never,
    hooks: {},
    projectId: "p",
    currentSceneId: "s",
    tokenizer: createPerCodePointTokenizer(),
    request: { tools: [tool], loop: { language: "ja" } } as never,
    toolDefinitions: [{ name: tool, description: "読み取り" }],
    resultTokenCap: 500,
    eventReads: createAgentToolLoop(),
  });
  onTestFinished(clear);
  const search = (query: string) =>
    bindings[0]!.execute(tool === "get_scene" ? { id: query } : { query }, {
      toolCallId: "read",
      signal: new AbortController().signal,
    });
  const preview = async () => {
    const rows: { preview: string }[] = JSON.parse((await search("手")).text);
    return rows[0]?.preview;
  };
  return { state, reads, search, preview };
}

it("get_scene は現在の場面で見える項目だけを今の名前で渡す", async () => {
  const { state, reads, search } = await bindRead("get_scene");
  const body = async () => JSON.parse((await search("s")).text).content;
  expect(await body()).toBe("@今の名が笑った。\n");
  expect(reads).toEqual(["names", ["p", "v", "h", "missing"]]);
  state.anchorOrder = "a1";
  expect(await body()).toBe("が笑った。\n");
});

it("search_snippets は名前を読んでから呼出しごとの場面順で言及を絞る", async () => {
  const { state, reads, preview } = await bindRead();
  expect(await preview()).toBe("@手書き@今の名");
  state.anchorOrder = "a1";
  expect(await preview()).toBe("@手書き");
  const ids = ["p", "v", "h", "missing"];
  expect(reads).toEqual(["names", ids, ids]);
});

it("search_snippets は名前の読みだけが失敗した時に言及を空文字にする", async () => {
  const { state, reads, preview } = await bindRead();
  state.failNames = true;
  expect(await preview()).toBe("@手書き");
  expect(reads).toEqual(["names"]);
  state.failNames = false;
  expect(await preview()).toBe("@手書き@今の名");
});

it("Main の検索は判定の失敗時に名前を付けず、旧名だけの一致を返さない", async () => {
  const { state, search, preview } = await bindRead();
  const empty = { text: "[]", summary: "0 snippets found" };
  expect(await search("旧名")).toMatchObject(empty);
  state.failVisibility = true;
  expect(await preview()).toBe("@手書き");
  expect(await search("@旧名")).toMatchObject(empty);
});
