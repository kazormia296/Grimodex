import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import type {
  CoreNativeReads,
  CoreReadContext,
  CoreReadDbClient,
  CoreTreeState,
} from "../../mastraRead/ports.js";
import { checkReadSql } from "../../mastraRead/sql.js";
import { MAIN_READ_TABLE_SET } from "../../mastraRead/tables.js";
import { createCoreReadDb } from "./readDb.js";
import { createReadExecutors } from "./readExecutors.js";
import {
  buildLikeOrCondition,
  EXCERPT_MAX_CHARS,
  ftsHitIds,
  orderByIds,
  parseTagsCacheNames,
  plainTextExcerpt,
} from "./searchHelpers.js";
import { treeNodes } from "../db/schema.js";
import snippetSearchCases from "./snippetSearchCases.json" with { type: "json" };

interface Captured {
  readonly sql: string;
  readonly params: unknown[];
  readonly method: string;
}

const doc = (text: string): string =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

/** A statement client that records what it is given and answers by the table of the statement. */
function makeCtx(
  opts: {
    answers?: Record<string, unknown[][]>;
    read?: CoreReadDbClient;
    visibleCodexNames?: CoreReadContext["visibleCodexNames"];
    fts?: CoreNativeReads["fts"];
    projectId?: string | (() => string);
  } = {},
) {
  const captured: Captured[] = [];
  const client: CoreReadDbClient = async (sql, params, method) => {
    captured.push({ sql, params, method });
    if (opts.read) return opts.read(sql, params, method);
    const table = /from "([a-z_]+)"/u.exec(sql)?.[1] ?? "";
    return { rows: opts.answers?.[table] ?? [] };
  };
  const fts = vi.fn(opts.fts ?? (async () => []));
  const getTreeState = vi.fn(
    () =>
      ({
        projectId:
          typeof opts.projectId === "function"
            ? opts.projectId()
            : (opts.projectId ?? "p1"),
        nodes: [],
        activeSceneId: null,
      }) as CoreTreeState,
  );
  const ctx: CoreReadContext = {
    visibleCodexNames: opts.visibleCodexNames,
    getDb: () => createCoreReadDb(client),
    getTreeState,
    body: {
      barrier: "none",
      readSceneBody: async () => "",
      readSceneBodies: async () => new Map<string, string>(),
    },
    // search_scenes・search_snippets は foreshadowOpen を読まない（PR-5b で足した port）。
    native: {
      fts,
      foreshadowOpen: async () => ({ foreshadows: [], setups: [] }),
      foreshadowListWithLabels: async () => ({ foreshadows: [], setups: [] }),
    },
    countTokens: (text) => text.length,
  };
  return { executors: createReadExecutors(ctx), captured, fts, getTreeState };
}

