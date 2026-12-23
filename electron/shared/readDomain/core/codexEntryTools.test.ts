import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  CoreProjectRequiredError,
  type CoreCodexEntryContext,
  type CoreReadDbClient,
} from "../../mastraRead/ports.js";
import { summaryDocFromPlain } from "../../summaryDocument.js";
import { extractPlainText } from "../features/codex/prosemirrorTextExtractor.js";
import {
  readCodexDetailValues,
  readCodexPhaseDetailOverrides,
  readCodexPhases,
} from "./codexReaders.js";
import { assembleCodexEntry, getCodexEntry } from "./codexEntryTools.js";
import { createCodexToolExposure } from "./codexToolExposure.js";
import { createCoreReadDb } from "./readDb.js";
import { createReadExecutors } from "./readExecutors.js";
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

describe("get_codex_entry の共有 core", () => {
  it.each(["e-public", "e-release"])(
    "%s の出典付きの詳細は本文の文字だけを返す",
    async (id) => {
      const { ctx, sqlite } = harness();
      const marked = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "記録",
                marks: [
                  { type: "bold" },
                  {
                    type: "authorship",
                    attrs: {
                      source: "ai",
                      model: "MARK_MODEL",
                      chatMessageId: "MARK_CHAT",
                      traceId: "MARK_TRACE",
                      timestamp: "MARK_TS",
                    },
                  },
                ],
              },
            ],
          },
          { type: "paragraph", content: [{ type: "text", text: "続き" }] },
        ],
      });
      sqlite
        .prepare(
          id === "e-release"
            ? "UPDATE codex_phase_detail_overrides SET value = ? WHERE phase_id = 'ph-release'"
            : "UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'",
        )
        .run(marked);
      const result = await getCodexEntry(ctx, { id }, true);
      const { details } = result.content as { details: { value: string }[] };
      expect(details[0]?.value).toBe("記録 続き");
      expect(details[0]?.value).not.toMatch(
        /"(?:type|attrs|content)"|MARK_|data-|chatMessageId|traceId|timestamp|model=|source=/iu,
      );
      expect(result.tokensUsed).toBe(JSON.stringify(result.content).length);
    },
  );

  const before = { type: "text", text: "前" };
  const after = { type: "text", text: "後" };
  const mention = {
    type: "mention",
    attrs: { id: "e-child", label: "ラベル" },
  };
  const ruby = {
    type: "ruby",
    attrs: { base: "親文字", annotation: "おやもじ" },
  };

  it.each([
    ["言及の現在名を残す", "e-public", [before, mention, after], "前 @子 後"],
    ["言及だけでも空にしない", "e-public", [mention], "@子"],
    ["ルビの親文字を残す", "e-public", [before, ruby, after], "前 親文字 後"],
    ["released の言及とルビを残す", "e-release", [mention, ruby], "@子 親文字"],
    [
      "名前が空の言及は id で補わない",
      "e-public",
      [
        before,
        { type: "mention", attrs: { id: "MENTION_ID", label: "" } },
        after,
      ],
      "前 後",
    ],
    [
      "親文字が無いルビは読みで補わない",
      "e-public",
      [before, { type: "ruby", attrs: { annotation: "よみ" } }, after],
      "前 後",
    ],
  ] as const)("詳細で%s", async (_, id, content, expected) => {
    const { ctx, sqlite } = harness();
    const raw = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content }],
    });
    sqlite
      .prepare(
        id === "e-release"
          ? "UPDATE codex_phase_detail_overrides SET value = ? WHERE phase_id = 'ph-release'"
          : "UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'",
      )
      .run(raw);
    const result = await getCodexEntry(ctx, { id });
    expect(result.content).toMatchObject({ details: [{ value: expected }] });
    expect(JSON.stringify(result.content)).not.toContain("MENTION_ID");
  });

  function setMentions(sqlite: DatabaseSync, ...ids: string[]) {
    const content = ids.map((id) => ({
      type: "mention",
      attrs: {
        kind: "codex",
        id,
        label: "旧名",
        summary: "概要",
        details: "詳細",
      },
    }));
    sqlite
      .prepare("UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'")
      .run(JSON.stringify({ type: "doc", content }));
  }

  it("同じ作品の言及をまとめて解決し、渡した名前の版と解除の時期を記録する", async () => {
    const { ctx, sqlite, sent } = harness();
    sqlite.exec(`
      INSERT INTO codex_entries (id, project_id, name, context_mode, version)
        VALUES ('visible', 'p-main', '現在名', 'always', 7),
               ('foreign', 'p-other', '別作品', 'mentioned', 8),
               ('deleted', 'p-main', '削除前', 'mentioned', 9);
      DELETE FROM codex_entries WHERE id = 'deleted';
    `);
    setMentions(
      sqlite,
      "visible",
      "e-release",
      "visible",
      "foreign",
      "deleted",
      "missing",
    );
    const exposure = createCodexToolExposure();
    const result = await getCodexEntry(
      { ...ctx, exposure },
      { id: "e-public" },
      true,
    );
    expect(result.content).toMatchObject({
      details: [{ value: "@現在名 @解除 @現在名" }],
    });
    expect(
      result.sourceBasis?.filter((row) =>
        ["visible", "e-release", "foreign", "deleted", "missing"].includes(
          row.sourceId,
        ),
      ),
    ).toEqual([
      { sourceKind: "codex_entry", sourceId: "visible", version: "7" },
      { sourceKind: "codex_entry", sourceId: "e-release", version: "0" },
    ]);
    expect(exposure.finish()?.exposure).toEqual(
      expect.arrayContaining([
        {
          entryId: "visible",
          entryVersion: 7,
          released: false,
          appliedPhases: [],
        },
        {
          entryId: "e-release",
          entryVersion: 0,
          released: true,
          appliedPhases: [{ phaseId: "ph-release", phaseVersion: 0 }],
        },
      ]),
    );
    expect(
      sent.filter(({ params }) => (params as unknown[]).includes("visible")),
    ).toHaveLength(2);
    sqlite.exec(
      "UPDATE codex_entries SET name = '新名', version = 10 WHERE id = 'visible'",
    );
    const renamed = await getCodexEntry(ctx, { id: "e-public" });
    expect(renamed.content).toMatchObject({
      details: [{ value: "@新名 @解除 @新名" }],
    });
  });

  it.each([
    ["基本設定で非公開", "e-hidden", "n-s2", ""],
    ["公開する時期の前", "e-release", "n-s1", ""],
    ["現在の場面で言及を抑制", "target", "n-s2", "@登場人物"],
    ["抑制する時期の前", "target", "n-s1", "@登場人物"],
  ])(
    "言及の可否を現在の場面で判定する（%s）",
    async (_, id, scene, expected) => {
      const { ctx, sqlite } = harness({ scenes: [scene] });
      sqlite.exec(`
      INSERT INTO codex_entries (id, project_id, name, context_mode, version)
        VALUES ('target', 'p-main', '登場人物', 'mentioned', 1);
      INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override, version)
        VALUES ('suppress', 'target', 'n-s2', 'suppress', 1);
    `);
      setMentions(sqlite, id);
      const exposure = createCodexToolExposure();
      const result = await getCodexEntry(
        { ...ctx, exposure },
        { id: "e-public" },
        true,
      );
      expect(result.content).toMatchObject({ details: [{ value: expected }] });
      expect(result.sourceBasis?.some((row) => row.sourceId === id)).toBe(
        !!expected,
      );
      expect(
        exposure.finish()?.exposure.some((row) => row.entryId === id),
      ).toBe(!!expected);
    },
  );

  it.each([
    ["suppress", "@抑制"],
    ["e-child", "@子"],
    ["e-release", "@解除"],
    ["e-hidden", ""],
    ["unknown", ""],
    ["unknown-phase", ""],
    ["deleted", ""],
    ["foreign", ""],
  ])("項目の読み取りと名前の可否が一致する（%s）", async (id, expected) => {
    const { ctx, sqlite } = harness();
    sqlite.exec(`
      INSERT INTO codex_entries (id, project_id, type, name, context_mode, version) VALUES
        ('suppress', 'p-main', 'character', '抑制', 'suppress', 1),
        ('unknown', 'p-main', 'character', '不明', 'unknown', 1),
        ('unknown-phase', 'p-main', 'character', '判定不能', 'always', 1),
        ('deleted', 'p-main', 'character', '削除前', 'mentioned', 1),
        ('foreign', 'p-other', 'character', '他作品', 'always', 1);
      DELETE FROM codex_entries WHERE id = 'deleted';
      INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override, version)
        VALUES ('ph-unknown', 'unknown-phase', 'n-s2', 'unknown', 1);
      UPDATE codex_entry_phases SET summary_override = '時期の概要', content_override = '時期の本文'
        WHERE id = 'ph-child-hide';
      INSERT INTO codex_phase_detail_overrides VALUES ('ph-child-hide', 'd-age', '時期の詳細');
    `);
    setMentions(sqlite, id);
    const entry = await getCodexEntry(ctx, { id });
    const parent = await getCodexEntry(ctx, { id: "e-public" });
    expect(entry.content !== null).toBe(!!expected);
    expect(parent.content).toMatchObject({ details: [{ value: expected }] });
    if (id === "e-child") {
      expect(entry.content).toMatchObject({
        name: "子",
        summary: "子要約",
        body: "子本文",
        details: [{ value: null }],
      });
      expect(JSON.stringify([entry, parent])).not.toContain("時期の");
    }
  });

  it("時期で公開された詳細の言及だけを読み、基本値と対象外の詳細は読まない", async () => {
    const { ctx, sqlite, sent } = harness();
    const base = JSON.stringify({
      type: "doc",
      content: [{ type: "mention", attrs: { id: "base-only" } }],
    });
    sqlite
      .prepare(
        "UPDATE codex_detail_values SET value = ? WHERE id = 'v-release-base'",
      )
      .run(base);
    sqlite
      .prepare(
        "INSERT INTO codex_phase_detail_overrides VALUES ('ph-release', 'd-private', ?)",
      )
      .run(base);
    sqlite
      .prepare(
        "UPDATE codex_phase_detail_overrides SET value = ? WHERE definition_id = 'd-age'",
      )
      .run(
        JSON.stringify({
          type: "doc",
          content: [{ type: "mention", attrs: { id: "e-public" } }],
        }),
      );
    const result = await getCodexEntry(ctx, { id: "e-release" }, true);
    expect(result.content).toMatchObject({ details: [{ value: "@親" }] });
    expect(
      sent.some(({ params }) => (params as unknown[]).includes("base-only")),
    ).toBe(false);
  });

  const nonArrayDoc =
    '{"type":"doc","content":{"type":"paragraph","content":[{"type":"text","text":"本文"}]}}';
  const named = {
    type: "mention",
    attrs: {
      id: "ID1",
      label: "L",
      kind: "項目の種類",
      summary: "項目の概要",
      details: [{ value: "項目の詳細" }],
    },
  };
  it.each([
    [
      "配列でない content の言及を生の JSON で返さない",
      '{"type":"doc","content":[null,{"type":"paragraph","content":{"type":"mention","attrs":{"id":"ID1","label":"L"}}}]}',
      "",
    ],
    ["配列でない content の本文を元の値に残す", nonArrayDoc, nonArrayDoc],
    [
      "単独サロゲートを含む文字と言及の現在名を残す",
      String.raw`{"type":"doc","content":[{"type":"text","text":"a\ud800b"},{"type":"mention","attrs":{"id":"e-release","label":"L"}}]}`,
      "a\ud800b @解除",
    ],
    [
      "項目以外の言及は渡さない",
      JSON.stringify({ type: "doc", content: [named] }),
      "",
    ],
    [
      "壊れた doc でも非公開や未解決の言及は渡さない",
      JSON.stringify({
        type: "doc",
        content: [
          null,
          named,
          {
            type: "mention",
            attrs: { id: "e-hidden", label: "旧名" },
            text: "秘密",
            content: [before],
          },
          { type: "mention", attrs: { label: "識別子なし" } },
        ],
      }),
      "",
    ],
    ["ルートのない言及は返さない", JSON.stringify([named]), ""],
    [
      "文書の種類が欠けても言及は返さない",
      JSON.stringify({ content: [named] }),
      "",
    ],
    [
      "途中で切れた言及を生の JSON で返さない",
      `{"type":"doc","content":[${JSON.stringify(named)}`,
      "",
    ],
    [
      "属性内だけにある言及を生の JSON で返さない",
      JSON.stringify({
        type: "doc",
        attrs: { ref: named },
        content: [null, before],
      }),
      "前",
    ],
    [
      "深い配列外のルビを生の JSON で返さない",
      `{"type":"doc","content":[null,${'{"content":'.repeat(10000)}${JSON.stringify(ruby)}${"}".repeat(10000)}]}`,
      "",
    ],
  ])("詳細で%s", async (_, raw, expected) => {
    const { ctx, sqlite } = harness();
    sqlite
      .prepare("UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'")
      .run(raw);
    const result = await getCodexEntry(ctx, { id: "e-public" });
    expect(result.content).toMatchObject({ details: [{ value: expected }] });
    expect(JSON.stringify(result.content)).not.toMatch(
      /ID1|項目の種類|項目の概要|項目の詳細/,
    );
  });

  it("詳細の属性や子が壊れていても id や属性内の文字を出さず、他の詳細を残す", async () => {
    const { ctx, sqlite } = harness();
    sqlite.exec(`
      UPDATE codex_detail_definitions SET include_in_context = 1 WHERE id = 'd-private';
      INSERT INTO codex_detail_values (id, entry_id, definition_id, value, version)
        VALUES ('v-note', 'e-public', 'd-private', '別の詳細', 0);
    `);
    const raw = JSON.stringify({
      type: "doc",
      attrs: { content: [mention] },
      marks: [ruby],
      content: [
        before,
        { type: "mention", attrs: { id: "MENTION_ID" } },
        { type: "mention", attrs: "MENTION_ID" },
        { type: "mention", attrs: { label: null } },
        { type: "mention", attrs: { label: 42 } },
        { type: "ruby", attrs: { base: null } },
        { type: "ruby", attrs: { base: "" } },
        { type: "ruby", attrs: { base: 42 } },
        { type: "paragraph", content: mention },
        null,
        after,
      ],
    });
    sqlite
      .prepare("UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'")
      .run(raw);
    const result = await getCodexEntry(ctx, { id: "e-public" });
    expect(result.content).toMatchObject({
      details: [{ value: "前 後" }, { value: "別の詳細" }],
    });
    expect(JSON.stringify(result.content)).not.toContain("MENTION_ID");
  });

  it("深い詳細でも言及を抽出し、生の doc に戻さない", async () => {
    const { ctx, sqlite } = harness();
    const depth = 10000;
    const raw = `{"type":"doc","content":[${'{"content":['.repeat(depth)}${JSON.stringify(mention)}${"]}".repeat(depth)}]}`;
    sqlite
      .prepare("UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'")
      .run(raw);
    const result = await getCodexEntry(ctx, { id: "e-public" });
    expect(JSON.stringify(result.content).includes("MENTION_ID")).toBe(false);
    expect(result.content).toMatchObject({ details: [{ value: "@子" }] });
  });

  it("詳細は空の doc を空にし、平文はそのまま返す", async () => {
    const { ctx, sqlite } = harness();
    const update = sqlite.prepare(
      "UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'",
    );
    for (const raw of [
      "18",
      "true",
      "null",
      '{"a":1}',
      "{}",
      "[1]",
      " 選択肢 ",
      "<前> mention の説明 ",
      "<pre2>後</pre2>",
      " <p>前</p>",
      "[メモ] mention の説明 ",
      "{メモ} mention と \\u0061",
      '{"type":"doc",',
      '{"type":"doc","content":[null]}',
      String.raw`{"type":"doc","text":"\ud800"}`,
    ]) {
      update.run(raw);
      const result = await getCodexEntry(ctx, { id: "e-public" });
      expect(result.content).toMatchObject({ details: [{ value: raw }] });
    }
    update.run(document("🚀"));
    const paired = await getCodexEntry(ctx, { id: "e-public" });
    expect(paired.content).toMatchObject({ details: [{ value: "🚀" }] });
    update.run(' {"type":"doc","content":[]} ');
    const empty = await getCodexEntry(ctx, { id: "e-public" });
    expect(empty.content).toMatchObject({ details: [{ value: "" }] });
  });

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

