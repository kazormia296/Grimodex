import { createCodexToolExposure } from "./codexToolExposure.js";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  CoreProjectRequiredError,
  type CoreCodexEntryContext,
  type CoreReadDbClient,
} from "../../mastraRead/ports.js";
import {
  readableSummaries,
  unreadableSummary,
} from "../../summaryTestCases.js";
import { summaryDocFromPlain } from "../../summaryDocument.js";
import { extractPlainText } from "../features/codex/prosemirrorTextExtractor.js";
import {
  readCodexDetailValues,
  readCodexPhaseDetailOverrides,
  readCodexPhases,
} from "./codexReaders.js";
import { assembleCodexEntry, getCodexEntry } from "./codexEntryTools.js";
import { createCoreReadDb } from "./readDb.js";
import { buildReadInputs } from "./readInputs.js";

const T = "2026-01-01T00:00:00.000Z";
const document = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

function harness(
  options: {
    readonly projectId?: string;
    readonly scenes?: readonly (string | null)[];
    readonly afterRead?: (sqlite: DatabaseSync, sql: string) => void;
  } = {},
) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    create table codex_entries (
      id text primary key, project_id text, parent_id text, type text, name text,
      aliases text, excluded_aliases text, readings text, summary text, content text,
      icon text, tags_cache text, context_mode text, children_budget text,
      source_chat_message_id text, notes text, created_at text, updated_at text,
      version integer
    );
    create table codex_entry_phases (
      id text primary key, entry_id text, anchor_node_id text, label text,
      summary_override text, content_override text, context_mode_override text,
      created_at text, updated_at text, version integer
    );
    create table codex_detail_definitions (
      id text primary key, project_id text, type_slug text, name text, field_type text,
      field_config text, sort_order real, include_in_context integer, version integer,
      created_at text, updated_at text
    );
    create table codex_detail_values (
      id text primary key, entry_id text, definition_id text, value text,
      version integer, created_at text, updated_at text
    );
    create table codex_phase_detail_overrides (
      phase_id text, definition_id text, value text
    );
    insert into codex_entries
      (id, project_id, parent_id, type, name, aliases, summary, content, context_mode, created_at, updated_at, version)
      values
        ('e-public', 'p-main', null, 'character', '親', '["別名"]', '公開要約', '${document("公開本文")}', 'mentioned', '${T}', '${T}', 0),
        ('e-hidden', 'p-main', null, 'character', '非公開', null, 'SECRET-BASE-SUMMARY', '${document("SECRET-BASE")}', 'hidden', '${T}', '${T}', 0),
        ('e-release', 'p-main', null, 'character', '解除', null, 'SECRET-BASE-SUMMARY', '${document("SECRET-BASE")}', 'hidden', '${T}', '${T}', 0),
        ('e-child', 'p-main', 'e-public', 'character', '子', null, '子要約', '${document("子本文")}', 'mentioned', '${T}', '${T}', 0);
    insert into codex_entry_phases
      (id, entry_id, anchor_node_id, label, summary_override, content_override, context_mode_override, created_at, updated_at, version)
      values
        ('ph-release-old', 'e-release', 'n-s1', 'old', 'SECRET-PHASE-OLD-SUMMARY', '${document("SECRET-PHASE-OLD")}', 'hidden', '${T}', '${T}', 0),
        ('ph-release', 'e-release', 'n-s2', 'release', '解除後の要約', null, 'mentioned', '${T}', '${T}', 0),
        ('ph-child-hide', 'e-child', 'n-s2', 'hide child', null, null, 'hidden', '${T}', '${T}', 0);
    insert into codex_detail_definitions
      (id, project_id, type_slug, name, field_type, sort_order, include_in_context, version, created_at, updated_at)
      values
        ('d-age', 'p-main', 'character', '年齢', 'text', 1, 1, 0, '${T}', '${T}'),
        ('d-private', 'p-main', 'character', '非公開詳細', 'text', 2, 0, 0, '${T}', '${T}'),
        ('d-other', 'p-other', 'character', '別 project の項目名', 'text', 1, 1, 0, '${T}', '${T}');
    insert into codex_detail_values
      (id, entry_id, definition_id, value, version, created_at, updated_at)
      values
        ('v-public', 'e-public', 'd-age', '18', 0, '${T}', '${T}'),
        ('v-release-base', 'e-release', 'd-age', 'SECRET-BASE-DETAIL', 0, '${T}', '${T}');
    insert into codex_phase_detail_overrides (phase_id, definition_id, value)
      values ('ph-release', 'd-age', 'Phase 解決後の年齢');
  `);

  const sent: Array<{ sql: string; params: unknown }> = [];
  const client: CoreReadDbClient = async (sql, params) => {
    sent.push({ sql, params });
    const rows = sqlite.prepare(sql).all(...(params as never[]));
    options.afterRead?.(sqlite, sql);
    return { rows: rows.map((row) => Object.values(row as object)) };
  };
  const db = createCoreReadDb(client);
  const inputs = buildReadInputs({
    projectId: options.projectId ?? "p-main",
    treeRows: ["n-s1", "n-s2"].map((id, index) => ({
      id,
      parentId: null,
      nodeType: "scene",
      sortOrder: `a${index}`,
      storyTimeOrder: null,
      archivedAt: null,
    })),
    project: { phaseResolutionMode: "reading" },
    currentSceneId: "n-s2",
  });
  let treeReads = 0;
  const scenes = options.scenes ?? ["n-s2"];
  const ctx: CoreCodexEntryContext = {
    getDb: () => db,
    getTreeState: () => ({
      projectId: options.projectId ?? "p-main",
      nodes: [],
      activeSceneId: scenes[Math.min(treeReads++, scenes.length - 1)] ?? null,
    }),
    getPhaseState: () => ({
      projectId: inputs.projectId,
      sceneTimeIndex: inputs.sceneTimeIndex,
      resolutionMode: inputs.resolutionMode,
    }),
    getProjectEpoch: () => 0,
    codex: {
      listPhases: (ids) => readCodexPhases(db, ids),
      listPhaseDetailOverrides: (ids) => readCodexPhaseDetailOverrides(db, ids),
      listRawDetailValues: (ids) => readCodexDetailValues(db, ids),
    },
    countTokens: (text) => text.length,
    extractPlainText,
  };
  return { ctx, sqlite, sent, treeReads: () => treeReads };
}

async function parentAndChild(summary: string | null) {
  const { ctx, sqlite } = harness();
  sqlite.prepare("UPDATE codex_entries SET summary = ?").run(summary);
  return JSON.stringify((await getCodexEntry(ctx, { id: "e-public" })).content);
}

function expectedEntry(fields: { summary: string; summary_unreadable?: true }) {
  return JSON.stringify({
    id: "e-public",
    name: "親",
    type: "character",
    aliases: ["別名"],
    ...fields,
    body: "公開本文",
    details: [{ field: "年齢", value: "18" }],
    children: [{ id: "e-child", name: "子", type: "character", ...fields }],
  });
}

it("詳細の文字欄は、文書の保存値でも平文だけを返し、印の属性を含めない", async () => {
  const { ctx, sqlite } = harness();
  const stored = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "十", marks: [{ type: "bold" }] },
          {
            type: "text",
            text: "八歳",
            marks: [
              {
                type: "authorship",
                attrs: { source: "ai", chatMessageId: "message-1" },
              },
            ],
          },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: "満年齢" }] },
    ],
  });
  const details = async (id: string) =>
    (
      (await getCodexEntry(ctx, { id })).content as {
        details: { field: string; value: string | null }[];
      }
    ).details;
  sqlite.prepare("UPDATE codex_detail_values SET value = ?").run(stored);
  sqlite
    .prepare("UPDATE codex_phase_detail_overrides SET value = ?")
    .run(stored);
  const expected = [{ field: "年齢", value: "十八歳 満年齢" }];
  expect(await details("e-public")).toEqual(expected);
  // AI に渡す文だけを変え、保存値は文書のまま残す。
  expect(
    sqlite
      .prepare(
        "SELECT value FROM codex_detail_values WHERE entry_id = 'e-public'",
      )
      .get(),
  ).toEqual({ value: stored });
  // 段階で解決した値も同じ。
  expect(await details("e-release")).toEqual(expected);

  // 欄の型を選択に変えても値は文書のまま残るので、平文にする。選択の値は変えない。
  sqlite
    .prepare("UPDATE codex_detail_definitions SET field_type = ?")
    .run("dropdown");
  expect(await details("e-public")).toEqual(expected);
  expect(await details("e-release")).toEqual(expected);
  sqlite.prepare("UPDATE codex_detail_values SET value = ?").run(" 主人公 ");
  expect(await details("e-public")).toEqual([
    { field: "年齢", value: " 主人公 " },
  ]);
});

it("単独サロゲートを含む文書は親と子に印を付ける", async () => {
  expect(await parentAndChild(summaryDocFromPlain("\ud800"))).toBe(
    expectedEntry({ summary: "", summary_unreadable: true }),
  );
});

it("読めない親と子の概要には本文と別に印を付ける", async () => {
  expect(await parentAndChild(unreadableSummary)).toBe(
    expectedEntry({ summary: "", summary_unreadable: true }),
  );
});

it.each(readableSummaries)(
  "親と子の概要の出力: $name",
  async ({ stored, plain }) => {
    expect(await parentAndChild(stored)).toBe(
      expectedEntry({ summary: plain ?? "" }),
    );
  },
);

describe("get_codex_entry の共有 core", () => {
  it("親と子の文書概要を平文で返す", async () => {
    const { ctx, sqlite } = harness();
    const update = sqlite.prepare(
      "UPDATE codex_entries SET summary = ? WHERE id = ?",
    );
    update.run(summaryDocFromPlain("テストの概要"), "e-public");
    update.run(summaryDocFromPlain("一行目\n二行目"), "e-child");

    const result = await getCodexEntry(ctx, { id: "e-public" });
    expect(result.content).toMatchObject({
      summary: "テストの概要",
      children: [{ id: "e-child", summary: "一行目\n二行目" }],
    });
    expect(JSON.stringify(result.content)).not.toContain(
      '\\"type\\":\\"doc\\"',
    );
  });

  it("空 id を先に返し、project が無ければ読み出し前に専用エラーにする", async () => {
    const empty = harness({ projectId: "" });
    await expect(getCodexEntry(empty.ctx, { id: "  " })).resolves.toMatchObject(
      {
        summary: "No id provided",
        content: null,
        tokensUsed: 0,
      },
    );
    expect(empty.sent).toEqual([]);
    expect(empty.treeReads()).toBe(0);

    await expect(
      getCodexEntry(empty.ctx, { id: "e-public" }),
    ).rejects.toBeInstanceOf(CoreProjectRequiredError);
    expect(empty.sent).toEqual([]);
  });

  it("Q-C6-1 を直し、自 project の詳細だけを公開項目に含める", async () => {
    const h = harness();
    const result = await getCodexEntry(h.ctx, { id: " e-public " });
    expect(result).toMatchObject({
      name: "get_codex_entry",
      summary: "親 (character)",
      content: {
        id: "e-public",
        name: "親",
        type: "character",
        aliases: ["別名"],
        summary: "公開要約",
        body: "公開本文",
        details: [{ field: "年齢", value: "18" }],
        // N1: a hidden Phase leaves the public child visible.
        children: [
          { id: "e-child", name: "子", type: "character", summary: "子要約" },
        ],
      },
    });
    expect(
      (result.content as { details: unknown[] }).details,
    ).not.toContainEqual({
      field: "別 project の項目名",
      value: null,
    });
    expect(Object.keys(result.content as object)).toEqual([
      "id",
      "name",
      "type",
      "aliases",
      "summary",
      "body",
      "details",
      "children",
    ]);
    expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
    expect(
      h.sent.map((call) => call.sql.match(/from "([^"]+)"/u)?.[1]),
    ).toEqual([
      "codex_entries",
      "codex_entries",
      "codex_entry_phases",
      "codex_detail_definitions",
      "codex_detail_values",
      "codex_entries",
      "codex_entries",
      "codex_entry_phases",
    ]);
  });

  it("可視の項目と表示した詳細の版をモデル本文の外に返す", async () => {
    const normal = await getCodexEntry(harness().ctx, { id: "e-public" });
    const recorded = await getCodexEntry(
      harness().ctx,
      { id: "e-public" },
      true,
    );
    expect(normal.sourceBasis).toBeUndefined();
    expect(recorded.content).toEqual(normal.content);
    expect(recorded.sourceBasis).toEqual([
      { sourceKind: "codex_entry", sourceId: "e-public", version: "0" },
      {
        sourceKind: "codex_detail_definition",
        sourceId: "d-age",
        version: "0",
      },
      { sourceKind: "codex_detail_value", sourceId: "v-public", version: "0" },
      // N1: include the visible child in source basis.
      { sourceKind: "codex_entry", sourceId: "e-child", version: "0" },
    ]);
    const hidden = await getCodexEntry(harness().ctx, { id: "e-hidden" }, true);
    expect(hidden.sourceBasis).toBeUndefined();
  });

  it("表示した子・定義・値を読み取った時点の版で記録する", async () => {
    function seeded(afterRead?: (sqlite: DatabaseSync, sql: string) => void) {
      const h = harness({ scenes: ["n-s1"], afterRead });
      h.sqlite.exec(`
        UPDATE codex_entries SET version = 11 WHERE id = 'e-child';
        INSERT INTO codex_entries (id, project_id, parent_id, type, name, context_mode, version)
          VALUES ('child-two', 'p-main', 'e-public', 'character', '二人目', 'mentioned', 12),
          ('private-child', 'p-main', 'e-public', 'character', '非公開', 'hidden', 20),
          ('foreign-child', 'p-other', 'e-public', 'character', '別作品', 'mentioned', 21);
        UPDATE codex_detail_definitions SET version = 7 WHERE id = 'd-age';
        INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context, version)
          VALUES ('no-value', 'p-main', 'character', '未設定', 1, 4);
        UPDATE codex_detail_values SET version = 9 WHERE id = 'v-public';
        INSERT INTO codex_detail_values (id, entry_id, definition_id, value, version)
          VALUES ('private-value', 'e-public', 'd-private', 'private', 10);
      `);
      return h;
    }
    const params = { id: "e-public" };
    const normal = seeded();
    const legacy = await getCodexEntry(normal.ctx, params);
    const durable = seeded((sqlite, sql) => {
      // A subsequent query would see the new revisions. The result used the original rows.
      if (sql.includes('from "codex_detail_definitions"')) {
        sqlite.exec(
          "UPDATE codex_detail_definitions SET version = 70 WHERE id = 'd-age'",
        );
      } else if (sql.includes('from "codex_detail_values"')) {
        sqlite.exec(
          "UPDATE codex_detail_values SET version = 90 WHERE id = 'v-public'",
        );
      } else if (sql.includes('"parent_id" = ?')) {
        sqlite.exec(
          "UPDATE codex_entries SET version = 110 WHERE id = 'e-child'",
        );
      }
    });
    const { sourceBasis, ...result } = await getCodexEntry(
      durable.ctx,
      params,
      true,
    );
    expect(JSON.stringify(result)).toBe(JSON.stringify(legacy));
    expect(durable.sent).toHaveLength(normal.sent.length);
    const childRead = durable.sent.find(({ sql }) =>
      sql.includes('"parent_id" = ?'),
    );
    expect(childRead?.params).toEqual(["e-public", "p-main"]);
    expect(
      durable.sqlite
        .prepare(childRead!.sql)
        .all("e-public", "p-main")
        .map((row) => row.id),
    ).toEqual(["e-child", "child-two", "private-child"]);
    expect(sourceBasis).toEqual([
      { sourceKind: "codex_entry", sourceId: "e-public", version: "0" },
      {
        sourceKind: "codex_detail_definition",
        sourceId: "d-age",
        version: "7",
      },
      { sourceKind: "codex_detail_value", sourceId: "v-public", version: "9" },
      {
        sourceKind: "codex_detail_definition",
        sourceId: "no-value",
        version: "4",
      },
      { sourceKind: "codex_entry", sourceId: "e-child", version: "11" },
      { sourceKind: "codex_entry", sourceId: "child-two", version: "12" },
    ]);
  });

  it("詳細読み取り前に項目の所属が変わると別作品の値を使わない", async () => {
    const h = harness({
      afterRead(sqlite, sql) {
        if (sql.includes('from "codex_detail_definitions"')) {
          sqlite.exec(
            "UPDATE codex_entries SET project_id = 'p-other' WHERE id = 'e-public'",
          );
        }
      },
    });
    const recorded = await getCodexEntry(h.ctx, { id: "e-public" }, true);
    expect(recorded.content).toMatchObject({
      details: [{ field: "年齢", value: null }],
    });
    expect(recorded.sourceBasis).toEqual([
      { sourceKind: "codex_entry", sourceId: "e-public", version: "0" },
      {
        sourceKind: "codex_detail_definition",
        sourceId: "d-age",
        version: "0",
      },
      // N1: the child remains visible when its hidden Phase is skipped.
      { sourceKind: "codex_entry", sourceId: "e-child", version: "0" },
    ]);
  });

  it("phase で公開された詳細に古い base 値や候補 phase の版を付けない", async () => {
    const recorded = await getCodexEntry(
      harness().ctx,
      { id: "e-release" },
      true,
    );
    expect(recorded.content).toMatchObject({
      details: [{ field: "年齢", value: "Phase 解決後の年齢" }],
    });
    expect(recorded.sourceBasis).toEqual([
      { sourceKind: "codex_entry", sourceId: "e-release", version: "0" },
      {
        sourceKind: "codex_detail_definition",
        sourceId: "d-age",
        version: "0",
      },
    ]);
  });

  it.each([
    ["visible", "e-public", true],
    ["base hidden", "e-hidden", false],
    // A hidden Phase hides only its own content (N1): the entry is still a visible reference target.
    ["Phase hidden", "e-child", true],
    ["missing", "e-missing", false],
    ["other project", "e-other", false],
    ["null", null, false],
  ])("keeps only visible references (%s)", async (_label, target, visible) => {
    const h = harness();
    h.sqlite.exec(`
      insert into codex_entries (id, project_id, context_mode)
        values ('e-other', 'p-other', 'mentioned');
      insert into codex_detail_definitions
        (id, project_id, type_slug, name, field_type, sort_order, include_in_context, version)
        values ('d-ref', 'p-main', 'character', '参照', 'codex_reference', 3, 1, 1);
    `);
    h.sqlite
      .prepare(
        "insert into codex_detail_values values ('v-ref', 'e-public', 'd-ref', ?, 3, null, null)",
      )
      .run(target);

    const result = await getCodexEntry(h.ctx, { id: "e-public" }, true);
    expect(result.content).toMatchObject({
      details: [
        { field: "年齢", value: "18" },
        ...(visible ? [{ field: "参照", value: target }] : []),
      ],
    });
    expect(
      result.sourceBasis?.filter((row) => row.sourceId === "v-ref"),
    ).toEqual(
      visible
        ? [
            {
              sourceKind: "codex_detail_value",
              sourceId: "v-ref",
              version: "3",
            },
          ]
        : [],
    );
    if (!visible) {
      expect(result.sourceBasis?.map((row) => row.sourceId)).not.toContain(
        "d-ref",
      );
    }
  });

  it.each([
    ["base", "e-public", "18"],
    ["released", "e-release", "Phase 解決後の年齢"],
  ])(
    "batches mixed references and preserves the remaining detail order (%s)",
    async (mode, id, age) => {
      const h = harness();
      h.sqlite.exec(`
      insert into codex_detail_definitions
        (id, project_id, type_slug, name, field_type, sort_order, include_in_context, version)
        values
          ('d-hide', 'p-main', 'character', '非公開の参照', 'codex_reference', 3, 1, 1),
          ('d-show', 'p-main', 'character', '公開の参照', 'codex_reference', 4, 1, 1),
          ('d-missing', 'p-main', 'character', '欠落した参照', 'codex_reference', 5, 1, 1),
          ('d-note', 'p-main', 'character', '備考', 'text', 6, 1, 1);
      insert into codex_phase_detail_overrides values
        ('ph-release', 'd-hide', 'e-hidden'),
        ('ph-release', 'd-show', 'e-public'),
        ('ph-release', 'd-missing', 'e-missing');
    `);
      const insert = h.sqlite.prepare(
        "insert into codex_detail_values values (?, ?, ?, ?, 3, null, null)",
      );
      insert.run(
        "v-hide",
        id,
        "d-hide",
        mode === "released" ? "e-public" : "e-hidden",
      );
      insert.run(
        "v-show",
        id,
        "d-show",
        mode === "released" ? "e-hidden" : "e-public",
      );
      insert.run(
        "v-missing",
        id,
        "d-missing",
        mode === "released" ? "e-public" : "e-missing",
      );
      insert.run("v-note", id, "d-note", "文章");

      const result = await getCodexEntry(h.ctx, { id }, true);
      expect(result.content).toMatchObject({
        details: [
          { field: "年齢", value: age },
          { field: "公開の参照", value: "e-public" },
          { field: "備考", value: "文章" },
        ],
      });
      expect(
        result.sourceBasis
          ?.filter((row) => row.sourceKind === "codex_detail_value")
          .map((row) => row.sourceId),
      ).toEqual(mode === "released" ? [] : ["v-public", "v-show", "v-note"]);
      const referenceReads = h.sent.filter(
        ({ sql, params }) =>
          sql.includes('from "codex_entries"') &&
          (params as unknown[]).includes("e-missing"),
      );
      expect(referenceReads).toHaveLength(1);
      expect(referenceReads[0]?.params).toEqual(
        expect.arrayContaining(["e-hidden", "e-public", "e-missing"]),
      );
    },
  );

  it("released の本文と詳細だけを使い、hidden・missing は詳細表を読まない", async () => {
    const released = harness();
    const result = await getCodexEntry(released.ctx, { id: "e-release" });
    expect(result.content).toMatchObject({
      summary: "解除後の要約",
      // N6: the public Phase releases the base body after the hidden Phase is skipped.
      body: "SECRET-BASE",
      details: [{ field: "年齢", value: "Phase 解決後の年齢" }],
    });
    expect(
      (result.content as { details: unknown[] }).details,
    ).not.toContainEqual({
      field: "別 project の項目名",
      value: null,
    });
    const modelText = JSON.stringify(result.content);
    expect(modelText).not.toContain("SECRET-PHASE-OLD");
    expect(modelText).not.toContain("SECRET-BASE-SUMMARY");
    expect(modelText).not.toContain("SECRET-BASE-DETAIL");
    expect(
      released.sent.map((call) => call.sql.match(/from "([^"]+)"/u)?.[1]),
    ).toEqual([
      "codex_entries",
      "codex_entries",
      "codex_entry_phases",
      "codex_phase_detail_overrides",
      "codex_detail_values",
      "codex_detail_definitions",
      "codex_detail_values",
      "codex_entries",
    ]);

    const hidden = harness();
    await expect(
      getCodexEntry(hidden.ctx, { id: "e-hidden" }),
    ).resolves.toMatchObject({
      content: null,
      summary: "Entry not found",
      tokensUsed: 0,
    });
    expect(
      hidden.sent.map((call) => call.sql.match(/from "([^"]+)"/u)?.[1]),
    ).toEqual(["codex_entries", "codex_entries", "codex_entry_phases"]);
    const missing = harness();
    await getCodexEntry(missing.ctx, { id: "missing" });
    expect(missing.sent).toHaveLength(1);
  });

  it("子の判定で場面を再読し、公開 Phase で解除し hidden Phase は飛ばす (N1)", async () => {
    const h = harness({ scenes: [null, "n-s1", "n-s2"] });
    h.sqlite.exec(`
      UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'e-child';
      INSERT INTO codex_entry_phases
        (id, entry_id, anchor_node_id, label, context_mode_override, created_at, updated_at, version)
        VALUES ('ph-child-release', 'e-child', 'n-s2', 'release child', 'always', '${T}', '${T}', 0);
    `);
    const result = await getCodexEntry(h.ctx, { id: "e-public" });
    expect(h.treeReads()).toBe(3);
    expect(result.content).toMatchObject({ children: [{ id: "e-child" }] });
  });
});

describe("出力する本文と詳細の平文化", () => {
  const text = (value: string) => ({ type: "text", text: value });
  const ruby = { type: "ruby", attrs: { base: "港", annotation: "みなと" } };
  const mention = (id: string, kind = "codex") => ({
    type: "mention",
    attrs: { id, kind, label: "旧名" },
  });
  const doc = (...content: unknown[]) =>
    JSON.stringify({ type: "doc", content: [{ type: "paragraph", content }] });
  const span = (id: string, kind = "codex") =>
    `<span data-type="mention" data-kind="${kind}" data-id="${id}">@旧名</span>`;
  const name = `名<波>&"'`;

  function fixture(body: string, value: string | null) {
    const { ctx, sqlite } = harness();
    sqlite
      .prepare("update codex_entries set content = ? where id = 'e-public'")
      .run(body);
    sqlite
      .prepare("update codex_detail_values set value = ? where id = 'v-public'")
      .run(value);
    const visibleCodexNames = vi.fn(
      async (_project: string, ids: readonly string[]) =>
        new Map(
          ids.filter((id) => id.startsWith("ok")).map((id) => [id, name]),
        ),
    );
    const ports = { ...ctx, visibleCodexNames };
    const read = (id = "e-public") => getCodexEntry(ports, { id }, true);
    return { sqlite, visibleCodexNames, read };
  }

  it("名前を見せた言及先は再開の露出に入り、名前を見せなかった言及先は入らない", async () => {
    const { ctx, sqlite } = harness();
    sqlite
      .prepare("update codex_entries set content = ? where id = 'e-public'")
      .run(doc(text("前"), mention("ok-link"), text("後"), mention("no-link")));
    const insert = sqlite.prepare(
      "insert into codex_entries (id, project_id, parent_id, type, name, aliases, excluded_aliases, readings, summary, content, icon, tags_cache, context_mode, children_budget, source_chat_message_id, notes, created_at, updated_at, version) values (?, 'p-main', null, 'character', ?, null, null, null, null, null, null, null, ?, null, null, null, ?, ?, 0)",
    );
    insert.run("ok-link", "見せる先", "always", T, T);
    insert.run("no-link", "見せない先", "always", T, T);
    const exposure = createCodexToolExposure();
    const visibleCodexNames = vi.fn(
      async (_project: string, ids: readonly string[]) =>
        new Map(ids.filter((id) => id === "ok-link").map((id) => [id, name])),
    );
    await getCodexEntry(
      { ...ctx, visibleCodexNames, exposure },
      { id: "e-public" },
      true,
    );
    const ids = exposure.finish()?.exposure.map((item) => item.entryId) ?? [];
    expect(ids).toContain("ok-link");
    expect(ids).not.toContain("no-link");
  });

  it("名前を見せた言及先の露出が判定で欠けたら、露出を返さない", async () => {
    const { ctx, sqlite } = harness();
    sqlite
      .prepare("update codex_entries set content = ? where id = 'e-public'")
      .run(doc(text("前"), mention("hid-link"), text("後")));
    sqlite
      .prepare(
        "insert into codex_entries (id, project_id, parent_id, type, name, aliases, excluded_aliases, readings, summary, content, icon, tags_cache, context_mode, children_budget, source_chat_message_id, notes, created_at, updated_at, version) values ('hid-link', 'p-main', null, 'character', '隠す先', null, null, null, null, null, null, null, 'hidden', null, null, null, ?, ?, 0)",
      )
      .run(T, T);
    const exposure = createCodexToolExposure();
    const visibleCodexNames = vi.fn(
      async (_project: string, ids: readonly string[]) =>
        new Map(ids.filter((id) => id === "hid-link").map((id) => [id, name])),
    );
    await getCodexEntry(
      { ...ctx, visibleCodexNames, exposure },
      { id: "e-public" },
      true,
    );
    expect(exposure.finish()).toBeUndefined();
  });

  it.each([" 平文  \n", "2024", "a<b", "", null, "選択肢A"])(
    "doc と保存 HTML 以外の詳細値 %j はそのまま",
    async (value) => {
      const h = fixture(document("本文"), value);
      if (value === "選択肢A")
        h.sqlite.exec(
          "update codex_detail_definitions set field_type = 'dropdown'",
        );
      expect((await h.read()).content).toMatchObject({
        details: [{ field: "年齢", value }],
      });
      expect(h.visibleCodexNames).not.toHaveBeenCalled();
    },
  );

  it("詳細の文書の改行（hardBreak）は、前後を空白で分けて渡す", async () => {
    const hardBreakDoc = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [text("身長180cm"), { type: "hardBreak" }, text("体重70kg")],
        },
      ],
    });
    const h = fixture(document("本文"), hardBreakDoc);
    expect((await h.read()).content).toMatchObject({
      details: [{ field: "年齢", value: "身長180cm 体重70kg" }],
    });
  });

  it("壊れた節と印の属性を含む詳細の文書は、JSON を出さず平文だけを渡す", async () => {
    const brokenDoc = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "前",
              marks: [{ type: "authorship", attrs: { chatMessageId: "m1" } }],
            },
            null,
            { type: "text", text: "後" },
          ],
        },
      ],
    });
    const h = fixture(document("本文"), brokenDoc);
    const result = await h.read();
    expect(result.content).toMatchObject({
      details: [{ field: "年齢", value: "前 後" }],
    });
    expect(JSON.stringify(result.content)).not.toContain("chatMessageId");
  });

  // 型の付いたオブジェクトの文字列は、文字欄では平文にして空になる（master の扱い）。直さず引き継ぎに記録する。
  it.each(["{}", '{"type":"other"}'])(
    "文字欄の型の付いたオブジェクト %j は AI に渡す値が空になり、保存値は変わらない",
    async (value) => {
      const h = fixture(document("本文"), value);
      expect((await h.read()).content).toMatchObject({
        details: [{ field: "年齢", value: "" }],
      });
      expect(
        h.sqlite
          .prepare(
            "SELECT value FROM codex_detail_values WHERE entry_id = 'e-public'",
          )
          .get(),
      ).toEqual({ value });
    },
  );

  it("本文・doc・HTML の出力対象だけを一括で引き、参照 id は変換しない", async () => {
    const h = fixture(
      doc(text("前"), mention("ok1"), ruby, mention("ok1"), text("後")),
      doc(text("東"), ruby, mention("ok2"), mention("s", "scene"), text("へ")),
    );
    h.sqlite.exec(`
      insert into codex_detail_definitions (id,project_id,type_slug,name,field_type,include_in_context,version) values
        ('html','p-main','character','説明','text',1,0),
        ('ref','p-main','character','参照','codex_reference',1,0),
        ('hidden','p-main','character','不可','codex_reference',1,0);
    `);
    const ref = `<p>${span("ref-id")}</p>`;
    h.sqlite
      .prepare(
        "insert into codex_entries (id,project_id,context_mode) values (?, 'p-main','mentioned')",
      )
      .run(ref);
    const add = h.sqlite.prepare(
      "insert into codex_detail_values values (?, 'e-public', ?, ?, 0, null, null)",
    );
    add.run(
      "v1",
      "html",
      `<p>${span("ok3")}${span("s", "scene")}</p><p>次<br><br></p>`,
    );
    add.run("v2", "ref", ref);
    add.run("v3", "hidden", doc(mention("hidden-ref")));
    add.run("v4", "d-private", doc(mention("private")));
    const result = await h.read();
    expect(result.content).toMatchObject({
      body: `前@${name}港@${name}後`,
      details: [
        { field: "年齢", value: `東港@${name}へ` },
        { field: "説明", value: `@${name} 次` },
        { field: "参照", value: ref },
      ],
    });
    expect(h.visibleCodexNames).toHaveBeenCalledTimes(1);
    expect(h.visibleCodexNames.mock.calls[0]![0]).toBe("p-main");
    expect([...h.visibleCodexNames.mock.calls[0]![1]].sort()).toEqual([
      "ok1",
      "ok2",
      "ok3",
    ]);
    expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
  });

  it("公開 Phase の上書き値と本文だけを解決する", async () => {
    const h = fixture("", null);
    h.sqlite
      .prepare(
        "update codex_detail_values set value = ? where id = 'v-release-base'",
      )
      .run(doc(mention("base")));
    h.sqlite
      .prepare("update codex_phase_detail_overrides set value = ?")
      .run(doc(ruby, mention("ok")));
    h.sqlite
      .prepare(
        "update codex_entry_phases set content_override = ? where id = 'ph-release'",
      )
      .run(`<p>前${span("ok")}後</p>`);
    expect((await h.read("e-release")).content).toMatchObject({
      body: `前@${name}後`,
      details: [{ field: "年齢", value: `港@${name}` }],
    });
    expect(h.visibleCodexNames.mock.calls).toEqual([["p-main", ["ok"]]]);
  });

  it.each([false, true])(
    "名前が無い時と取得失敗時はラベルも id も返さない (失敗: %s)",
    async (fail) => {
      const h = fixture(
        doc(
          text("前"),
          mention("不可id"),
          mention("場面id", "scene"),
          text("後"),
        ),
        `<p>残る${span("不可id")}</p>`,
      );
      if (fail)
        h.visibleCodexNames.mockRejectedValueOnce(new Error("取得失敗"));
      const result = await h.read();
      expect(JSON.stringify(result)).not.toMatch(/旧名|不可id|場面id/);
      expect(result.content).toMatchObject({
        body: "前後",
        details: [{ value: "残る" }],
      });
      expect(h.visibleCodexNames.mock.calls).toEqual([["p-main", ["不可id"]]]);
    },
  );

  it.each([
    ["  平文 \n  次  ", "平文 次"],
    ["2024", "2024"],
    [
      `<p>東<ruby>港<rt>みなと</rt></ruby>${span("ok")}</p><p> 次 </p>`,
      `東港@${name} 次`,
    ],
    [doc(text("前"), null, { content: 42 }, text("後")), "前 後"],
    ['  {"type":"doc",壊れた本文', ""],
  ])("本文 %s を一行で読む", async (input, body) => {
    expect((await fixture(input, null).read()).content).toMatchObject({ body });
  });

  it("言及なしの本文と共有抽出器の既存の区切り・読めない時の結果を保つ", async () => {
    const input = doc(
      text("一"),
      text("二"),
      ruby,
      text("三"),
      { type: "hardBreak" },
      text("四  \n五"),
    );
    expect((await fixture(input, null).read()).content).toMatchObject({
      body: "一 二港三 四 五",
    });
    expect(extractPlainText(input)).toBe("一 二港三 四 五");
    expect(extractPlainText(doc(text("前"), mention("ok"), text("後")))).toBe(
      "前 後",
    );
    expect(extractPlainText("<p>本文</p>")).toBe("");
    expect(extractPlainText("平文")).toBe("");
  });
});

describe("assembleCodexEntry の fail-closed", () => {
  const entry = {
    id: "e",
    name: "項目",
    type: "character",
    aliases: null,
    version: 0,
  };
  const ctx = { countTokens: (text: string) => text.length, extractPlainText };

  it("判定 text が無ければ not-found を返す", () => {
    expect(assembleCodexEntry(entry, undefined, [], [], [], ctx)).toMatchObject(
      {
        content: null,
        summary: "Entry not found",
        tokensUsed: 0,
      },
    );
  });

  it("released の詳細 map が無ければ base 値へ fallback せず throw する", () => {
    expect(() =>
      assembleCodexEntry(
        entry,
        { summary: "公開文", content: "{}", released: true, mode: "mentioned" },
        [
          {
            id: "d",
            name: "詳細",
            fieldType: "text",
            includeInContext: 1,
            version: 0,
          },
        ],
        [
          {
            id: "v",
            definitionId: "d",
            value: "SECRET-BASE-DETAIL",
            version: 0,
          },
        ],
        [],
        ctx,
      ),
    ).toThrow("released Codex entry is missing resolved detail values");
  });
});