describe("search_scenes", () => {
  it("asks fts for scope scenes_live with limit 10 (Native leaves archived scenes out), trims the query, and passes the project", async () => {
    const { executors, fts } = makeCtx();
    const result = await executors.search_scenes({ query: "  アリア  " });
    expect(fts).toHaveBeenCalledTimes(1);
    expect(fts).toHaveBeenCalledWith({
      projectId: "p1",
      query: "アリア",
      scope: "scenes_live",
      limit: 10,
    });
    expect(result).toEqual({
      name: "search_scenes",
      content: [],
      summary: "0 scenes found",
      tokensUsed: 2,
    });
  });

  it("does not read the database when fts finds nothing", async () => {
    const { executors, captured } = makeCtx({ fts: async () => [] });
    await executors.search_scenes({ query: "アリア" });
    expect(captured).toEqual([]);
  });

  it("drops an archived scene in its own condition, keeps fts order and cuts to 10", async () => {
    // The tool keeps its own condition although `scenes_live` leaves archived
    // scenes out (the in-browser mock answers every scope in one list and
    // drops none). fts answers 12 scenes here, the first two archived: the
    // statement carries the `archived_at is null` condition, and the rows come
    // back in fts order.
    const ids = Array.from({ length: 12 }, (_, i) => `n${i}`);
    const live = ids.slice(2);
    const { executors, captured, fts } = makeCtx({
      fts: async () => ids.map((id) => ({ sourceType: "scene", id })),
      answers: {
        tree_nodes: [...live]
          .reverse()
          .map((id) => [id, `T ${id}`, doc(`本文 ${id}`)]),
      },
    });
    const result = await executors.search_scenes({ query: "アリア" });
    expect(fts).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    const { sql, params, method } = captured[0]!;
    expect(sql).toMatch(/"tree_nodes"\."archived_at" is null/u);
    expect(sql).toMatch(/"tree_nodes"\."node_type" = \?/u);
    expect(params).toEqual(["p1", "scene", ...ids]);
    expect(method).toBe("all");
    expect(checkReadSql(sql, MAIN_READ_TABLE_SET)).toMatchObject({ ok: true });
    expect((result.content as Array<{ id: string }>).map((r) => r.id)).toEqual(
      live.slice(0, 10),
    );
    expect(result.summary).toBe("10 scenes found");
  });

  it("drops a hit whose source type is another scope's, and a short token goes to LIKE-OR without fts", async () => {
    const mixed = makeCtx({
      fts: async () => [
        { sourceType: "codex", id: "c1" },
        { sourceType: "scene", id: "n1" },
      ],
      answers: { tree_nodes: [["n1", "T", doc("x")]] },
    });
    await mixed.executors.search_scenes({ query: "アリア" });
    expect(mixed.captured[0]!.params).toEqual(["p1", "scene", "n1"]);

    const short = makeCtx({
      answers: { tree_nodes: [["n1", "T", doc("魔法")]] },
    });
    const result = await short.executors.search_scenes({ query: "魔法" });
    expect(short.fts).not.toHaveBeenCalled();
    expect(short.captured[0]!.sql).toMatch(/limit \?/u);
    expect(short.captured[0]!.params).toEqual([
      "p1",
      "scene",
      "%魔法%",
      "%魔法%",
      10,
    ]);
    expect(result.content).toEqual([{ id: "n1", title: "T", excerpt: "魔法" }]);
  });

  it("短い語の一致と順序に言及の今の名前を使わず、抜粋だけを変える", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE tree_nodes (
        id TEXT, project_id TEXT, node_type TEXT, archived_at TEXT,
        title TEXT, content TEXT
      )`);
      const insert = sqlite.prepare(
        "INSERT INTO tree_nodes VALUES (?, 'p1', 'scene', NULL, ?, ?)",
      );
      const body = JSON.stringify({
        type: "doc",
        content: [{ type: "mention", attrs: { id: "v", label: "旧名" } }],
      });
      insert.run("b", "港", body);
      insert.run("a", "海", doc("港"));
      insert.run("c", "空", body);
      const { executors } = makeCtx({
        visibleCodexNames: async () => new Map([["v", "港町"]]),
        read: async (sql, params) => ({
          rows: sqlite
            .prepare(sql)
            .all(...(params as SQLInputValue[]))
            .map(Object.values),
        }),
      });
      expect((await executors.search_scenes({ query: "港" })).content).toEqual([
        { id: "b", title: "港", excerpt: "@港町" },
        { id: "a", title: "海", excerpt: "港" },
      ]);
      expect(
        (await executors.search_scenes({ query: "港町" })).content,
      ).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it.each(["旅立ち", "旅"])(
    "M の検索 %s は表示順で同じ SQL 行の版だけを返す",
    async (query) => {
      const sqlite = new DatabaseSync(":memory:");
      try {
        sqlite.exec(`CREATE TABLE tree_nodes (
        id TEXT PRIMARY KEY, project_id TEXT, node_type TEXT, archived_at TEXT,
        title TEXT, content TEXT, version INTEGER
      )`);
        const insert = sqlite.prepare(
          "INSERT INTO tree_nodes VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        const ids = Array.from({ length: 12 }, (_, i) => `n${i}`);
        for (const [i, id] of ids.entries()) {
          insert.run(
            id,
            "p1",
            "scene",
            null,
            "旅立ち",
            doc(`旅立ち前の本文 ${id}`),
            i,
          );
        }
        insert.run("archived", "p1", "scene", "2026-01-01", "旅立ち", "", 31);
        insert.run("foreign", "p2", "scene", null, "旅立ち", "", 32);
        insert.run("folder", "p1", "folder", null, "旅立ち", "", 33);
        const ranked = [...ids].reverse();
        const h = makeCtx({
          fts: async () =>
            ["foreign", "folder", "archived", "missing", ...ranked].map(
              (id) => ({ sourceType: "scene", id }),
            ),
          read: async (sql, params) => {
            const selected = sqlite
              .prepare(sql)
              .all(...(params as SQLInputValue[]));
            if (sql.includes('"version"')) {
              sqlite.exec(
                "UPDATE tree_nodes SET version = version + 100, content = ''",
              );
            }
            return { rows: selected.map((row) => Object.values(row)) };
          },
        });
        const params = { query };
        const legacy = await h.executors.search_scenes(params);
        const { sourceBasis, ...recorded } = await h.executors.search_scenes(
          params,
          true,
        );
        const expectedIds = (query === "旅立ち" ? ranked : ids).slice(0, 10);
        expect(h.captured).toHaveLength(2);
        expect(h.captured[0]!.sql).not.toContain('"version"');
        expect(h.captured[1]!.sql).toContain('"version"');
        expect(JSON.stringify(recorded)).toBe(JSON.stringify(legacy));
        expect(
          (recorded.content as Array<{ id: string }>).map((row) => row.id),
        ).toEqual(expectedIds);
        expect(sourceBasis).toEqual(
          expectedIds.map((id) => ({
            sourceKind: "tree_node",
            sourceId: id,
            version: String(ids.indexOf(id)),
          })),
        );
      } finally {
        sqlite.close();
      }
    },
  );

  it("fails closed on a malformed fts answer instead of turning it into 0 found", async () => {
    for (const bad of [
      undefined,
      null,
      "x",
      {},
      { hits: [] },
      [null],
      [1],
      [{ sourceType: "scene" }],
      [{ id: "n1" }],
      [{ sourceType: "scene", id: 3 }],
      [{ sourceType: 1, id: "n1" }],
      [{ sourceType: "scene", id: "n1" }, null],
    ]) {
      const { executors, captured } = makeCtx({ fts: async () => bad });
      await expect(
        executors.search_scenes({ query: "アリア" }),
        JSON.stringify(bad),
      ).rejects.toThrow(/^fts_search: /u);
      expect(captured, JSON.stringify(bad)).toEqual([]);
    }
  });

  it("does not swallow a failure of fts", async () => {
    const { executors } = makeCtx({
      fts: async () => {
        throw new Error("fts down");
      },
    });
    await expect(executors.search_scenes({ query: "アリア" })).rejects.toThrow(
      "fts down",
    );
  });
});

describe("search_snippets", () => {
  const note =
    "Only the top candidates are checked, so a snippet may exist even if it is not listed.";
  // `visible` 件だけが返り、残りは言及だけの一致で落ちる。
  const searchWith = async (
    query: string,
    candidates: number,
    visible: number,
  ) => {
    const hidden = `<p><span data-type="mention" data-id="h">${query}</span></p>`;
    const rows = Array.from({ length: candidates }, (_, i) => [
      `s${i}`,
      "題",
      null,
      i < visible ? doc(query) : hidden,
    ]);
    const { executors } = makeCtx({
      fts: async () => rows.map(([id]) => ({ sourceType: "snippet", id })),
      answers: { snippets: rows },
    });
    return executors.search_snippets({ query });
  };

  it.each([
    ["老魔術師", 0, 0],
    ["老魔術師", 10, 10],
    ["老魔術師", 49, 2],
    ["老魔", 49, 2],
    ["老魔術師", 50, 2],
    ["老魔", 50, 2],
  ])(
    "確かめなかった候補が無い時は注記を付けない: %s 候補 %i 件",
    async (query, candidates, visible) => {
      const result = await searchWith(query, candidates, visible);
      expect(result.summary).toBe(`${visible} snippets found`);
    },
  );

  it.each([
    ["老魔術師", 50, 50],
    ["老魔", 50, 50],
  ])(
    "確かめなかった候補があり得る時は注記を付ける: %s 候補 %i 件",
    async (query, candidates, visible) => {
      const result = await searchWith(query, candidates, visible);
      expect(result.summary).toBe(
        `${Math.min(visible, 10)} snippets found. ${note}`,
      );
    },
  );

  it.each([
    ["老魔術師", 11, 11],
    ["老魔", 11, 11],
    ["老魔術師", 49, 49],
  ])(
    "10 件で打ち切って確かめていない候補が残る時は注記を付ける: %s 候補 %i 件",
    async (query, candidates, visible) => {
      const result = await searchWith(query, candidates, visible);
      expect(result.summary).toBe(`10 snippets found. ${note}`);
    },
  );

  it.each(["旧名札", "旧名"])(
    "候補の先頭に言及だけの行があっても、検索順の先頭10件と件数は同じ: %s",
    async (query) => {
      const sqlite = new DatabaseSync(":memory:");
      try {
        sqlite.exec(`CREATE TABLE snippets (
          id TEXT PRIMARY KEY, project_id TEXT, title TEXT, tags_cache TEXT, content TEXT
        )`);
        const insert = sqlite.prepare(
          "INSERT INTO snippets VALUES (?, 'p1', '題', NULL, ?)",
        );
        const ids = Array.from({ length: 12 }, (_, i) => `s${i}`);
        const ranked = query === "旧名札" ? [...ids].reverse() : ids;
        const content = ranked.slice(0, 10).map((id) => ({
          id,
          title: "題",
          tags: [],
          preview: "旧名札",
        }));
        for (const count of [0, 12]) {
          sqlite.exec("DELETE FROM snippets");
          const first = Array.from({ length: count }, (_, i) => `m${i}`);
          for (const id of first)
            insert.run(id, '<p><span data-type="mention">@旧名札</span></p>');
          for (const id of ids) insert.run(id, "旧名札");
          const { executors } = makeCtx({
            fts: async ({ limit }) =>
              [...first, ...ranked]
                .slice(0, limit)
                .map((id) => ({ sourceType: "snippet", id })),
            read: async (sql, params) => ({
              rows: sqlite
                .prepare(sql)
                .all(...(params as SQLInputValue[]))
                .map((row) => Object.values(row)),
            }),
          });
          expect(await executors.search_snippets({ query })).toEqual({
            name: "search_snippets",
            content,
            summary: `10 snippets found. ${note}`,
            tokensUsed: JSON.stringify(content).length,
          });
        }
      } finally {
        sqlite.close();
      }
    },
  );

  it.each(["旧名札", "旧名"])(
    "意味づけ・コメント・リンクや JSON の印の属性だけでは返さない: %s",
    async (query) => {
      const bodies = [
        '<p><span data-codex-semantic-link="" data-codex-entry-label="旧名札">文</span></p>',
        '<p><span data-codex-semantic-link="" data-codex-entry-id="旧名札">文</span></p>',
        '<p><span data-comment="" data-comment-body="旧名札">文</span></p>',
        '<p><a href="旧名札">文</a></p>',
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "文",
                  marks: [{ type: "comment", attrs: { text: "旧名札" } }],
                },
              ],
            },
          ],
        }),
        '<p><span data-codex-entry-label="旧名札">旧名札</span></p>',
      ];
      const { executors } = makeCtx({
        fts: async () => [{ sourceType: "snippet", id: "5" }],
        answers: {
          snippets: [["5", "題", null, bodies[5]!]],
        },
      });
      const result = await executors.search_snippets({ query });
      expect(result.content).toEqual([
        { id: "5", title: "題", tags: [], preview: "旧名札" },
      ]);
    },
  );

  it.each(["旧名札", "旧名"])(
    "非表示の言及だけが一致した候補は結果にも件数にも含めない: %s",
    async (query) => {
      const hidden = '<span data-type="mention" data-id="h">@旧名札</span>';
      const visible = hidden.replace('"h"', '"v"');
      const rows = [
        ["hidden", "題", null, `<p>${hidden}</p>`],
        ["mixed", "題", null, `<p>${visible}${hidden}</p>`],
        ["missing", "題", null, `<p>${hidden.replace(' data-id="h"', "")}</p>`],
        ["cut", "題", null, `<p>${hidden.slice(0, -3)}`],
        ["attribute", "題", null, `<p title="旧名札">${hidden}</p>`],
        ["body", "題", null, `<p>${hidden}${"あ".repeat(300)}旧名札</p>`],
        ["title", "旧名札", null, `<p>${hidden}</p>`],
        ["tag", "題", '[{"name":"旧名札"}]', `<p>${hidden}</p>`],
        ["visible", "題", null, `<p>${visible}</p>`],
        ["plain", "題", null, '<p title="旧名札">本文</p>'],
      ];
      const { executors } = makeCtx({
        visibleCodexNames: async () => new Map([["v", "今の名"]]),
        fts: async () => rows.map(([id]) => ({ sourceType: "snippet", id })),
        answers: { snippets: rows },
      });
      const result = await executors.search_snippets({ query });
      expect(result.content).toMatchObject([
        { id: "body", preview: expect.stringContaining("旧名札") },
        { id: "title", preview: "" },
        { id: "tag", tags: ["旧名札"], preview: "" },
        { id: "plain", preview: "本文" },
      ]);
      expect(result.summary).toBe("4 snippets found");
      expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
    },
  );

  it.each([
    ...snippetSearchCases.semanticLinks,
    ...snippetSearchCases.semanticLinksTs,
  ] as [string, string, boolean][])(
    "意味リンクの本文を照合する: %s / %s",
    async (query, text, matches) => {
      const body = `<p><span data-codex-semantic-link="" data-codex-entry-label="旧名札">${text}</span></p>`;
      const rows = [
        ["link", "題", null, body],
        ["plain", "題", null, `<p>${query}</p>`],
      ];
      const { executors } = makeCtx({
        fts: async () => rows.map(([id]) => ({ sourceType: "snippet", id })),
        answers: { snippets: rows },
      });
      const result = await executors.search_snippets({ query });
      const plain = { id: "plain", preview: query };
      expect(result.content).toMatchObject(
        matches ? [{ id: "link", preview: text }, plain] : [plain],
      );
    },
  );

  it.each(["旧名札", "別人名"])(
    "札を %s に替えても候補を変えず、リンクをまたぐ短い語を拾う",
    async (label) => {
      const sqlite = new DatabaseSync(":memory:");
      try {
        sqlite.exec(`CREATE TABLE snippets (
          id TEXT PRIMARY KEY, project_id TEXT, title TEXT, tags_cache TEXT, content TEXT
        )`);
        sqlite.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, language TEXT);
          INSERT INTO projects VALUES ('p1', 'ja')`);
        const insert = sqlite.prepare(
          "INSERT INTO snippets VALUES (?, 'p1', '題', NULL, ?)",
        );
        insert.run(
          "link",
          `<p><span data-codex-entry-label="${label}">文章です</span></p>`,
        );
        const { executors } = makeCtx({
          read: async (sql, params) => ({
            rows: sqlite
              .prepare(sql)
              .all(...(params as SQLInputValue[]))
              .map(Object.values),
          }),
          fts: async () => [{ sourceType: "snippet", id: "link" }],
        });
        const search = (query: string) => executors.search_snippets({ query });
        for (const query of [
          "旧名札 %",
          "旧名札 _",
          "旧名札 \\",
          "旧名札 ___",
          "%",
          "_",
          "\\",
          "旧名札",
          "旧名",
          '札"',
          '"旧名札',
        ]) {
          expect(await search(query)).toMatchObject({
            content: [],
            summary: "0 snippets found",
          });
        }
        for (const query of ["文章です", "旧名札 文"]) {
          expect(await search(query)).toMatchObject({
            content: [{ id: "link", preview: "文章です" }],
            summary: "1 snippets found",
          });
        }
        insert.run(
          "split",
          `<p>文<span data-codex-entry-label="${label}">章</span></p>`,
        );
        expect((await search("文章")).content).toMatchObject([
          { id: "link" },
          { id: "split" },
        ]);
        insert.run(
          "literal",
          `<p><span data-codex-entry-label="${label}">%_\\</span></p>`,
        );
        for (const query of ["旧名札 %", "旧名札 _", "旧名札 \\"]) {
          expect((await search(query)).content).toMatchObject([
            { id: "literal" },
          ]);
        }
      } finally {
        sqlite.close();
      }
    },
  );

  it.each([
    ["ja", "魔法使い 文", "X", "文章です"],
    ["ja", "魔法使い 文", "魔法使い", "文章です"],
    ["en", "runs to", "Ann", "She was running to the door."],
    ["en", "runs to", "runs", "She was running to the door."],
  ])(
    "%s の混在検索 %s は札 %s ではなく表示中の短い語を拾う",
    async (language, query, label, preview) => {
      const body =
        language === "ja"
          ? `<p><span data-codex-entry-label="${label}">文章です</span></p>`
          : `<p>She was <span data-codex-entry-label="${label}">running</span> to the door.</p>`;
      const rows = [
        [
          "hidden",
          "題",
          null,
          `<p><span data-codex-entry-label="${query}">別</span></p>`,
        ],
        ["link", "題", null, body],
      ];
      const { executors } = makeCtx({
        answers: { projects: [[language]], snippets: rows },
      });
      expect(await executors.search_snippets({ query })).toMatchObject({
        content: [{ id: "link", preview }],
        summary: "1 snippets found",
      });
    },
  );

  it.each(["別人名", "needle".repeat(20)])(
    "札にかかわらず可視索引の順と件数を保つ: %s",
    async (label) => {
      const { executors } = makeCtx({
        fts: async () => [
          { sourceType: "snippet", id: "a" },
          { sourceType: "snippet", id: "b" },
        ],
        answers: {
          snippets: [
            [
              "b",
              "題",
              null,
              `<p><span data-codex-entry-label="${label}">needle</span></p>`,
            ],
            [
              "a",
              "題",
              null,
              '<p><span data-codex-entry-label="別人名">needle</span></p>',
            ],
          ],
        },
      });
      expect(
        await executors.search_snippets({ query: "needle" }),
      ).toMatchObject({
        content: [{ id: "a" }, { id: "b" }],
        summary: "2 snippets found",
      });
    },
  );

  it.each(["Ann", "runs"])(
    "英語の可視索引で running に一致した runs を残す: %s",
    async (label) => {
      const { executors } = makeCtx({
        fts: async () => [{ sourceType: "snippet", id: "link" }],
        answers: {
          projects: [["en"]],
          snippets: [
            [
              "link",
              "Title",
              null,
              `<p>She was <span data-codex-entry-label="${label}">running</span>.</p>`,
            ],
          ],
        },
      });
      expect(await executors.search_snippets({ query: "runs" })).toMatchObject({
        content: [{ id: "link", preview: "She was running." }],
        summary: "1 snippets found",
      });
    },
  );

  it.each(snippetSearchCases.mentions as [string, string, string, boolean][])(
    "言及 %s を除いた題・タグ・本文だけを照合する: %s / %s",
    async (label, query, visible, matches) => {
      const span = `<span data-type="mention" data-id="h" data-label="${label}">@${label}</span>`;
      const rows = [
        ["title", `題${visible}`, null, `<p>${span}</p>`],
        ["tag", "題", JSON.stringify([{ name: visible }]), `<p>${span}</p>`],
        ["body", "題", null, `<p>${span}${visible}</p>`],
      ];
      const { executors } = makeCtx({
        fts: async () => rows.map(([id]) => ({ sourceType: "snippet", id })),
        answers: { snippets: rows },
      });
      const result = await executors.search_snippets({ query });
      expect(result.content).toMatchObject(
        matches ? [{ id: "title" }, { id: "tag" }, { id: "body" }] : [],
      );
    },
  );

  it("LIKE は言及だけに当たる50件を越えて見える行を順に返す", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE snippets (
        id TEXT PRIMARY KEY, project_id TEXT, title TEXT, tags_cache TEXT, content TEXT
      )`);
      const insert = sqlite.prepare(
        "INSERT INTO snippets VALUES (?, 'p1', '題', NULL, ?)",
      );
      for (const label of ["旧名札".repeat(10), "別"]) {
        sqlite.exec("DELETE FROM snippets");
        const span = `<span data-type="mention" data-id="h" data-label="${label}">@${label}</span>`;
        for (let i = 0; i < 55; i++) insert.run(`m${i}`, `<p>${span}</p>`);
        insert.run("first", `<p>旧${span}名</p>`);
        insert.run("second", "旧名");
        const { executors } = makeCtx({
          read: async (sql, params) => ({
            rows: sqlite
              .prepare(sql)
              .all(...(params as SQLInputValue[]))
              .map(Object.values),
          }),
        });
        const result = await executors.search_snippets({ query: "旧名" });
        expect(result.content).toMatchObject([
          { id: "first" },
          { id: "second" },
        ]);
        expect(result.summary).toBe("2 snippets found");
      }
    } finally {
      sqlite.close();
    }
  });

  it("言及を含む候補だけを見える文字で絞り、言及のない語幹一致は残す", async () => {
    const rows = [
      [
        "private",
        "題",
        null,
        '<p><span data-type="mention" data-id="h">needle-tail</span></p>',
      ],
      [
        "visible",
        "needless",
        null,
        '<p><span data-type="mention" data-id="h">needle-tail</span></p>',
      ],
      ["morphology", "題", null, "The runners were running."],
    ];
    const { executors } = makeCtx({
      fts: async () =>
        rows.map(([id]) => ({ sourceType: "snippet", id: String(id) })),
      answers: { snippets: rows },
    });
    const result = await executors.search_snippets({ query: "needless" });
    expect(
      (result.content as Array<{ id: string }>).map((item) => item.id),
    ).toEqual(["visible", "morphology"]);
    const short = makeCtx({
      answers: {
        snippets: [
          [
            "short",
            "題",
            null,
            '<p><span data-type="mention" data-id="h">abc</span></p>',
          ],
        ],
      },
    });
    expect(
      (await short.executors.search_snippets({ query: "ab" })).content,
    ).toEqual([]);
  });

  it("閉じていない言及だけに一致する候補は、走査を終えて落とす", async () => {
    const { executors } = makeCtx({
      fts: async () => [{ sourceType: "snippet", id: "cut" }],
      answers: {
        snippets: [
          ["cut", "題", null, '<p>KEY<span data-type = "mention" data-id="x_y'],
        ],
      },
    });
    expect((await executors.search_snippets({ query: "x_y" })).content).toEqual(
      [],
    );
    const visible = await executors.search_snippets({ query: "KEY" });
    expect(
      (visible.content as Array<{ id: string }>).map((item) => item.id),
    ).toEqual(["cut"]);
  });

  it("言及印のない候補は後段の部分一致で全文検索結果から落とさない", async () => {
    const { executors } = makeCtx({
      fts: async () => [{ sourceType: "snippet", id: "s1" }],
      answers: { snippets: [["s1", "題", null, "The runners were running."]] },
    });
    const result = await executors.search_snippets({ query: "runs" });
    expect(result.content).toMatchObject([{ id: "s1" }]);
    expect(result.summary).toBe("1 snippets found");
  });

  it("切れた言及の属性を除いた本文で FTS 候補にも _ を適用する", async () => {
    const { executors } = makeCtx({
      fts: async () => [{ sourceType: "snippet", id: "s1" }],
      answers: {
        snippets: [
          ["s1", "題", null, '<p>KEY<span data-type = "mention" data-id="k_y'],
        ],
      },
    });
    const result = await executors.search_snippets({ query: "k_y" });
    expect(result.content).toMatchObject([{ id: "s1", preview: "KEY" }]);
    expect(result.summary).toBe("1 snippets found");
  });

  it.each(["旧名札 key", "旧名 k_y"])(
    "判定に失敗しても本文全体に別の語が一致すれば残す: %s",
    async (query) => {
      const hidden = '<span data-type="mention" data-id="h">@旧名札</span>';
      const { executors } = makeCtx({
        visibleCodexNames: async () => {
          throw new Error("DB");
        },
        fts: async () =>
          ["s1", "s2"].map((id) => ({ sourceType: "snippet", id })),
        answers: {
          snippets: [
            ["s1", "題", null, `<p>${hidden}</p>`],
            ["s2", "題", null, `<p>${hidden}${"あ".repeat(300)}KEY</p>`],
          ],
        },
      });
      const result = await executors.search_snippets({ query });
      expect(result.content).toMatchObject([{ id: "s2" }]);
      expect(result.summary).toBe("1 snippets found");
    },
  );

  it.each(["visible", "absent", "reject"])(
    "HTML の言及は全行まとめて読む: %s",
    async (mode) => {
      const raw =
        "<p>@手書き" +
        ["v", "h", "missing"]
          .map(
            (id) =>
              `<span data-label="旧名" data-type="mention" data-id="${id}">@旧名</span>`,
          )
          .join("") +
        "</p>";
      const port = vi.fn(async () => {
        if (mode === "reject") throw new Error("DB");
        return new Map([
          ["v", "今の名"],
          ["special", 'A&<b>"'],
        ]);
      });
      const { executors } = makeCtx({
        visibleCodexNames: mode === "absent" ? undefined : port,
        answers: {
          snippets: [
            ["s1", "題", null, raw],
            ["s2", "題", null, raw.replace('"v"', '"special"')],
          ],
        },
      });
      const result = await executors.search_snippets({ query: "手" });
      expect(result.content).toEqual([
        expect.objectContaining({
          preview: mode === "visible" ? "@手書き@今の名" : "@手書き",
        }),
        expect.objectContaining({
          preview: mode === "visible" ? '@手書き@A&<b>"' : "@手書き",
        }),
      ]);
      if (mode !== "absent")
        expect(port).toHaveBeenCalledExactlyOnceWith("p1", [
          "v",
          "h",
          "missing",
          "special",
        ]);
    },
  );

  it.each(["snippets_ui", "all_ui"])(
    "ignores a caller-supplied %s scope",
    async (scope) => {
      const { executors, fts } = makeCtx();
      await executors.search_snippets({ query: "needle", scope });
      expect(fts).toHaveBeenCalledExactlyOnceWith({
        projectId: "p1",
        query: "needle",
        scope: "snippets",
        limit: 50,
      });
    },
  );

  it("asks fts for up to 50 snippet candidates and returns the rows in fts order", async () => {
    const { executors, fts, captured } = makeCtx({
      fts: async () => [
        { sourceType: "snippet", id: "s2" },
        { sourceType: "scene", id: "n1" },
        { sourceType: "snippet", id: "s1" },
      ],
      answers: {
        snippets: [
          [
            "s1",
            "One",
            JSON.stringify([{ name: "a", color: null }]),
            doc("老魔術師x"),
          ],
          ["s2", "Two", null, doc("老魔術師y")],
        ],
      },
    });
    const result = await executors.search_snippets({ query: "老魔術師" });
    expect(fts).toHaveBeenCalledWith({
      projectId: "p1",
      query: "老魔術師",
      scope: "snippets",
      limit: 50,
    });
    expect(captured[0]!.params).toEqual(["p1", "s2", "s1"]);
    expect(checkReadSql(captured[0]!.sql, MAIN_READ_TABLE_SET)).toMatchObject({
      ok: true,
    });
    expect(result.content).toEqual([
      { id: "s2", title: "Two", tags: [], preview: "老魔術師y" },
      { id: "s1", title: "One", tags: ["a"], preview: "老魔術師x" },
    ]);
    expect(result.summary).toBe("2 snippets found");
  });

  it("a short token goes to LIKE-OR over title, content and tags plus mention candidates (no early limit)", async () => {
    const { executors, fts, captured } = makeCtx();
    await executors.search_snippets({ query: "魔法 描写" });
    expect(fts).not.toHaveBeenCalled();
    expect(captured[0]!.params).toEqual([
      "p1",
      ...["魔法", "描写"].flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]),
      "%<span%mention%",
      "%<span%data-codex-entry-label%",
    ]);
  });

  it("fails closed on a malformed fts answer", async () => {
    for (const bad of [undefined, {}, [null], [{ sourceType: "snippet" }]]) {
      const { executors } = makeCtx({ fts: async () => bad });
      await expect(
        executors.search_snippets({ query: "老魔術師" }),
        JSON.stringify(bad),
      ).rejects.toThrow(/^fts_search: /u);
    }
  });
});

describe("search_snippets: the preview of each stored form of a body", () => {
  /** The preview of one snippet whose body is `content`. */
  async function previewOf(
    content: string,
    query = "老魔術師",
    title = query,
  ): Promise<string> {
    const { executors } = makeCtx({
      fts: async () => [{ sourceType: "snippet", id: "s1" }],
      answers: { snippets: [["s1", title, null, content]] },
    });
    const result = await executors.search_snippets({ query });
    return (result.content as Array<{ preview: string }>)[0]!.preview;
  }

  it.each(["HP<MAX", "A</B", "<3"])(
    "手書きの %s を本文で検索できる",
    async (query) => {
      for (const body of [query, `<p>${query}</p>`]) {
        expect(await previewOf(body, query, "題")).toBe(query);
      }
    },
  );

  it("a doc JSON: the text of its paragraphs, as before", async () => {
    expect(await previewOf(doc("老魔術師は言った。"))).toBe(
      "老魔術師は言った。",
    );
    const rich = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前" },
            { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
            { type: "text", text: "後" },
            { type: "hardBreak" },
            { type: "mention", attrs: { id: "e2", label: "人物" } },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "<b>x</b>" }] },
      ],
    });
    // Same as before: ruby, hardBreak and mention have no text in a doc JSON, and the text of a
    // doc is not read as HTML.
    expect(await previewOf(rich)).toBe("前後 <b>x</b>");
  });

  it("a plain text: its lines, folded into one line", async () => {
    expect(await previewOf("老魔術師は言った。\n\n「待て」\r\n終わり")).toBe(
      "老魔術師は言った。 「待て」 終わり",
    );
  });

  it("a<b>c の <b> は保存 HTML の場合だけタグとして読む", async () => {
    expect(await previewOf("a<b>c を記す")).toBe("a<b>c を記す");
    expect(await previewOf("<p>a<b>c を記す</p>")).toBe("ac を記す");
  });

  it("a stored HTML: its text, with no tag and no character reference", async () => {
    const html =
      `<h2>老魔術師</h2><p>前<ruby data-base="漢字" data-annotation="かんじ">漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>後<br>` +
      `<span class="mention" data-entry-id="e2" data-role="mentioned">@人物</span></p>` +
      `<p>&lt;言った&gt; &amp; 去った &quot;&#39;</p>`;
    expect(await previewOf(html)).toBe(
      `老魔術師 前漢字後 @人物 <言った> & 去った "'`,
    );
  });

  it("a stored HTML is cut on its text, never in the middle of a tag", async () => {
    const long = `<p class="x">${"あ".repeat(300)}老魔術師${"い".repeat(300)}</p>`;
    const preview = await previewOf(long);
    expect(preview.startsWith("...")).toBe(true);
    expect(preview.endsWith("...")).toBe(true);
    expect(preview).toContain("老魔術師");
    expect(preview.length).toBe(EXCERPT_MAX_CHARS + 6);
    expect(preview).not.toMatch(/[<>]/u);

    const tagged = await previewOf(`<p><b>x</b></p>`.repeat(150), "ない語");
    // 200 characters of "x x x ...", cut after a space.
    expect(tagged).toBe(`${"x ".repeat(100)}...`);
  });

  it("a body that only looks like JSON is given as it is, not as an empty preview", async () => {
    for (const raw of ["2024", "true", "null", `{"a":1}`, "[1]", `"text"`]) {
      expect(await previewOf(raw), raw).toBe(raw);
    }
    // {} is an empty body, as it always was.
    expect(await previewOf("{}")).toBe("");
  });

  it("an empty body gives an empty preview", async () => {
    expect(await previewOf("")).toBe("");
  });

  it("search_scenes does not read a body this way: its excerpt is what it was", async () => {
    const scenes = async (content: string): Promise<string> => {
      const { executors } = makeCtx({
        fts: async () => [{ sourceType: "scene", id: "n1" }],
        answers: { tree_nodes: [["n1", "場面", content]] },
      });
      const result = await executors.search_scenes({ query: "アリア" });
      return (result.content as Array<{ excerpt: string }>)[0]!.excerpt;
    };
    // The same bodies as above, in the scene's reading (prosemirrorToText): a body that is not a
    // doc JSON is passed as it is, tags included, and a JSON that is not a doc gives nothing.
    expect(await scenes("<p>前<br>後</p>")).toBe("<p>前<br>後</p>");
    expect(await scenes("2024")).toBe("");
    expect(await scenes("true")).toBe("");
    expect(await scenes(`{"a":1}`)).toBe("");
    expect(await scenes(doc("本文"))).toBe("本文");
  });
});

