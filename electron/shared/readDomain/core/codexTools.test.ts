// MP-4b PR-8b: the four Codex read tools of the shared core (`search_codex`, `list_codex_by_type`,
// `search_codex_by_tags`, `find_related_entries`), run on a real SQLite (node:sqlite) through Main's
// checked path (every statement passes `checkReadSql` first). The golden of the four tools over the
// renderer's seed is `src/features/chat/agent/readCore.mainAdapter.test.ts`; this file fixes what the core
// itself promises: the order of the checks and reads, the statements, the hidden decision's place, the
// fail-closed narrowing of the two Native wires, and that a failure of a port is not caught. Relative
// imports only (the electron vitest config has no `@` alias).
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  CoreProjectRequiredError,
  type CoreCodexReadContext,
  type CoreReadDbClient,
} from "../../mastraRead/ports.js";
import { checkReadSql } from "../../mastraRead/sql.js";
import { MAIN_READ_TABLE_SET } from "../../mastraRead/tables.js";
import {
  readableSummaries,
  unreadableSummary,
} from "../../summaryTestCases.js";
import { summaryDocFromPlain } from "../../summaryDocument.js";
import { fuseCodexHybrid } from "../features/chat/agent/codexHybridSearch.js";
import { CHRONICLE_READ_TOOL_NAMES } from "./chronicleReadExecutors.js";
import {
  CODEX_READ_TOOL_NAMES,
  createCodexReadExecutors,
} from "./codexReadExecutors.js";
import {
  findRelatedEntries,
  listCodexByType,
  narrowCodexDenseHits,
  searchCodex,
  searchCodexByTags,
} from "./codexTools.js";
import { createMainCodexVisibilityPorts } from "./codexMainContext.js";
import { listCodexTags } from "./codexTagTools.js";
import { createCoreReadDb } from "./readDb.js";
import { buildReadInputs } from "./readInputs.js";
import { CORE_READ_TOOL_NAMES } from "./readExecutors.js";
import { ftsHitIds } from "./searchHelpers.js";

const T = "2026-01-01T00:00:00.000Z";

const COLUMNS =
  "id, project_id, parent_id, type, name, aliases, excluded_aliases, readings, summary, content, icon, tags_cache, context_mode, children_budget, source_chat_message_id, notes, created_at, updated_at, version";

interface Entry {
  readonly id: string;
  readonly project?: string;
  readonly type?: string;
  readonly name: string;
  readonly aliases?: string | null;
  readonly summary?: string | null;
  readonly tags?: string | null;
  readonly mode?: string;
}

