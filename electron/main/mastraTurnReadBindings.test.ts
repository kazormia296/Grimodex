import { expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { createPerCodePointTokenizer } from "../shared/mastraRead/tokenizer.testSupport.js";
import * as visibility from "../shared/readDomain/core/codexVisibility.js";
import { createTurnReadBindings } from "./mastraTurnReadBindings.js";

it("Main の検索はターンの場面で名前を絞り、判定の失敗時は名前を付けない", async () => {
  const hidden = vi
    .spyOn(visibility, "listHiddenCodexIds")
    .mockResolvedValueOnce(new Set(["h"]))
    .mockRejectedValueOnce(new Error("DB"));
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
  const dbExecute = async (sql: string) => {
    if (sql.includes('from "tree_nodes"'))
      return read([
        {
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
        },
      ]);
    if (sql.includes('from "snippets"'))
      return read([{ id: "sn", title: "題", tags_cache: null, content }]);
    if (sql.includes('from "codex_entries"'))
      return read([
        { id: "v", name: "今の名", version: 0 },
        { id: "h", name: "秘名", version: 0 },
      ]);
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
    request: { tools: ["search_snippets"], loop: { language: "ja" } } as never,
    toolDefinitions: [{ name: "search_snippets", description: "検索" }],
    resultTokenCap: 500,
  });
  try {
    for (const preview of ["@手書き@今の名", "@手書き"]) {
      const result = await bindings[0]!.execute(
        { query: "手" },
        { toolCallId: "read", signal: new AbortController().signal },
      );
      expect(JSON.parse(result.text)).toMatchObject([{ preview }]);
    }
    hidden
      .mockResolvedValueOnce(new Set(["h"]))
      .mockRejectedValueOnce(new Error("DB"));
    for (const query of ["旧名", "@旧名"]) {
      const result = await bindings[0]!.execute(
        { query },
        { toolCallId: "read", signal: new AbortController().signal },
      );
      expect(result).toMatchObject({ text: "[]", summary: "0 snippets found" });
    }
    expect(hidden).toHaveBeenCalledWith(expect.anything(), {
      projectId: "p",
      sceneId: "s",
      entryIds: ["v", "h", "missing"],
    });
  } finally {
    clear();
    hidden.mockRestore();
  }
});