describe("the project of a search is taken once, before fts is asked", () => {
  it.each([
    ["search_scenes", "アリア", "scene"],
    ["search_snippets", "老魔術師", "snippet"],
  ] as const)(
    "%s: the fts request and the statement that follows it use the same project",
    async (tool, query, sourceType) => {
      let calls = 0;
      const { executors, captured, fts, getTreeState } = makeCtx({
        projectId: () => `p-${++calls}`,
        fts: async () => [{ sourceType, id: "x1" }],
      });
      await executors[tool]({ query });
      expect(getTreeState).toHaveBeenCalledTimes(1);
      expect(fts.mock.calls[0]![0].projectId).toBe("p-1");
      expect(captured[0]!.params[0]).toBe("p-1");
    },
  );
});

describe("the search helpers", () => {
  it("ftsHitIds keeps the ids of one source type in order", () => {
    expect(
      ftsHitIds(
        [
          { sourceType: "scene", id: "b" },
          { sourceType: "snippet", id: "x" },
          { sourceType: "scene", id: "a" },
        ],
        "scene",
      ),
    ).toEqual(["b", "a"]);
    expect(ftsHitIds([], "snippet")).toEqual([]);
  });

  it("orderByIds follows the ids and leaves out a missing row", () => {
    expect(
      orderByIds([{ id: "a" }, { id: "b" }, { id: "c" }], ["c", "z", "a"]),
    ).toEqual([{ id: "c" }, { id: "a" }]);
  });

  it("parseTagsCacheNames reads both stored forms and gives none for a bad value", () => {
    expect(
      parseTagsCacheNames(
        JSON.stringify([{ name: "a", color: "#fff" }, "b", { name: 1 }, ""]),
      ),
    ).toEqual(["a", "b"]);
    for (const v of [null, undefined, "", "not json", "{}", "1"]) {
      expect(parseTagsCacheNames(v as string | null | undefined)).toEqual([]);
    }
  });

  it("plainTextExcerpt centres the cut on the first token and marks the cut sides", () => {
    expect(plainTextExcerpt(null, ["x"])).toBe("");
    expect(plainTextExcerpt(doc("短い本文"), ["本文"])).toBe("短い本文");
    const long = "あ".repeat(300) + "ドラゴン" + "い".repeat(300);
    const excerpt = plainTextExcerpt(doc(long), ["ドラゴン"]);
    expect(excerpt.startsWith("...")).toBe(true);
    expect(excerpt.endsWith("...")).toBe(true);
    expect(excerpt).toContain("ドラゴン");
    expect(excerpt.length).toBe(EXCERPT_MAX_CHARS + 6);
    // No token found: the head, with a mark on the cut side only.
    const head = plainTextExcerpt(doc(long), ["ない語"]);
    expect(head.startsWith("...")).toBe(false);
    expect(head.endsWith("...")).toBe(true);
  });

  it("buildLikeOrCondition needs a token and a column", () => {
    expect(() => buildLikeOrCondition([], [treeNodes.title])).toThrow(
      "search requires at least one token and column",
    );
  });
});