function makeSqlite(entries: readonly Entry[]): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    create table codex_entries (
      id text primary key, project_id text not null, parent_id text,
      type text not null default 'character', name text not null,
      aliases text, excluded_aliases text, readings text, summary text,
      content text not null default '{}', icon text, tags_cache text,
      context_mode text not null default 'mentioned',
      children_budget text not null default 'compact',
      source_chat_message_id text, notes text,
      created_at text not null, updated_at text not null,
      version integer not null default 0
    );
    create table codex_tags (
      id text primary key, project_id text not null, name text not null,
      color text, type_filter text, created_at text not null
    );
    create table codex_entry_tags (entry_id text not null, tag_id text not null);
    create table codex_entry_phases (
      id text primary key, entry_id text not null, anchor_node_id text,
      label text not null default '', summary_override text,
      content_override text, context_mode_override text,
      created_at text not null, updated_at text not null,
      version integer not null default 0
    );
  `);
  const insert = sqlite.prepare(
    `insert into codex_entries (${COLUMNS}) values (?, ?, null, ?, ?, ?, null, null, ?, '{}', null, ?, ?, 'compact', null, null, ?, ?, 0)`,
  );
  for (const e of entries) {
    insert.run(
      e.id,
      e.project ?? "p-a",
      e.type ?? "character",
      e.name,
      e.aliases ?? null,
      e.summary ?? null,
      e.tags ?? null,
      e.mode ?? "mentioned",
      T,
      T,
    );
  }
  return sqlite;
}

const ENTRIES: readonly Entry[] = [
  { id: "pub", name: "Pub", summary: "pub about the dragon" },
  { id: "dragon", name: "Dragon", summary: "dragon", type: "creature" },
  { id: "hid", name: "Hidden dragon", summary: "secret", mode: "hidden" },
  {
    id: "rel",
    name: "Released",
    summary: "base summary",
    mode: "hidden",
  },
  { id: "hide-later", name: "Late", summary: "late dragon" },
  { id: "b-pub", project: "p-b", name: "Other dragon", summary: "other" },
];

function seedPhases(sqlite: DatabaseSync): void {
  const insert = sqlite.prepare(
    "insert into codex_entry_phases (id, entry_id, anchor_node_id, label, summary_override, content_override, context_mode_override, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // `rel` is hidden at base and released at s3; `hide-later` has a hidden Phase at s2.
  insert.run(
    "ph-rel",
    "rel",
    "s3",
    "r",
    "phase summary",
    null,
    "mentioned",
    T,
    T,
  );
  insert.run("ph-hide", "hide-later", "s2", "h", null, null, "hidden", T, T);
}

function seedTags(sqlite: DatabaseSync): void {
  sqlite.exec(`
    insert into codex_tags values
      ('t-magic', 'p-a', 'magic', null, null, '${T}'),
      ('t-other', 'p-b', 'magic', null, null, '${T}');
    insert into codex_entry_tags values
      ('pub', 't-magic'), ('hid', 't-magic'), ('hide-later', 't-magic'), ('b-pub', 't-other');
  `);
}

const treeRows = ["s1", "s2", "s3"].map((id, i) => ({
  id,
  parentId: null,
  nodeType: "scene",
  sortOrder: `a${i}`,
  storyTimeOrder: null,
  archivedAt: null,
}));

interface Harness {
  readonly ctx: CoreCodexReadContext;
  readonly sqlite: DatabaseSync;
  /** Every statement sent, in order. */
  readonly sent: Array<{ sql: string; params: unknown[] }>;
  /** The order of everything the tools touch. */
  readonly log: string[];
  readonly state: { scene: string | null; projectId: string };
  readonly fts: ReturnType<typeof vi.fn>;
  readonly dense: ReturnType<typeof vi.fn>;
  readonly onSql: { current: ((sql: string) => void) | null };
}

function harness(
  options: {
    entries?: readonly Entry[];
    projectId?: string;
    scene?: string | null;
    fts?: (args: unknown) => unknown;
    dense?: (args: unknown) => unknown;
    tags?: boolean;
  } = {},
): Harness {
  const sqlite = makeSqlite(options.entries ?? ENTRIES);
  seedPhases(sqlite);
  if (options.tags !== false) seedTags(sqlite);
  const sent: Harness["sent"] = [];
  const log: string[] = [];
  const onSql: Harness["onSql"] = { current: null };
  const state = {
    scene: "scene" in options ? (options.scene ?? null) : "s1",
    projectId: options.projectId ?? "p-a",
  };
  const client: CoreReadDbClient = async (sql, params, method) => {
    const checked = checkReadSql(sql, MAIN_READ_TABLE_SET);
    if (!checked.ok) throw new Error(`refused: ${checked.code}`);
    if (method !== "all" && method !== "values") {
      throw new Error(`method ${method}`);
    }
    sent.push({ sql, params });
    log.push(`sql:${checked.tables.join(",")}`);
    onSql.current?.(sql);
    const rows = sqlite.prepare(sql).all(...(params as never[]));
    return { rows: rows.map((r) => Object.values(r as object)) };
  };
  const db = createCoreReadDb(client);
  const ports = createMainCodexVisibilityPorts({
    db,
    inputs: buildReadInputs({
      projectId: "p-a",
      treeRows,
      project: { phaseResolutionMode: "reading" },
      currentSceneId: "s1",
    }),
  });
  const fts = vi.fn(async (args: unknown) => {
    log.push("fts");
    return options.fts ? options.fts(args) : [];
  });
  const dense = vi.fn(async (args: unknown) => {
    log.push("dense");
    return options.dense ? options.dense(args) : [];
  });
  const ctx: CoreCodexReadContext = {
    ...ports,
    getTreeState: () => {
      log.push("tree");
      return {
        projectId: state.projectId,
        nodes: [],
        activeSceneId: state.scene,
      };
    },
    countTokens: (text) => text.length,
    native: {
      fts: fts as never,
      codexSemantic: dense as never,
    },
  };
  return { ctx, sqlite, sent, log, state, fts, dense, onSql };
}

const ids = (result: { content: unknown }): string[] =>
  (result.content as Array<{ id: string }>).map((r) => r.id);

const isVersionSelect = ({ sql }: Harness["sent"][number]) =>
  sql.includes('"version"') && sql.includes('"name"');

describe("list_codex_tags", () => {
  it.each([undefined, "char"])(
    "counts only visible project entries, keeps unused tags and drops tags used only by hidden entries (type=%s)",
    async (type) => {
      const h = harness({ scene: "s2" });
      h.sqlite.exec(`
      insert into codex_tags values
        ('t-unused', 'p-a', 'unused', null, null, '${T}'),
        ('t-location', 'p-a', 'location', null, '["location"]', '${T}'),
        ('t-hidden', 'p-a', 'hidden-only', null, '["character"]', '${T}'),
        ('t-hid-only', 'p-a', 'hid-only', null, null, '${T}');
      insert into codex_entry_tags values
        ('hid', 't-hidden'), ('hide-later', 't-hidden'), ('hid', 't-hid-only'),
        ('b-pub', 't-hidden'), ('b-pub', 't-magic'), ('pub', 't-location');
    `);
      const result = await listCodexTags(h.ctx, { type });
      // hide-later has a hidden Phase at s2: only that Phase's content is skipped (N1), so the entry is visible and counts.
      // hid is hidden at base and b-pub is another project's: neither counts, and a tag used only by hid is not listed.
      expect(result.content).toEqual([
        { id: "t-magic", name: "magic", usageCount: 2 },
        ...(type
          ? []
          : [{ id: "t-location", name: "location", usageCount: 1 }]),
        { id: "t-hidden", name: "hidden-only", usageCount: 1 },
        { id: "t-unused", name: "unused", usageCount: 0 },
      ]);
      expect(result.summary).toBe(`${type ? 3 : 4} tags`);
      expect(
        h.sent.filter(({ sql }) => sql.includes('from "codex_entries"')),
      ).toHaveLength(1);
      expect(
        h.sent.filter(({ sql }) => sql.includes('from "codex_entry_phases"')),
      ).toHaveLength(1);

      const search = await searchCodexByTags(h.ctx, { tags: ["hid-only"] });
      expect(search.content).toEqual([]);
      expect(JSON.stringify(search)).not.toContain("hid-only");
    },
  );

  it.each([
    ["s1", []],
    ["s3", [{ id: "t-released", name: "released", usageCount: 1 }]],
  ])(
    "lists a tag used only by an entry a Phase releases from that scene on (scene=%s)",
    async (scene, expected) => {
      const h = harness({ scene, tags: false });
      h.sqlite.exec(`
      insert into codex_tags values
        ('t-released', 'p-a', 'released', null, null, '${T}');
      insert into codex_entry_tags values ('rel', 't-released');
    `);
      const result = await listCodexTags(h.ctx, {});
      expect(result.content).toEqual(expected);
    },
  );
});

describe("the order of the checks: arguments, then the project, then the reads", () => {
  it("an empty query, tag list or id is answered before the project is looked at (no tree read, nothing sent)", async () => {
    const h = harness({ projectId: "" });
    for (const [run, params, summary] of [
      [searchCodex, { query: "  " }, "0 entries found"],
      [searchCodex, {}, "0 entries found"],
      [searchCodexByTags, { tags: [] }, "No tags provided"],
      [searchCodexByTags, { tags: "magic" }, "No tags provided"],
      [findRelatedEntries, { id: " " }, "No id provided"],
    ] as const) {
      const result = await run(h.ctx, params);
      expect(result.summary).toBe(summary);
      expect(result.content).toEqual([]);
      expect(result.tokensUsed).toBe(0);
    }
    expect(h.log).toEqual([]);
  });

  it("with the arguments valid and no project, every tool throws CoreProjectRequiredError before it reads anything (list_codex_by_type checks no argument)", async () => {
    for (const run of [
      (c: CoreCodexReadContext) => searchCodex(c, { query: "dragon" }),
      (c: CoreCodexReadContext) => listCodexByType(c, { type: "character" }),
      (c: CoreCodexReadContext) => listCodexByType(c, {}),
      (c: CoreCodexReadContext) => searchCodexByTags(c, { tags: ["magic"] }),
      (c: CoreCodexReadContext) => findRelatedEntries(c, { id: "pub" }),
    ]) {
      const h = harness({ projectId: "" });
      await expect(run(h.ctx)).rejects.toBeInstanceOf(CoreProjectRequiredError);
      expect(h.sent).toEqual([]);
      expect(h.fts).not.toHaveBeenCalled();
      expect(h.dense).not.toHaveBeenCalled();
    }
  });

  it("the project is read once, before the first await (a switch during the reads does not change it)", async () => {
    const h = harness({ scene: "s1" });
    h.onSql.current = () => {
      h.state.projectId = "p-b";
    };
    const result = await listCodexByType(h.ctx, { type: "character" });
    // The statements were for p-a (the project read at the start); the scene is read again afterwards, the
    // project is not.
    expect(h.sent[0]!.params[0]).toBe("p-a");
    expect(ids(result)).toContain("pub");
    expect(h.log.filter((entry) => entry === "tree")).toHaveLength(2);
  });
});

async function summaryRows(summary: string | null) {
  const { ctx } = harness({
    entries: [
      { id: "pub", name: "Pub", summary },
      { id: "src", name: "Pu", type: "place" },
    ],
  });
  return (
    await Promise.all([
      searchCodex(ctx, { query: "ub" }),
      listCodexByType(ctx, { type: "character" }),
      searchCodexByTags(ctx, { tags: ["magic"] }),
      findRelatedEntries(ctx, { id: "src" }),
    ])
  ).map((r) => JSON.stringify(r.content));
}

function expectedRows(fields: { summary: string; summary_unreadable?: true }) {
  const row = { id: "pub", name: "Pub", type: "character", ...fields };
  return [row, { id: "pub", name: "Pub", ...fields, tags: [] }, row, row].map(
    (r) => JSON.stringify([r]),
  );
}

it("検索・一覧・タグ・関連の読めない概要は空欄と印にする", async () => {
  expect(await summaryRows(unreadableSummary)).toEqual(
    expectedRows({ summary: "", summary_unreadable: true }),
  );
});

it.each(readableSummaries)(
  "検索・一覧・タグ・関連の概要の出力: $name",
  async ({ stored, plain }) => {
    expect(await summaryRows(stored)).toEqual(
      expectedRows({ summary: plain ?? "" }),
    );
  },
);

describe("result strings and shape", () => {
  it("search_codex: key order name, type, summary after the ids; tokensUsed counts the JSON", async () => {
    const h = harness({
      fts: () => [{ sourceType: "codex", id: "pub", title: "", excerpt: "" }],
    });
    const result = await searchCodex(h.ctx, { query: "  Pub dragon " });
    expect(result.name).toBe("search_codex");
    expect(result.summary).toBe("1 entries found");
    expect(result.content).toEqual([
      {
        id: "pub",
        name: "Pub",
        type: "character",
        summary: "pub about the dragon",
      },
    ]);
    expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
    expect(Object.keys((result.content as object[])[0]!)).toEqual([
      "id",
      "name",
      "type",
      "summary",
    ]);
  });

  it("list_codex_by_type: id, name, summary, tags; the summary is the empty string when null; type is trimmed and a missing one is ''", async () => {
    const h = harness({
      entries: [
        { id: "x", name: "X", tags: '[{"name":"a","color":null},"b"]' },
        { id: "y", name: "Y", type: "" },
      ],
    });
    const result = await listCodexByType(h.ctx, { type: " character " });
    expect(result.summary).toBe("1 entries of type 'character'");
    expect(result.content).toEqual([
      { id: "x", name: "X", summary: "", tags: ["a", "b"] },
    ]);
    const missing = await listCodexByType(h.ctx, {});
    expect(missing.summary).toBe("1 entries of type ''");
    expect(ids(missing)).toEqual(["y"]);
  });

  it("search_codex_by_tags: elements are String()'d and neither trimmed nor deduplicated; one row per entry (DISTINCT)", async () => {
    const h = harness();
    const result = await searchCodexByTags(h.ctx, { tags: ["magic", "magic"] });
    // hid is hidden at base; hide-later is public at s1. b-pub is another project's.
    expect(ids(result).sort()).toEqual(["hide-later", "pub"]);
    expect(ids(await searchCodexByTags(h.ctx, { tags: [" magic"] }))).toEqual(
      [],
    );
    expect(h.sent.some((s) => /select distinct/iu.test(s.sql))).toBe(true);
    expect(h.sent[0]!.params).toEqual(["p-a", "magic", "magic"]);
  });
});

// `ab` と `c` は装飾境界をまたぐ。Rust と同様に content が type より先。
const splitSummary = JSON.stringify({
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "ab", marks: [{ type: "bold" }] },
        { type: "text", text: "c" },
      ],
    },
  ],
  type: "doc",
});

describe("search_codex", () => {
  it("only matches document text, across marks and regardless of key order", async () => {
    const h = harness({
      entries: [
        { id: "split", name: "One", summary: splitSummary },
        { id: "doc", name: "Two", summary: summaryDocFromPlain("ABC") },
        { id: "null", name: "Three", summary: null },
        { id: "foreign", name: "Four", summary: splitSummary, project: "p-b" },
      ],
    });
    for (const key of ["paragraph", "type", "content"]) {
      expect(ids(await searchCodex(h.ctx, { query: `${key} 甲` }))).toEqual([]);
    }
    expect(ids(await searchCodex(h.ctx, { query: "a_c 甲" }))).toEqual([
      "split",
      "doc",
    ]);
    expect(h.fts).not.toHaveBeenCalled();
  });

  it("still compares a brace-leading malformed summary as literal text", async () => {
    const h = harness({
      entries: [
        { id: "doc", name: "One", summary: splitSummary },
        { id: "broken", name: "Two", summary: '{"type":"doc"' },
        { id: "null", name: "Three", summary: null },
      ],
    });
    expect(ids(await searchCodex(h.ctx, { query: "type 甲" }))).toEqual([
      "broken",
    ]);
  });

  it("drops a hidden summary-only hit after applying the combined limit", async () => {
    const h = harness({
      entries: [
        { id: "hidden", name: "One", summary: splitSummary, mode: "hidden" },
        ...Array.from({ length: 20 }, (_, i) => ({
          id: `visible-${i}`,
          name: "Two",
          summary: splitSummary,
        })),
      ],
    });
    expect(ids(await searchCodex(h.ctx, { query: "abc 甲" }))).toEqual(
      Array.from({ length: 19 }, (_, i) => `visible-${i}`),
    );
  });
  it.each(["検", "テスト"])(
    "returns plain sparse and dense summaries for %s",
    async (query) => {
      const sparse = "<甲>\n\n乙";
      const dense = '{"type":"doc"}';
      const h = harness({
        entries: [
          { id: "sparse", name: "検索", summary: summaryDocFromPlain(sparse) },
          { id: "dense", name: "別項目", summary: summaryDocFromPlain(dense) },
        ],
        fts: () => [
          { sourceType: "codex", id: "sparse", title: "", excerpt: "" },
        ],
        dense: () => [
          {
            entryId: "dense",
            entryName: "別項目",
            entryType: "character",
            summary: dense,
            score: 1,
          },
        ],
        tags: false,
      });
      const result = await searchCodex(h.ctx, { query });
      expect(result.content).toEqual(
        expect.arrayContaining([
          { id: "sparse", name: "検索", type: "character", summary: sparse },
          { id: "dense", name: "別項目", type: "character", summary: dense },
        ]),
      );
      const json = JSON.stringify(result.content);
      expect(json).not.toContain('\\"content\\":');
      expect(result.tokensUsed).toBe(json.length);
    },
  );

  it("asks fts for scope codex with limit 20 and the trimmed query, then the dense read with limit 30 and the same project, in that order; fts hits of other source types are dropped and the rows follow the hit order", async () => {
    const h = harness({
      fts: () => [
        { sourceType: "scene", id: "s1", title: "", excerpt: "" },
        { sourceType: "codex", id: "dragon", title: "", excerpt: "" },
        { sourceType: "codex", id: "pub", title: "", excerpt: "" },
      ],
    });
    const result = await searchCodex(h.ctx, { query: "  dragon  " });
    expect(h.fts).toHaveBeenCalledWith({
      projectId: "p-a",
      query: "dragon",
      scope: "codex",
      limit: 20,
    });
    expect(h.dense).toHaveBeenCalledWith({
      projectId: "p-a",
      query: "dragon",
      limit: 30,
    });
    expect(ids(result)).toEqual(["dragon", "pub"]);
    // project, fts, the rows, dense, the scene, then the decision's statements.
    expect(h.log.slice(0, 5)).toEqual([
      "tree",
      "fts",
      "sql:codex_entries",
      "dense",
      "tree",
    ]);
  });

  it("a query with one short token never calls fts: it goes to the LIKE-OR over name, summary, tags_cache, aliases and content with limit 20", async () => {
    const h = harness();
    const result = await searchCodex(h.ctx, { query: "dragon ab" });
    expect(h.fts).not.toHaveBeenCalled();
    expect(h.sent[0]!.sql).toMatch(/like/iu);
    expect(h.sent[0]!.sql).toMatch(/limit \?$/iu);
    expect(h.sent[0]!.params).toEqual([
      "p-a",
      ...["dragon", "ab"].flatMap((t) =>
        Array.from({ length: 4 }, () => `%${t}%`),
      ),
      "{%",
      "%dragon%",
      "%ab%",
      20,
    ]);
    expect(h.sent[1]!.params).toEqual(["p-a", "{%"]);
    expect(h.sent[1]!.sql).not.toMatch(/limit/iu);
    expect(ids(result)).toContain("pub");
  });

  it("with no fts hit, entries are not read and no decision statement is sent, and the dense read is still called once", async () => {
    const h = harness();
    const result = await searchCodex(h.ctx, { query: "dragon" });
    expect(result.content).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.dense).toHaveBeenCalledTimes(1);
  });

  it("the scene for the decision is read after the dense read (a switch during it is seen); the cut comes before the drop, so hidden entries leave fewer than 20", async () => {
    const h = harness({
      scene: "s1",
      fts: () =>
        ["hid", "rel", "hide-later", "pub"].map((id) => ({
          sourceType: "codex",
          id,
          title: "",
          excerpt: "",
        })),
      dense: () => {
        h.state.scene = "s3";
        return [];
      },
    });
    const result = await searchCodex(h.ctx, { query: "dragon" });
    // At s3 rel releases, hide-later skips its hidden Phase (N1), and hid stays closed.
    expect(ids(result)).toEqual(["rel", "hide-later", "pub"]);
    expect(result.summary).toBe("3 entries found");
  });

  it("hidden entries take their places in the fusion and the cut, and are dropped after: 20 fts hits (3 hidden) and 5 dense hits give 17 rows, not 20 (dropping first would let more through)", async () => {
    const hiddenIds = ["h1", "h2", "h3"];
    const visibleIds = Array.from(
      { length: 17 },
      (_, i) => `v${String(i + 1).padStart(2, "0")}`,
    );
    const denseIds = ["d1", "d2", "d3", "d4", "d5"];
    const h = harness({
      entries: [
        ...hiddenIds.map((id) => ({ id, name: id, mode: "hidden" })),
        ...visibleIds.map((id) => ({ id, name: id })),
        ...denseIds.map((id) => ({ id, name: id })),
      ],
      fts: () =>
        [...hiddenIds, ...visibleIds].map((id) => ({
          sourceType: "codex",
          id,
          title: "",
          excerpt: "",
        })),
      dense: () =>
        denseIds.map((id, i) => ({
          entryId: id,
          entryName: id,
          entryType: "character",
          summary: "",
          score: 0.9 - i / 100,
        })),
    });
    const result = await searchCodex(h.ctx, { query: "dragon" });
    // The union is 25; the cut keeps the 20 best by rank (the 5 dense hits, the 3 hidden, and the first
    // 12 visible sparse rows), then the 3 hidden are dropped.
    expect(ids(result)).toHaveLength(17);
    expect(ids(result)).toEqual(expect.arrayContaining(denseIds));
    expect(ids(result)).not.toContain("v17");
    expect(ids(result)).not.toContain("h1");

    h.sent.length = 0;
    const recorded = await createCodexReadExecutors(h.ctx).search_codex(
      { query: "dragon" },
      true,
      true,
    );
    expect(recorded.exposure).toHaveLength(17);
    const checks = h.sent.filter(isVersionSelect);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.params).toHaveLength(21); // project ID + 20 final candidates
    expect(checks[0]!.params).not.toContain("v17");
  });

  it("dense は DB にあれば保存値の概要を返し、公開された項目では段階の概要を返す", async () => {
    const h = harness({
      scene: "s3",
      fts: () => [{ sourceType: "codex", id: "pub", title: "", excerpt: "" }],
      dense: () => [
        {
          entryId: "ghost",
          entryName: "Ghost",
          entryType: "character",
          summary: "g",
          score: 0.9,
        },
        {
          entryId: "dragon",
          entryName: "Dragon",
          entryType: "creature",
          summary: "dense summary",
          score: 0.8,
        },
        {
          entryId: "rel",
          entryName: "Released",
          entryType: "character",
          summary: "base summary",
          score: 0.7,
        },
      ],
    });
    const result = await searchCodex(h.ctx, { query: "dragon" });
    const rows = result.content as Array<{ id: string; summary: string }>;
    expect(rows.map((r) => r.id).sort()).toEqual(["dragon", "pub", "rel"]);
    expect(rows.find((r) => r.id === "dragon")!.summary).toBe("dragon");
    expect(rows.find((r) => r.id === "rel")!.summary).toBe("phase summary");
  });

  it("the dense wire is narrowed fail closed: not an array, a row that is not an object, no string entryId, a score that is neither a number nor null all throw; null is read as 0 and gives the same ranking as 0", async () => {
    for (const bad of [
      "x",
      null,
      { entryId: "a" },
      [1],
      [null],
      [{ entryName: "n" }],
      [{ entryId: 1, score: 1 }],
      [{ entryId: "a", score: "0.5" }],
      [{ entryId: "a" }],
    ]) {
      expect(() => narrowCodexDenseHits(bad), JSON.stringify(bad)).toThrow();
      const h = harness({ fts: () => [], dense: () => bad });
      await expect(searchCodex(h.ctx, { query: "dragon" })).rejects.toThrow(
        /codex_semantic_search/u,
      );
    }
    const wire = [
      {
        entryId: "a",
        entryName: "A",
        entryType: "t",
        summary: "s",
        score: null,
      },
      {
        entryId: "b",
        entryName: "B",
        entryType: "t",
        summary: "s",
        score: 0.4,
      },
      {
        entryId: "c",
        entryName: "C",
        entryType: "t",
        summary: "s",
        score: null,
      },
    ];
    expect(narrowCodexDenseHits(wire).map((hit) => hit.score)).toEqual([
      0, 0.4, 0,
    ]);
    const zeros = wire.map((hit) => ({ ...hit, score: hit.score ?? 0 }));
    expect(fuseCodexHybrid(narrowCodexDenseHits(wire), [], 10)).toEqual(
      fuseCodexHybrid(zeros, [], 10),
    );
  });

  it("the fts wire is narrowed fail closed (a malformed row throws and is not 0 found), and a failure of either Native read is not caught", async () => {
    for (const bad of [
      {},
      [null],
      [{ id: "pub" }],
      [{ sourceType: "codex" }],
    ]) {
      const h = harness({ fts: () => bad });
      await expect(searchCodex(h.ctx, { query: "dragon" })).rejects.toThrow(
        /fts_search/u,
      );
      expect(h.dense).not.toHaveBeenCalled();
    }
    expect(() =>
      ftsHitIds(
        [
          { sourceType: "codex", id: "a" },
          { sourceType: "scene", id: "b" },
        ],
        "codex",
      ),
    ).not.toThrow();
    const failing = harness({
      fts: () => [],
      dense: () => {
        throw new Error("dense down");
      },
    });
    await expect(searchCodex(failing.ctx, { query: "dragon" })).rejects.toThrow(
      "dense down",
    );
    const ftsDown = harness({
      fts: () => {
        throw new Error("fts down");
      },
    });
    await expect(searchCodex(ftsDown.ctx, { query: "dragon" })).rejects.toThrow(
      "fts down",
    );
  });

  it("a hit of another project's entry is not an entry of this project (the project condition is in the statement): it is hidden", async () => {
    const h = harness({
      fts: () => [{ sourceType: "codex", id: "b-pub", title: "", excerpt: "" }],
    });
    const result = await searchCodex(h.ctx, { query: "dragon" });
    expect(result.content).toEqual([]);
    expect(h.sent[0]!.params).toEqual(["p-a", "b-pub"]);
  });
});

describe("the hidden decision in list_codex_by_type, search_codex_by_tags and find_related_entries", () => {
  it("list_codex_by_type reads the scene after the database read and skips hidden Phases (N1)", async () => {
    const h = harness({ scene: "s1" });
    h.onSql.current = (sql) => {
      if (/"codex_entries"\."type" = \?/u.test(sql)) h.state.scene = "s3";
    };
    const result = await listCodexByType(h.ctx, { type: "character" });
    // s3: rel is released, hide-later stays visible, and hid stays closed.
    expect(ids(result).sort()).toEqual(["hide-later", "pub", "rel"]);
    expect(
      (result.content as Array<{ id: string; summary: string }>).find(
        (r) => r.id === "rel",
      )!.summary,
    ).toBe("phase summary");
  });

  it("no scene or a missing scene keeps the public base of a hidden Phase (N4)", async () => {
    for (const scene of [null, "", "s-missing"]) {
      const h = harness({ scene });
      expect(
        ids(await listCodexByType(h.ctx, { type: "character" })).sort(),
        String(scene),
      ).toEqual(["hide-later", "pub"]);
    }
  });

  it("search_codex_by_tags drops the hidden base and keeps the public base with a hidden Phase (N1)", async () => {
    const h = harness({ scene: "s2" });
    expect(
      ids(await searchCodexByTags(h.ctx, { tags: ["magic"] })).sort(),
    ).toEqual(["hide-later", "pub"]);
  });

  it("nothing is cached: a second call reads the entries and the phases again", async () => {
    const h = harness();
    await listCodexByType(h.ctx, { type: "character" });
    const first = h.sent.length;
    await listCodexByType(h.ctx, { type: "character" });
    expect(h.sent.length).toBe(first * 2);
  });

  it("an empty result reads no decision statement (nothing to judge)", async () => {
    const h = harness();
    await listCodexByType(h.ctx, { type: "none" });
    expect(h.sent).toHaveLength(1);
  });
});

describe("Codex LIKE merge", () => {
  it.each([2, 21])(
    "keeps Q1 in order before deduplicated Q2 and cuts at 20 (%s Q1 hits)",
    async (count) => {
      const plain = Array.from({ length: count - 1 }, (_, i) => ({
        id: `plain-${i}`,
        name: "Entry",
        summary: "test abc",
      }));
      const docs = [
        { id: "only-q2", name: "One", summary: summaryDocFromPlain("abc") },
        { id: "both", name: "abc", summary: splitSummary },
      ];
      const expected = ["both", ...plain.map(({ id }) => id), "only-q2"].slice(
        0,
        20,
      );
      const baseline = harness({ entries: plain });
      expect(ids(await searchCodex(baseline.ctx, { query: "abc 甲" }))).toEqual(
        plain.map(({ id }) => id).slice(0, 20),
      );
      const search = harness({ entries: [...docs, ...plain] });
      expect(ids(await searchCodex(search.ctx, { query: "abc 甲" }))).toEqual(
        expected,
      );
      const related = harness({
        entries: [...docs, ...plain, { id: "src", name: "abc" }],
      });
      expect(ids(await findRelatedEntries(related.ctx, { id: "src" }))).toEqual(
        expected,
      );
    },
  );
});

describe("search_codex の露出", () => {
  const densePub = {
    entryId: "pub",
    entryName: "Pub",
    entryType: "character",
    summary: "テストの概要",
    score: 1,
  };
  const ftsHit = (id: string) => ({
    sourceType: "codex",
    id,
    title: "",
    excerpt: "",
  });
  it.each([
    {
      arm: "FTS",
      query: "test",
      sparse: ["pub"],
      dense: [],
      expected: ["pub"],
    },
    { arm: "LIKE", query: "概", sparse: [], dense: [], expected: ["pub"] },
    {
      arm: "dense",
      query: "test",
      sparse: [],
      dense: [densePub],
      expected: ["pub"],
    },
    {
      arm: "混在と重複 ID",
      query: "test",
      sparse: ["rel", "pub"],
      dense: [
        densePub,
        { ...densePub, entryId: "empty", entryName: "Empty", summary: "" },
      ],
      expected: ["pub", "empty", "rel"],
    },
  ])(
    "$arm の最終結果に DB の版を記録し、AI に返す値は変えない",
    async ({ query, sparse, dense, expected }) => {
      const h = harness({
        scene: "s3",
        entries: [
          {
            id: "pub",
            name: "Pub",
            summary: summaryDocFromPlain(densePub.summary),
          },
          { id: "empty", name: "Empty" },
          {
            id: "rel",
            name: "Released",
            summary: "テストの基礎情報",
            mode: "hidden",
          },
        ],
        fts: () => sparse.map(ftsHit),
        dense: () => dense,
      });
      h.sqlite.exec(`
      update codex_entries set version = case id when 'pub' then 7 when 'empty' then 8 else 9 end;
      update codex_entry_phases set version = 4 where id = 'ph-rel';
    `);
      const run = createCodexReadExecutors(h.ctx).search_codex;
      const ordinary = await run({ query }, true);
      expect(h.sent.filter(isVersionSelect)).toHaveLength(0);
      expect(ordinary.exposure).toBeUndefined();
      const ordinaryReadCount = h.sent.length;
      h.sent.length = 0;
      const { exposure, ...result } = await run({ query }, true, true);
      expect(result).toStrictEqual(ordinary);
      expect(ids(result).sort()).toEqual([...expected].sort());
      expect(result.content).toEqual(
        expect.arrayContaining([
          {
            id: "pub",
            name: "Pub",
            type: "character",
            summary: densePub.summary,
          },
        ]),
      );
      for (const row of result.content as object[])
        expect(row).not.toHaveProperty("version");
      const items = {
        pub: {
          entryId: "pub",
          entryVersion: 7,
          appliedPhases: [],
          released: false,
        },
        empty: {
          entryId: "empty",
          entryVersion: 8,
          appliedPhases: [],
          released: false,
        },
        rel: {
          entryId: "rel",
          entryVersion: 9,
          appliedPhases: [{ phaseId: "ph-rel", phaseVersion: 4 }],
          released: true,
        },
      };
      expect(exposure).toHaveLength(expected.length);
      expect(exposure).toEqual(
        expect.arrayContaining(
          expected.map((id) => items[id as keyof typeof items]),
        ),
      );
      const checks = h.sent.filter(isVersionSelect);
      expect(checks).toHaveLength(1);
      expect(h.sent).toHaveLength(ordinaryReadCount + 1);
      expect(checks[0]!.params).toEqual(["p-a", ...ids(result)]);
    },
  );

  const mark = { summary: "", summary_unreadable: true };
  const pub = { id: "pub", name: "Pub", type: "character" };
  it.each([
    ["TEXT-7Q2-TAIL", "現行", { summary: "現行" }],
    ["旧文", unreadableSummary, mark],
    ["旧文", "現行", { summary: "現行" }],
  ] as const)(
    "dense の保存値と版の照合 %#: %s",
    async (old, summary, expected) => {
      const h = harness({
        entries: [{ ...pub, summary }],
        dense: () => [{ ...densePub, summary: old }],
      });
      const result = await createCodexReadExecutors(h.ctx).search_codex(
        { query: "test" },
        true,
        true,
      );
      expect(result.content).toStrictEqual([{ ...pub, ...expected }]);
      expect(result.exposure).toBeUndefined();
    },
  );

  it("dense の可視性の読みが失敗したら道具が失敗する", async () => {
    const h = harness({ dense: () => [densePub] });
    h.onSql.current = (sql) => {
      if (sql.includes('"context_mode"')) throw new Error("visibility");
    };
    await expect(searchCodex(h.ctx, { query: "test" })).rejects.toThrow();
  });

  it.each([true, false])(
    "公開の段階で概要と印を置き換える dense=%s",
    async (dense) => {
      const row = { id: "rel", name: "Released", type: "character" };
      const h = harness({
        scene: "s3",
        entries: [
          {
            ...row,
            summary: dense ? "基本" : unreadableSummary,
            mode: "hidden",
          },
        ],
        fts: () => (dense ? [] : [ftsHit("rel")]),
        dense: () =>
          dense
            ? [
                {
                  ...densePub,
                  entryId: "rel",
                  entryName: "Released",
                  summary: "旧文",
                },
              ]
            : [],
      });
      if (dense)
        h.sqlite
          .prepare(
            "update codex_entry_phases set summary_override=? where id='ph-rel'",
          )
          .run(unreadableSummary);
      const result = await createCodexReadExecutors(h.ctx).search_codex(
        { query: "test" },
        true,
        true,
      );
      expect(result.content).toStrictEqual([
        { ...row, ...(dense ? mark : { summary: "phase summary" }) },
      ]);
    },
  );

  it.each([false, true])(
    "sparse の読めない概要と版の照合 更新=%s",
    async (update) => {
      const summary = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "TEXT-7Q2-TAIL",
                marks: [{ type: "bold" }],
              },
            ],
          },
        ],
      });
      const h = harness({
        entries: [{ ...pub, summary }],
        fts: () => [ftsHit("pub")],
        dense: () => {
          if (update)
            h.sqlite.exec("update codex_entries set summary='現行', version=8");
          return [];
        },
      });
      h.sqlite.exec("update codex_entries set version=7");
      const result = await createCodexReadExecutors(h.ctx).search_codex(
        { query: "test" },
        true,
        true,
      );
      expect(result.exposure).toEqual(
        update
          ? undefined
          : [
              {
                entryId: "pub",
                entryVersion: 7,
                appliedPhases: [],
                released: false,
              },
            ],
      );
      expect(result.content).toStrictEqual([{ ...pub, ...mark }]);
    },
  );

  it("空の保存概要を文書に似た dense 平文の版根拠にしない", async () => {
    const summary = '{"type":"doc"}';
    const h = harness({
      entries: [{ id: "pub", name: "Pub", summary: "" }],
      dense: () => [{ ...densePub, summary }],
    });
    const result = await createCodexReadExecutors(h.ctx).search_codex(
      { query: "test" },
      true,
      true,
    );
    expect(result.content).toEqual([
      { id: "pub", name: "Pub", type: "character", summary: "" },
    ]);
    expect(result.exposure).toBeUndefined();
  });

  it.each(["FTS", "LIKE", "全候補が hidden"])(
    "%s の版照合失敗では露出だけを省き、可視性の照会失敗は握りつぶさない",
    async (arm) => {
      const h = harness({
        fts: () =>
          arm === "FTS" ? [ftsHit("pub"), ftsHit("hid")] : [ftsHit("hid")],
      });
      const run = createCodexReadExecutors(h.ctx).search_codex;
      const input = { query: arm === "LIKE" ? "dr" : "dragon" };
      const plain = await run(input);
      expect(ids(plain)).not.toContain("hid");
      expect(ids(plain).length === 0).toBe(arm === "全候補が hidden");
      let failVisibility = false;
      h.onSql.current = (sql) => {
        if (isVersionSelect({ sql, params: [] })) throw new Error("版照合失敗");
        if (failVisibility && sql.includes('"context_mode"'))
          throw new Error("可視性判定失敗");
      };
      expect(await run(input, true, true)).toStrictEqual(plain);
      expect(h.sent.filter(isVersionSelect)).toHaveLength(1);
      failVisibility = true;
      await expect(run(input, true, true)).rejects.toThrow();
      expect(h.sent.at(-1)?.sql).toContain('"context_mode"');
    },
  );

  it("版の select は可視性の select より先に行う", async () => {
    const h = harness({
      entries: [{ id: "pub", name: "Pub", summary: densePub.summary }],
      dense: () => [densePub],
    });
    await createCodexReadExecutors(h.ctx).search_codex(
      { query: "test" },
      true,
      true,
    );
    const versionRead = h.sent.findIndex(isVersionSelect);
    const visibilityRead = h.sent.findIndex(({ sql }) =>
      sql.includes('"context_mode"'),
    );
    expect(versionRead).toBeGreaterThanOrEqual(0);
    expect(visibilityRead).toBeGreaterThan(versionRead);
  });

  it.each([
    { field: "name", stale: { entryName: "古い名前" } },
    { field: "summary", stale: { summary: "古い概要" } },
    { field: "type", stale: { entryType: "place" } },
  ])(
    "dense の $field だけが古ければ、sparse に同じ ID があっても露出欄を付けない",
    async ({ stale }) => {
      const h = harness({
        entries: [{ id: "pub", name: "Pub", summary: densePub.summary }],
        fts: () => [ftsHit("pub")],
        dense: () => [{ ...densePub, ...stale }],
      });
      const run = createCodexReadExecutors(h.ctx).search_codex;
      const result = await run({ query: "test" }, true, true);
      expect(ids(result)).toEqual(["pub"]);
      expect(result.exposure).toBeUndefined();

      h.sqlite.exec(
        "update codex_entries set context_mode = 'hidden' where id = 'pub'",
      );
      const hidden = await run({ query: "test" }, true, true);
      expect(hidden.content).toEqual([]);
      expect(hidden.exposure).toEqual([]);
    },
  );

  it.each([false, true])(
    "版の照合時に行がなければ版を記録しない（可視性の読みで出現: %s）",
    async (appears) => {
      const h = harness({ entries: [], dense: () => [densePub] });
      if (appears) {
        h.onSql.current = (sql) => {
          if (sql.includes('"context_mode"')) {
            h.sqlite
              .prepare(
                "insert into codex_entries (id, project_id, name, summary, created_at, updated_at, version) values (?, 'p-a', ?, ?, ?, ?, 8)",
              )
              .run(
                densePub.entryId,
                densePub.entryName,
                densePub.summary,
                T,
                T,
              );
          }
        };
      }
      const result = await createCodexReadExecutors(h.ctx).search_codex(
        { query: "test" },
        true,
        true,
      );
      expect(ids(result)).toEqual(appears ? ["pub"] : []);
      expect(result.exposure).toEqual(appears ? undefined : []);
    },
  );
});

describe("find_related_entries", () => {
  it("matches the source's name and aliases against document text, with project, type and self filters", async () => {
    const h = harness({
      entries: [
        { id: "src", name: "ABC", summary: splitSummary, aliases: '["def"]' },
        { id: "split", name: "One", summary: splitSummary },
        { id: "doc", name: "Two", summary: summaryDocFromPlain("def") },
        { id: "foreign", name: "Three", summary: splitSummary, project: "p-b" },
        { id: "place", name: "Four", summary: splitSummary, type: "place" },
        { id: "hidden", name: "Five", summary: splitSummary, mode: "hidden" },
      ],
    });
    expect(
      ids(await findRelatedEntries(h.ctx, { id: "src", type: "character" })),
    ).toEqual(["split", "doc"]);
  });

  it("does not match document structure to the source's name or aliases", async () => {
    const h = harness({
      entries: [
        { id: "src", name: "paragraph", aliases: '["type","content"]' },
        { id: "doc", name: "Test", summary: splitSummary },
      ],
    });
    expect(ids(await findRelatedEntries(h.ctx, { id: "src" }))).toEqual([]);
  });
  const dragonEntries: Entry[] = [
    {
      id: "src",
      name: "Dragon",
      aliases: '["Wyrm", 5, null, "", "  "]',
      summary: "the source",
    },
    { id: "r1", name: "Lair", summary: "home of the Dragon", type: "place" },
    { id: "r2", name: "Rider", summary: "rides the Wyrm" },
    { id: "r3", name: "Late", summary: "Dragon fan" },
    { id: "src-hid", name: "Hidden source", summary: "x", mode: "hidden" },
  ];

  it("a source that does not exist (or is another project's) answers `Entry not found` with one statement and no scene read: neither the scene nor the decision's statements are read", async () => {
    const h = harness({ entries: dragonEntries });
    const result = await findRelatedEntries(h.ctx, { id: "nope" });
    expect(result.summary).toBe("Entry not found");
    expect(h.sent).toHaveLength(1);
    expect(h.log.filter((entry) => entry === "tree")).toHaveLength(1);
    const other = harness({
      entries: [...dragonEntries, { id: "b-src", project: "p-b", name: "B" }],
    });
    expect((await findRelatedEntries(other.ctx, { id: "b-src" })).summary).toBe(
      "Entry not found",
    );
  });

  it("a hidden source answers like a missing id; the decision reads the body column (withContent) and is judged at the current scene", async () => {
    const h = harness({ entries: dragonEntries });
    const result = await findRelatedEntries(h.ctx, { id: "src-hid" });
    expect(result.summary).toBe("Entry not found");
    expect(result.tokensUsed).toBe(0);
    expect(h.sent[1]!.sql).toMatch(
      /^select "id", "summary", "context_mode", "content" from/u,
    );
  });

  it("the search terms are the name and the string aliases (non-strings, empty and blank ones drop); a type filter is trimmed and goes into the summary", async () => {
    const h = harness({ entries: dragonEntries });
    const result = await findRelatedEntries(h.ctx, {
      id: "src",
      type: " place ",
    });
    const [related, candidates] = h.sent.filter((s) => /like/iu.test(s.sql));
    expect(related!.params).toEqual([
      "p-a",
      "src",
      "place",
      ...["Dragon", "Wyrm"].flatMap((t) =>
        Array.from({ length: 3 }, () => `%${t}%`),
      ),
      "{%",
      "%Dragon%",
      "%Wyrm%",
      20,
    ]);
    expect(candidates!.params).toEqual(["p-a", "src", "place", "{%"]);
    expect(candidates!.sql).not.toMatch(/limit/iu);
    expect(ids(result)).toEqual(["r1"]);
    expect(result.summary).toBe("1 related to Dragon (type=place)");
    const none = await findRelatedEntries(
      harness({ entries: dragonEntries }).ctx,
      { id: "src" },
    );
    expect(ids(none).sort()).toEqual(["r1", "r2", "r3"]);
    expect(none.summary).toBe("3 related to Dragon");
  });

  it("a blank name and no aliases: `Source entry has no searchable name`, and the related select is not sent", async () => {
    const h = harness({ entries: [{ id: "blank", name: "   " }] });
    const result = await findRelatedEntries(h.ctx, { id: "blank" });
    expect(result.summary).toBe("Source entry has no searchable name");
    expect(h.sent.some((s) => /like/iu.test(s.sql))).toBe(false);
  });

  it("the scene is read twice: once for the source (after its select) and once for the result (after the related select)", async () => {
    const h = harness({ entries: dragonEntries, scene: "s1" });
    const result = await findRelatedEntries(h.ctx, { id: "src" });
    expect(result.summary).toBe("3 related to Dragon");
    const trees = h.log.filter((entry) => entry === "tree");
    expect(trees).toHaveLength(3); // project, source, result
    const firstLike = h.log.findIndex(
      (entry, i) => entry.startsWith("sql:") && i > 2,
    );
    expect(firstLike).toBeGreaterThan(0);
  });

  it("the related select has limit 20", async () => {
    const many: Entry[] = [
      { id: "src", name: "Stone" },
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `m${i}`,
        name: `Stone ${i}`,
      })),
    ];
    const h = harness({ entries: many });
    const result = await findRelatedEntries(h.ctx, { id: "src" });
    expect(ids(result)).toHaveLength(20);
  });
});

describe("createCodexReadExecutors", () => {
  it("is a fourth table of names, disjoint from the other three, frozen, and reads nothing when made", () => {
    const h = harness();
    const executors = createCodexReadExecutors(h.ctx);
    expect(Object.keys(executors).sort()).toEqual(
      [...CODEX_READ_TOOL_NAMES].sort(),
    );
    expect(Object.isFrozen(executors)).toBe(true);
    for (const name of CODEX_READ_TOOL_NAMES) {
      expect((CORE_READ_TOOL_NAMES as readonly string[]).includes(name)).toBe(
        false,
      );
      expect(
        (CHRONICLE_READ_TOOL_NAMES as readonly string[]).includes(name),
      ).toBe(false);
    }
    expect(h.log).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("each executor runs its tool and returns the tool's name", async () => {
    const h = harness();
    const executors = createCodexReadExecutors(h.ctx);
    for (const [name, params] of [
      ["search_codex", { query: "" }],
      ["list_codex_by_type", { type: "character" }],
      ["list_codex_tags", {}],
      ["search_codex_by_tags", { tags: ["magic"] }],
      ["find_related_entries", { id: "pub" }],
    ] as const) {
      expect((await executors[name](params)).name).toBe(name);
    }
  });
});