describe("項目の本文（基点の content）は読める文字だけを返す", () => {
  const bodyOf = async (raw: string) => {
    const { ctx, sqlite } = harness();
    sqlite
      .prepare("UPDATE codex_entries SET content = ? WHERE id = 'e-public'")
      .run(raw);
    const result = await getCodexEntry(ctx, { id: "e-public" });
    return result.content as { body: string };
  };

  it.each([
    [
      "単独サロゲートを含む文字を残し、属性を出さない",
      String.raw`{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a\ud800b","marks":[{"type":"authorship","attrs":{"model":"MARK_MODEL"}}]}]}]}`,
      "a\ud800b",
    ],
    [
      "null の子を飛ばし、残りの本文を返す",
      '{"type":"doc","content":[null,{"type":"paragraph","content":[{"type":"text","text":"後","marks":[{"type":"bold"}]}]}]}',
      "後",
    ],
    [
      "配列でない content の節を飛ばし、残りの本文を返す",
      '{"type":"doc","content":[{"type":"paragraph","content":{"type":"text","text":"見えない"}},{"type":"paragraph","content":[{"type":"text","text":"後"}]}]}',
      "後",
    ],
  ])("%s", async (_, raw, expected) => {
    const { body } = await bodyOf(raw);
    expect(body).toBe(expected);
    expect(body).not.toMatch(/MARK_MODEL|"type"|attrs|marks/u);
  });

  it.each([
    ["壊れた doc は空", '{"type":"doc",'],
    ["途中で切れた doc は空", '{"type":"doc","content":['],
    [
      "\\u で書かれた壊れた doc の形も空",
      String.raw`{"t\u0079pe":"doc","content":[`,
    ],
  ])("%s", async (_, raw) => {
    expect((await bodyOf(raw)).body).toBe("");
  });

  it.each([
    ["[メモ] mention の説明 ", "[メモ] mention の説明 "],
    [
      String.raw`{メモ} mention と \u0061`,
      String.raw`{メモ} mention と \u0061`,
    ],
    ["{hello", "{hello"],
    ["{{x}}", "{{x}}"],
  ])("散文の本文 %s は今の結果のまま", async (raw, expected) => {
    expect((await bodyOf(raw)).body).toBe(expected);
  });

  it.each([
    ['{"a":1}'],
    ["[1]"],
    ['{"type":"paragraph"}'],
    ['{"type":"paragraph","content":[{"type":"text","text":"字"}]}'],
    ['[{"type":"mention","attrs":{"id":"MARK_HIDDEN","label":"旧名"}}]'],
    ['{"type":"mention","attrs":{"id":"MARK_HIDDEN"}'],
  ])(
    "文書でない JSON の本文 %s は空（MCP の entry_text と同じ）",
    async (raw) => {
      expect((await bodyOf(raw)).body).toBe("");
    },
  );

  it("同じ壊れた値でも、本文は空で詳細値は従来どおり", async () => {
    const { ctx, sqlite } = harness();
    const raw = '{"type":"doc",';
    sqlite
      .prepare("UPDATE codex_entries SET content = ? WHERE id = 'e-public'")
      .run(raw);
    sqlite
      .prepare("UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'")
      .run(raw);
    const result = await getCodexEntry(ctx, { id: "e-public" });
    expect(result.content).toMatchObject({
      body: "",
      details: [{ value: raw }],
    });
  });

  it("飛ばした節の後の言及は今の名前で残す", async () => {
    const raw =
      '{"type":"doc","content":[null,{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"e-child","label":"旧"}},{"type":"text","text":"後"}]}]}';
    expect((await bodyOf(raw)).body).toBe("@子 後");
  });

  it("解除の上書きがある本文は、詳細値と同じ読みのまま", async () => {
    const { ctx, sqlite } = harness();
    const raw =
      '{"type":"doc","content":[null,{"type":"paragraph","content":[{"type":"text","text":"後"}]}]}';
    sqlite
      .prepare(
        "UPDATE codex_entry_phases SET content_override = ? WHERE id = 'ph-release'",
      )
      .run(raw);
    sqlite
      .prepare(
        "UPDATE codex_phase_detail_overrides SET value = ? WHERE phase_id = 'ph-release'",
      )
      .run(raw);
    const result = await getCodexEntry(ctx, { id: "e-release" });
    expect(result.content).toMatchObject({ body: raw });
  });

  it("解除の上書きが無い本文は、基点の本文として読む", async () => {
    const { ctx, sqlite } = harness();
    const update = sqlite.prepare(
      "UPDATE codex_entries SET content = ? WHERE id = 'e-release'",
    );
    update.run(
      '{"type":"doc","content":[null,{"type":"paragraph","content":[{"type":"text","text":"後"}]}]}',
    );
    const readable = await getCodexEntry(ctx, { id: "e-release" });
    expect(readable.content).toMatchObject({ body: "後" });
    update.run('{"type":"doc",');
    const broken = await getCodexEntry(ctx, { id: "e-release" });
    expect(broken.content).toMatchObject({ body: "" });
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
        [{ id: "d", name: "詳細", includeInContext: 1, version: 0 }],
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

describe("場面の言及は今の題を渡し、AI に出さない節点は空にする", () => {
  function sceneHarness() {
    const h = harness();
    h.sqlite.exec(`
      create table tree_nodes (
        id text primary key, project_id text, node_type text, title text,
        context_mode text, archived_at text, version integer
      );
      insert into tree_nodes
        (id, project_id, node_type, title, context_mode, archived_at, version)
        values
          ('s-now', 'p-main', 'scene', '今の題', null, null, 3),
          ('n-visible', 'p-main', 'note', '見せるノート', 'mentioned', null, 4),
          ('n-unset', 'p-main', 'note', '未設定のノート', null, null, 10),
          ('n-hidden', 'p-main', 'note', '秘密のノート', 'hidden', null, 5),
          ('s-archived', 'p-main', 'scene', '削除した題', null, '${T}', 6),
          ('s-foreign', 'p-other', 'scene', '別作品の題', null, null, 7),
          ('s-blank', 'p-main', 'scene', '', null, null, 8),
          ('c-folder', 'p-main', 'folder', '章の題', null, null, 9);
    `);
    return h;
  }

  it.each(["人", "登場人物"])(
    "断片の抜粋は回の場面で言及を解決する（%s）",
    async (query) => {
      const { ctx, sqlite } = sceneHarness();
      sqlite.exec(`
      CREATE TABLE snippets (id text, project_id text, title text, tags_cache text, content text);
      INSERT INTO snippets VALUES ('sn', 'p-main', '登場人物', null,
        '<p>前<span class="mention" data-entry-id="e-release">@旧名</span><span data-type="mention" data-id="s-now" data-kind="scene">旧題</span><span data-entry-id="n-hidden" data-kind="scene">旧</span><span data-entry-id="e-hidden">旧</span>後</p>');
    `);
      const executors = createReadExecutors(
        {
          ...ctx,
          body: {
            barrier: "none",
            readSceneBody: async () => "",
            readSceneBodies: async () => new Map(),
          },
          native: {
            fts: async () => [{ sourceType: "snippet", id: "sn" }],
            foreshadowOpen: async () => ({ foreshadows: [], setups: [] }),
            foreshadowListWithLabels: async () => ({
              foreshadows: [],
              setups: [],
            }),
          },
        },
        ctx,
      );
      const result = await executors.search_snippets({ query });
      expect(result.content).toMatchObject([{ preview: "前@解除@今の題後" }]);
    },
  );

  function setSceneDetail(sqlite: DatabaseSync, ids: readonly string[]) {
    const content = ids.map((id) => ({
      type: "mention",
      attrs: { kind: "scene", id, label: "旧題" },
    }));
    sqlite
      .prepare("UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'")
      .run(
        JSON.stringify({
          type: "doc",
          content: [{ type: "paragraph", content }],
        }),
      );
  }

  it.each([
    ["場面の今の題を渡す", ["s-now"], "@今の題"],
    ["AI に見せるノートは今の題を渡す", ["n-visible"], "@見せるノート"],
    [
      "種類が未設定のノートは mentioned として渡す",
      ["n-unset"],
      "@未設定のノート",
    ],
    ["AI から除外したノートは空", ["n-hidden"], ""],
    ["削除した場面は空", ["s-archived"], ""],
    ["別の作品の場面は空", ["s-foreign"], ""],
    ["題が空の場面は空", ["s-blank"], ""],
    ["章（folder）の id は場面として渡さない", ["c-folder"], ""],
    ["項目の id を場面として渡しても項目の名前を流用しない", ["e-public"], ""],
    ["解決できない id は空", ["missing"], ""],
    [
      "除外したノートは、ほかの場面の言及と並んでも題を出さない",
      ["s-now", "n-hidden"],
      "@今の題",
    ],
  ] as const)("詳細で%s", async (_, ids, expected) => {
    const { ctx, sqlite } = sceneHarness();
    setSceneDetail(sqlite, ids);
    const result = await getCodexEntry(ctx, { id: "e-public" });
    expect(result.content).toMatchObject({ details: [{ value: expected }] });
  });

  it.each(["e-public", "e-release"])(
    "%s の本文と詳細で保存 HTML の言及を読む",
    async (id) => {
      const { ctx, sqlite } = sceneHarness();
      const html =
        '<p>　前<span class="mention" data-entry-id="e-child">@旧名</span>' +
        '<span data-type="mention" data-id="s-now" data-kind="scene">@旧題</span>' +
        '<span class="mention" data-entry-id="n-hidden" data-kind="scene">@旧ノート</span>後</p>';
      const released = id === "e-release";
      sqlite
        .prepare(
          released
            ? "UPDATE codex_entry_phases SET content_override = ? WHERE id = 'ph-release'"
            : "UPDATE codex_entries SET content = ? WHERE id = 'e-public'",
        )
        .run(html);
      sqlite
        .prepare(
          released
            ? "UPDATE codex_phase_detail_overrides SET value = ? WHERE phase_id = 'ph-release'"
            : "UPDATE codex_detail_values SET value = ? WHERE id = 'v-public'",
        )
        .run(html);
      const result = await getCodexEntry(ctx, { id }, true);
      const expected = "　前@子@今の題後";
      expect(result.content).toMatchObject({
        body: expected,
        details: [{ value: expected }],
      });
      expect(
        result.sourceBasis?.filter((row) => row.sourceKind === "tree_node"),
      ).toEqual([{ sourceKind: "tree_node", sourceId: "s-now", version: "3" }]);
    },
  );

  it("渡した場面の題は tree_node の版として基点に残し、除外したノートは残さない", async () => {
    const { ctx, sqlite } = sceneHarness();
    setSceneDetail(sqlite, ["s-now", "n-hidden"]);
    const result = await getCodexEntry(ctx, { id: "e-public" }, true);
    expect(result.sourceBasis).toEqual(
      expect.arrayContaining([
        { sourceKind: "tree_node", sourceId: "s-now", version: "3" },
      ]),
    );
    expect(JSON.stringify(result.sourceBasis)).not.toContain("n-hidden");
  });
});
