import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  judgeResume,
  type ResumeExposure,
  type ResumeExposureItem,
  type ResumeJudgeEntry,
  type ResumeJudgeNow,
} from "../shared/agentRunResumeJudge.js";
import { buildReadInputs } from "../shared/readDomain/core/readInputs.js";
import { agentAuthorityRequestId } from "./agentAuthorityRequestId.js";
import { ReadFailure } from "./agentRunInterrupted.js";
import { readResumeCurrent } from "./agentRunResumeNow.js";

type Input = Parameters<typeof readResumeCurrent>[1];
type Phase = ResumeJudgeNow["phases"][number];
const projectId = "own-project";
const identity = { senderId: 7, workspaceBindingToken: "binding" };

const item = (entryId: string): ResumeExposureItem => ({
  source: "tool",
  toolCallId: "call-1",
  entryId,
  entryVersion: 1,
  appliedPhases: [],
  released: false,
});
const exposure = (
  items: readonly ResumeExposureItem[] = [item("entry")],
): ResumeExposure => ({
  anchorSceneId: "start",
  complete: true,
  items,
});
const base: ResumeJudgeEntry = {
  id: "entry",
  version: 1,
  contextMode: "always",
  summary: "基本の要約",
  content: "基本の本文",
};
const hidden = { ...base, contextMode: "hidden", version: 2 };
const phase = (overrides: Partial<Phase> = {}): Phase => ({
  id: "p1",
  entryId: base.id,
  anchorNodeId: "before",
  version: 1,
  contextModeOverride: "always",
  summaryOverride: "段階の要約",
  contentOverride: "段階の本文",
  label: "段階の名前",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
});
const released: ResumeExposureItem = {
  ...item("entry"),
  entryVersion: 2,
  released: true,
  appliedPhases: [{ phaseId: "p1", phaseVersion: 1 }],
};
const treeRows = [
  { id: "unscheduled", sortOrder: "a0", storyTimeOrder: null },
  { id: "before", sortOrder: "a1", storyTimeOrder: "a2" },
  { id: "start", sortOrder: "a2", storyTimeOrder: "a1" },
].map((row) => ({
  ...row,
  parentId: null,
  nodeType: "scene",
  archivedAt: null,
}));
const readingInputs = buildReadInputs({
  projectId,
  treeRows,
  project: { phaseResolutionMode: "reading" },
  currentSceneId: "start",
});
const now = (overrides: Partial<ResumeJudgeNow> = {}): ResumeJudgeNow => ({
  entries: [base],
  phases: [],
  sceneTimeIndex: readingInputs.sceneTimeIndex,
  resolutionMode: readingInputs.resolutionMode,
  ...overrides,
});

function entryRow(entry: ResumeJudgeEntry) {
  return {
    id: entry.id,
    version: entry.version,
    context_mode: entry.contextMode,
    summary_present: entry.summary === null ? null : "",
  };
}
function phaseRow(value: Phase) {
  return {
    id: value.id,
    entry_id: value.entryId,
    anchor_node_id: value.anchorNodeId,
    version: value.version,
    context_mode_override: value.contextModeOverride,
    created_at: value.createdAt,
    summary_override_present: value.summaryOverride === null ? null : "",
    content_override_present: value.contentOverride === null ? null : "",
  };
}
const sceneRows = treeRows.map((row) => ({
  id: row.id,
  parent_id: row.parentId,
  node_type: row.nodeType,
  sort_order: row.sortOrder,
  story_time_order: row.storyTimeOrder,
}));

type RowsForSql = (sql: string, params: unknown[]) => unknown;

function fixture(rowsForSql: RowsForSql) {
  let inRead = false;
  const dbExecute = vi.fn(
    async (
      sql: string,
      params: unknown[],
      mode: "get" | "all",
      caller: string,
    ) => {
      expect(inRead).toBe(true);
      expect(mode).toBe("all");
      expect(caller).toBe(JSON.stringify(identity));
      return { rows: rowsForSql(sql.replace(/\s+/g, " "), params) };
    },
  );
  const onRead = vi.fn<() => void>();
  const read = async <T>(start: () => Promise<T>): Promise<T> => {
    onRead();
    inRead = true;
    try {
      return await start();
    } finally {
      inRead = false;
    }
  };
  return {
    dbExecute,
    onRead,
    run: (input: Partial<Input> = {}) =>
      readResumeCurrent(
        { identity, read, dbExecute },
        { projectId, exposure: exposure(), basis: [], ...input },
      ),
  };
}

describe("readResumeCurrent", () => {
  it("同じ ID の項目と場面を分け、同じ回の確定した受領の版を使う", async () => {
    const ledger = [
      "update_codex_entry",
      "update_codex_entry",
      "apply_ai_tree_plan",
    ].map((name, i) => ({
      name,
      executionId: `response-${i}`,
      toolCallId: "write",
      canonicalArgs: { id: "entry" },
      argsDigest: "digest",
      chatMessageId: "assistant",
      model: "model",
      mainOwnedProvenanceId: `grant-${i}`,
      capabilityState: "consumed",
      executionState: "committed",
    }));
    const receipts = ledger
      .map((row, i) => {
        const request = agentAuthorityRequestId({
          ...row,
          projectId,
          toolName: row.name,
        });
        const tree = row.name === "apply_ai_tree_plan";
        return {
          request_id: request,
          domain: tree ? "ai_tree_plan_apply" : "agent_codex_update",
          provenance: row.mainOwnedProvenanceId,
          tombstone_json: JSON.stringify({
            undoJournalId: request,
            changeEventUid: request,
            ...(tree
              ? { versions: [{ id: "entry", version: 7 }] }
              : { entityId: "entry", version: i + 2 }),
          }),
        };
      })
      .reverse();
    const f = fixture((sql) => {
      if (sql.includes("FROM agent_runs"))
        return [{ tool_call_ledger: JSON.stringify(ledger) }];
      if (sql.includes("FROM idempotency_requests")) return receipts;
      if (sql.includes("FROM codex_entries"))
        return [entryRow({ ...base, version: 3 })];
      if (sql.includes("SELECT id, version FROM tree_nodes"))
        return [{ id: "entry", version: 7 }];
      return [];
    });
    const read = () =>
      f.run({
        runId: "run",
        basis: [{ sourceKind: "tree_node", sourceId: "entry" }],
      });
    expect(await read()).toMatchObject({
      kind: "ok",
      committed: new Map([
        ["codex_entry:entry", new Set([2, 3])],
        ["tree_node:entry", new Set([7])],
      ]),
    });
    receipts[1].provenance = "other";
    expect(await read()).toEqual({ kind: "unverifiable" });
  });

  it("SELECT の全列・project 条件・束縛済み ID と現在の版を照合する", async () => {
    const basis = [
      { sourceKind: "codex_entry", sourceId: "entry" },
      { sourceKind: "codex_entry", sourceId: "basis-only" },
      { sourceKind: "codex_entry", sourceId: "missing-entry" },
      { sourceKind: "tree_node", sourceId: "start" },
      { sourceKind: "tree_node", sourceId: "missing-scene" },
      { sourceKind: "codex_detail_definition", sourceId: "def" },
      { sourceKind: "codex_detail_definition", sourceId: "missing-def" },
      { sourceKind: "codex_detail_value", sourceId: "detail" },
      { sourceKind: "codex_detail_value", sourceId: "missing-detail" },
    ].map((entry) => Object.freeze(entry));
    const input = Object.freeze({
      projectId,
      exposure: Object.freeze(
        exposure(Object.freeze([Object.freeze(item("entry"))])),
      ),
      basis: Object.freeze(basis),
    });
    const before = structuredClone(input);
    const statements = [
      {
        sql: "SELECT id, version, context_mode, CASE WHEN summary IS NULL THEN NULL ELSE '' END AS summary_present FROM codex_entries WHERE project_id = ? AND id IN (?, ?, ?)",
        params: [projectId, "entry", "basis-only", "missing-entry"],
        rows: [
          entryRow(base),
          entryRow({ ...hidden, id: "basis-only", version: 3 }),
        ],
      },
      {
        sql: "SELECT id, entry_id, anchor_node_id, version, context_mode_override, created_at, CASE WHEN summary_override IS NULL THEN NULL ELSE '' END AS summary_override_present, CASE WHEN content_override IS NULL THEN NULL ELSE '' END AS content_override_present FROM codex_entry_phases WHERE entry_id IN (?)",
        params: ["entry"],
        rows: [phaseRow(phase())],
      },
      {
        sql: "SELECT id, parent_id, node_type, sort_order, story_time_order FROM tree_nodes WHERE project_id = ? AND archived_at IS NULL",
        params: [projectId],
        rows: sceneRows,
      },
      {
        sql: "SELECT phase_resolution_mode FROM projects WHERE id = ?",
        params: [projectId],
        rows: [{ phase_resolution_mode: "reading" }],
      },
      {
        sql: "SELECT id, version FROM tree_nodes WHERE project_id = ? AND archived_at IS NULL AND id IN (?, ?)",
        params: [projectId, "start", "missing-scene"],
        rows: [{ id: "start", version: 0 }],
      },
      {
        sql: "SELECT id, version FROM codex_detail_definitions WHERE project_id = ? AND include_in_context = 1 AND id IN (?, ?)",
        params: [projectId, "def", "missing-def"],
        rows: [{ id: "def", version: 8 }],
      },
      {
        sql: "SELECT v.id, v.version FROM codex_detail_values v JOIN codex_entries e ON e.id = v.entry_id JOIN codex_detail_definitions d ON d.id = v.definition_id AND d.project_id = e.project_id WHERE e.project_id = ? AND d.include_in_context = 1 AND v.id IN (?, ?)",
        params: [projectId, "detail", "missing-detail"],
        rows: [{ id: "detail", version: 9 }],
      },
    ];
    const f = fixture((sql) =>
      sql.includes("FROM trash_items")
        ? []
        : statements.find((statement) => statement.sql === sql)?.rows,
    );
    const result = await f.run(input);
    const calls = f.dbExecute.mock.calls.map(([sql, params]) => ({
      sql: sql.replace(/\s+/g, " "),
      params,
    }));
    const expected = statements.map(({ sql, params }) => ({ sql, params }));
    expected.splice(1, 0, {
      sql: expect.stringContaining("FROM trash_items"),
      params: [projectId, "missing-entry"],
    });
    expect(calls).toEqual(expected);
    expect(f.onRead).toHaveBeenCalledTimes(calls.length);
    expect(result).toEqual({
      kind: "ok",
      missingWithoutRecord: new Set(["missing-entry"]),
      now: now({
        trashedHiddenEntryIds: new Set(),
        entries: [{ ...base, content: "", summary: "" }],
        phases: [
          phase({
            label: "",
            updatedAt: "",
            summaryOverride: "",
            contentOverride: "",
          }),
        ],
      }),
      current: new Map([
        ["codex_entry:entry", "1"],
        ["codex_entry:basis-only", "3"],
        ["codex_entry:missing-entry", null],
        ["tree_node:start", "0"],
        ["tree_node:missing-scene", null],
        ["codex_detail_definition:def", "8"],
        ["codex_detail_definition:missing-def", null],
        ["codex_detail_value:detail", "9"],
        ["codex_detail_value:missing-detail", null],
      ]),
    });
    expect(input).toEqual(before);
  });

  it("露出項目・Phase・basis の IN を 500 ID ごとに分け、重複を除く", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `entry-${i}`);
    const f = fixture((sql, params) =>
      sql.includes("FROM codex_entries WHERE")
        ? params.slice(1).map((id) => entryRow({ ...base, id: String(id) }))
        : [],
    );
    const result = await f.run({
      exposure: exposure(
        [...ids, ...Array<string>(4096).fill(ids[0]!)].map(item),
      ),
      basis: [...ids, ...Array<string>(4096).fill(ids[0]!)].map((sourceId) => ({
        sourceKind: "tree_node",
        sourceId,
      })),
    });
    expect(result.kind).toBe("ok");
    for (const { table, prefix } of [
      { table: "codex_entries", prefix: [projectId] },
      { table: "codex_entry_phases", prefix: [] },
      { table: "tree_nodes", prefix: [projectId] },
    ]) {
      const calls = f.dbExecute.mock.calls.filter(
        ([sql]) =>
          sql.replace(/\s+/g, " ").includes(`FROM ${table} `) &&
          sql.includes(" IN "),
      );
      expect(calls.map(([, params]) => params)).toEqual([
        [...prefix, ...ids.slice(0, 500)],
        [...prefix, ...ids.slice(500)],
      ]);
      expect(
        calls.map(
          ([sql]) => sql.slice(sql.lastIndexOf(" IN ")).match(/\?/g)?.length,
        ),
      ).toEqual([500, 1]);
    }
  });

  it.each(["上限超過", "読み失敗"])(
    "注入の欄の定義が検証できないときは続けない：%s",
    async (reason) => {
      const f = fixture((sql) => {
        if (sql.includes("codex_detail_definitions")) {
          if (reason === "読み失敗") throw new Error("read failure");
          return Array.from({ length: 4097 }, (_, i) => ({ id: `def-${i}` }));
        }
        if (sql.includes("FROM codex_entries")) return [entryRow(base)];
        return [];
      });
      expect(
        await f.run({
          exposure: exposure([
            {
              source: "injection",
              entryId: base.id,
              entryVersion: 1,
              appliedPhases: [],
              released: false,
            },
          ]),
        }),
      ).toEqual({ kind: "unverifiable" });
    },
  );

  it.each([
    ["異なり 4097 件", 4096, false, "unverifiable"],
    ["異なり 4096 件", 4095, false, "ok"],
    ["同じ定義を含む異なり 4096 件", 4095, true, "ok"],
  ] as const)(
    "claim と送信で根拠と注入の定義を合わせて数える：%s",
    async (_, count, overlap, expected) => {
      const definition = {
        sourceKind: "codex_detail_definition",
        sourceId: "0",
      };
      const basis = Array.from({ length: count }, (_, i) => ({
        sourceKind: "codex_detail_value",
        sourceId: String(i),
      }));
      if (overlap) basis.push(definition);
      const injection = exposure([
        {
          source: "injection",
          entryId: base.id,
          entryVersion: 1,
          appliedPhases: [],
          released: false,
        },
      ]);
      const f = fixture((sql) => {
        if (sql.includes("FROM codex_entries")) return [entryRow(base)];
        if (sql.includes("SELECT DISTINCT d.id"))
          return [{ id: definition.sourceId }];
        return [];
      });
      const claim = await f.run({ basis, exposure: injection });
      const send = await f.run({
        runId: "run",
        basis: [...basis, definition],
        exposure: injection,
      });
      expect([claim.kind, send.kind]).toEqual([expected, expected]);
      if (claim.kind === "ok") expect(claim.current.size).toBe(basis.length);
    },
  );

  it.each(["exposure", "basis"] as const)(
    "%s の異なり数が 4097 なら読み始めない",
    async (field) => {
      const ids = Array.from({ length: 4097 }, (_, i) => `id-${i}`);
      const f = fixture(() => []);
      const input =
        field === "exposure"
          ? { exposure: exposure(ids.map(item)) }
          : {
              exposure: exposure([]),
              basis: ids.map((sourceId) => ({
                sourceKind: "tree_node",
                sourceId,
              })),
            };
      expect(await f.run(input)).toEqual({ kind: "unverifiable" });
      expect(f.onRead).not.toHaveBeenCalled();
      expect(f.dbExecute).not.toHaveBeenCalled();
    },
  );

  it("未知の basis 種別は読み始めない", async () => {
    const f = fixture(() => []);
    expect(
      await f.run({ basis: [{ sourceKind: "toString", sourceId: "entry" }] }),
    ).toEqual({ kind: "unverifiable" });
    expect(f.dbExecute).not.toHaveBeenCalled();
  });

  it("project 条件で露出項目が見つからない場合は entries に入れず、その項目の Phase を読まない", async () => {
    const f = fixture(() => []);
    const result = await f.run({ exposure: exposure([item("foreign-entry")]) });
    expect(result).toMatchObject({
      kind: "ok",
      now: { entries: [], phases: [], trashedHiddenEntryIds: new Set() },
    });
    // 別 project の ID で Phase を引かない（project 条件で読めた項目の ID だけから引く）。
    expect(
      f.dbExecute.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => sql.includes("codex_entry_phases")),
    ).toEqual([]);
    const trashCalls = f.dbExecute.mock.calls.filter(([sql]) =>
      sql.includes("trash_items"),
    );
    expect(trashCalls).toHaveLength(1);
    const [sql, params] = trashCalls[0]!;
    expect(sql.replace(/\s+/g, " ")).toContain(
      "WHERE project_id = ? AND sub_kind = 'codex-entry'",
    );
    expect(sql).not.toMatch(
      /\b(?:preview_text|preview_meta|SELECT\s+payload)\b/i,
    );
    expect(params).toEqual([projectId, "foreign-entry"]);
    // 消えた項目の tool 結果は judgeResume が外す（止めない）。
    if (result.kind === "ok")
      expect(
        judgeResume(exposure([item("foreign-entry")]), result.now),
      ).toEqual({ kind: "strip", toolCallIds: ["call-1"] });
  });

  it.each([
    ["event なし", null, "2026-12-01T00:00:00Z", false],
    ["作り直し", "entry.create", "2026-12-01T00:00:00Z", false],
    ["更新", "entry.update", "2026-12-01T00:00:00Z", false],
    ["復元", "entry.restore", "2026-12-01T00:00:00Z", false],
    ["改名", "codex.renamePropagate", "2026-12-01T00:00:00Z", false],
    ["ゴミ箱から復元", "trash.restore", "2026-12-01T00:00:00Z", false],
    [
      "スナップショット復元",
      "project.snapshot.restore",
      "2026-12-01T00:00:00Z",
      false,
    ],
    ["不明", "entry.delete", "不明", false],
    ["空白区切り", "entry.delete", "2026-12-01 00:00:00Z", false],
    ["UTC 以外", "entry.delete", "2026-12-01T09:00:00+09:00", false],
    ["存在しない日", "entry.delete", "2027-02-30T00:00:00Z", false],
    ["前", "entry.delete", "2026-11-30T23:59:59.999Z", false],
    ["同じ時刻", "entry.delete", "2026-12-01T00:00:00+00:00", true],
    ["後", "entry.delete", "2026-12-01T00:00:00.001Z", true],
  ] as const)("削除の公開記録：%s", async (_, op, deletedAt, recorded) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE change_events (project_id, domain, op_type, entity_id, sequence, timestamp);
        CREATE TABLE trash_items (project_id, sub_kind, payload, deleted_at)`);
      db.prepare("INSERT INTO trash_items VALUES (?, 'codex-entry', ?, ?)").run(
        projectId,
        JSON.stringify({ originalId: base.id, contextMode: "always" }),
        deletedAt,
      );
      const insert = db.prepare(
        "INSERT INTO change_events VALUES (?, ?, ?, ?, ?, ?)",
      );
      const time = Date.parse("2026-12-01T00:00:00Z");
      insert.run(
        projectId,
        "revision",
        "project.snapshot.restore",
        null,
        1,
        time,
      );
      if (op) insert.run(projectId, "codex", "entry.delete", base.id, 2, time);
      if (op && op !== "entry.delete") {
        const domain =
          op === "trash.restore"
            ? "trash"
            : op === "project.snapshot.restore"
              ? "revision"
              : "codex";
        insert.run(
          projectId,
          domain,
          op,
          domain === "revision" ? null : base.id,
          3,
          time - 1,
        );
      }
      insert.run(
        "other",
        "revision",
        "project.snapshot.restore",
        null,
        4,
        time,
      );
      insert.run(projectId, "codex", "entry.create", "other", 5, time);
      insert.run(projectId, "codex", "unrelated", base.id, 6, time);
      const f = fixture((sql, params) =>
        /trash_items|change_events/.test(sql)
          ? db.prepare(sql).all(...params.map(String))
          : [],
      );
      expect(await f.run()).toMatchObject({
        kind: "ok",
        missingWithoutRecord: new Set(recorded ? [] : [base.id]),
      });
    } finally {
      db.close();
    }
  });

  it("U3 未発見の露出と根拠の両方から記録のない項目だけを返す", async () => {
    const ids = ["exposed-record", "basis-record"];
    const f = fixture((sql) => {
      if (sql.includes("FROM trash_items"))
        return ids.map((id) => ({
          original_id: id,
          deleted_at: "2026-12-01T00:00:00Z",
          context_mode: "always",
          phases_unreadable: 0,
          context_mode_override: null,
        }));
      if (sql.includes("FROM change_events"))
        return ids.map((id, i) => ({
          id,
          op_type: "entry.delete",
          sequence: i + 1,
          timestamp: 1,
        }));
      return [];
    });
    const result = await f.run({
      exposure: exposure([item("exposed"), item("exposed-record")]),
      basis: ["basis", "basis-record"].map((sourceId) => ({
        sourceKind: "codex_entry",
        sourceId,
      })),
    });
    expect(
      f.dbExecute.mock.calls
        .filter(([sql]) => sql.includes("trash_items"))
        .map(([, params]) => params),
    ).toEqual([
      [projectId, "exposed", "exposed-record", "basis", "basis-record"],
    ]);
    expect(result).toMatchObject({
      kind: "ok",
      missingWithoutRecord: new Set(["exposed", "basis"]),
    });
  });

  it("ゴミ箱の照合は未発見の露出 ID だけを 500 件ずつ束縛する", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `missing-${i}`);
    const f = fixture((sql, params) =>
      sql.includes("FROM codex_entries WHERE") && params.includes(base.id)
        ? [entryRow(base)]
        : [],
    );
    expect(
      await f.run({ exposure: exposure([item(base.id), ...ids.map(item)]) }),
    ).toMatchObject({ kind: "ok" });
    const calls = f.dbExecute.mock.calls.filter(([sql]) =>
      sql.includes("trash_items"),
    );
    expect(calls.map(([, params]) => params)).toEqual([
      [projectId, ...ids.slice(0, 500)],
      [projectId, ...ids.slice(500)],
    ]);
    expect(calls.map(([sql]) => sql.match(/\?/g)?.length)).toEqual([501, 2]);
  });

  it.each([
    { original_id: "other" },
    { context_mode: false },
    { phases_unreadable: 2 },
    { context_mode_override: undefined },
    { context_mode_override: "x".repeat(33) },
  ])("ゴミ箱から想定外の行が返ると検証不能にする（%j）", async (override) => {
    const f = fixture((sql) =>
      sql.includes("trash_items")
        ? [
            {
              original_id: base.id,
              context_mode: "always",
              phases_unreadable: 0,
              context_mode_override: null,
              ...override,
            },
          ]
        : [],
    );
    expect(await f.run()).toEqual({ kind: "unverifiable" });
  });

  it.each<[string, Record<string, unknown>[], boolean, string?, string?]>([
    ["基本 hidden", [{ contextMode: "hidden" }], true],
    ["基本が未知", [{ contextMode: "future" }], true],
    ["基本が欠落", [{}], true],
    ["基本が非文字列", [{ contextMode: 1 }], true],
    ["基本が長すぎる", [{ contextMode: "x".repeat(40) }], true],
    [
      "Phase が読めなかった",
      [{ contextMode: "always", phasesUnreadable: true }],
      true,
    ],
    [
      "phasesUnreadable が null",
      [{ contextMode: "always", phasesUnreadable: null }],
      true,
    ],
    [
      "phasesUnreadable が数値",
      [{ contextMode: "always", phasesUnreadable: 0 }],
      true,
    ],
    [
      "phasesUnreadable が false",
      [{ contextMode: "always", phasesUnreadable: false }],
      false,
    ],
    [
      "Phase が hidden",
      [{ contextMode: "always", phases: [{ contextModeOverride: "hidden" }] }],
      true,
    ],
    [
      "Phase が未知",
      [{ contextMode: "always", phases: [{ contextModeOverride: "future" }] }],
      true,
    ],
    [
      "Phase が null",
      [{ contextMode: "always", phases: [{ contextModeOverride: null }] }],
      false,
    ],
    ["壊れた Phase", [{ contextMode: "always", phases: ["{invalid"] }], true],
    [
      "一部だけ hidden",
      [{ contextMode: "always" }, { contextMode: "hidden" }],
      true,
    ],
    ["別 project", [{ contextMode: "hidden" }], false, "other-project"],
    ["別 sub_kind", [{ contextMode: "hidden" }], false, projectId, "scene"],
    ["行がない", [], false],
  ])(
    "ゴミ箱の可視性を照合する（%s）",
    async (
      _name,
      payloads,
      hidden,
      rowProject = projectId,
      subKind = "codex-entry",
    ) => {
      const db = new DatabaseSync(":memory:");
      const privateText = "TRASH_PRIVATE_FIXTURE";
      try {
        db.exec(`CREATE TABLE trash_items (project_id TEXT, sub_kind TEXT,
        payload TEXT, preview_text TEXT, preview_meta TEXT, deleted_at TEXT)`);
        const insert = db.prepare(
          "INSERT INTO trash_items VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00Z')",
        );
        insert.run(
          projectId,
          "codex-entry",
          '{"originalId":"entry",',
          privateText,
          privateText,
        );
        for (const payload of payloads) {
          insert.run(
            rowProject,
            subKind,
            JSON.stringify({
              originalId: base.id,
              name: privateText,
              body: privateText,
              summary: privateText,
              ...payload,
            }),
            privateText,
            privateText,
          );
        }
        const f = fixture((sql, params) => {
          if (!sql.includes("trash_items")) return [];
          const rows = db.prepare(sql).all(...params.map(String));
          for (const row of rows) {
            expect(Object.keys(row)).toEqual([
              "original_id",
              "deleted_at",
              "context_mode",
              "phases_unreadable",
              "context_mode_override",
            ]);
            for (const mode of [row.context_mode, row.context_mode_override]) {
              if (typeof mode === "string")
                expect(mode.length).toBeLessThanOrEqual(32);
            }
          }
          expect(JSON.stringify(rows)).not.toContain(privateText);
          return rows;
        });
        expect(await f.run()).toMatchObject({
          kind: "ok",
          now: { trashedHiddenEntryIds: new Set(hidden ? [base.id] : []) },
        });
      } finally {
        db.close();
      }
    },
  );

  it.each([
    ["項目の重複", "codex_entries WHERE", [entryRow(base), entryRow(base)]],
    [
      "範囲外の項目",
      "codex_entries WHERE",
      [{ ...entryRow(base), id: "foreign" }],
    ],
    ["負の項目版", "codex_entries WHERE", [{ ...entryRow(base), version: -1 }]],
    [
      "生の要約",
      "codex_entries WHERE",
      [{ ...entryRow(base), summary_present: "本文の断片" }],
    ],
    [
      "Phase の重複",
      "codex_entry_phases WHERE",
      [phaseRow(phase()), phaseRow(phase())],
    ],
    [
      "範囲外の Phase",
      "codex_entry_phases WHERE",
      [phaseRow(phase({ entryId: "foreign" }))],
    ],
    [
      "非整数の Phase 版",
      "codex_entry_phases WHERE",
      [phaseRow(phase({ version: 1.25 }))],
    ],
    [
      "不正な Phase アンカー",
      "codex_entry_phases WHERE",
      [{ ...phaseRow(phase()), anchor_node_id: 3 }],
    ],
    ["破損したシーン行", "tree_nodes WHERE", [{ id: "scene" }]],
    [
      "重複する project 行",
      "projects WHERE",
      [{ phase_resolution_mode: "auto" }, { phase_resolution_mode: "reading" }],
    ],
    ["SELECT の不正な応答", "projects WHERE", null],
    [
      "負の basis 版",
      "codex_detail_definitions WHERE",
      [{ id: "def", version: -1 }],
    ],
    [
      "重複する basis 行",
      "codex_detail_definitions WHERE",
      [
        { id: "def", version: 1 },
        { id: "def", version: 1 },
      ],
    ],
  ] as const)("%s は unverifiable", async (_name, from, invalid) => {
    const f = fixture((sql) => {
      if (sql.includes(`FROM ${from}`)) return invalid;
      if (sql.includes("FROM codex_entries WHERE")) return [entryRow(base)];
      return [];
    });
    expect(
      await f.run({
        basis: [{ sourceKind: "codex_detail_definition", sourceId: "def" }],
      }),
    ).toEqual({ kind: "unverifiable" });
  });

  it.each([
    [[], "project-missing"],
    [[{ phase_resolution_mode: null }], "mode-null"],
    [[{ phase_resolution_mode: "unknown" }], "mode-unknown"],
  ] as const)(
    "解決モードを既定値に置き換えない（%j）",
    async (rows, reason) => {
      const f = fixture((sql) => (sql.includes("FROM projects") ? rows : []));
      expect(await f.run({ exposure: exposure([]) })).toMatchObject({
        kind: "ok",
        now: { resolutionMode: { kind: "unresolved", reason } },
      });
    },
  );

  it("SQL の失敗を unverifiable にする", async () => {
    const f = fixture(() => {
      throw new Error("database error");
    });
    expect(await f.run()).toEqual({ kind: "unverifiable" });
  });

  it.each(["refused", "conflict", "unavailable"] as const)(
    "reader の ReadFailure (%s) をそのまま投げ直す",
    async (status) => {
      const failure = new ReadFailure(status);
      const f = fixture(() => [entryRow(base)]);
      f.onRead.mockImplementationOnce(() => {
        throw failure;
      });
      await expect(f.run()).rejects.toBe(failure);
    },
  );

  // close admission（workspace の切替・終了の最中）の素の Error は unverifiable に畳まず投げ直す。
  it.each([
    "AGENT_RUN_QUIESCING",
    "AGENT_RUN_WORKSPACE_CHANGED",
    "AGENT_RUN_NOT_RECORDING",
  ])("reader の admission の Error (%s) をそのまま投げ直す", async (word) => {
    const failure = new Error(word);
    const f = fixture(() => [entryRow(base)]);
    f.onRead.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(f.run()).rejects.toBe(failure);
  });

  it("admission 以外の Error（例：同じ語を含む自由文）は unverifiable にする", async () => {
    const f = fixture(() => [entryRow(base)]);
    f.onRead.mockImplementationOnce(() => {
      throw new Error("failed: AGENT_RUN_QUIESCING while reading");
    });
    expect(await f.run()).toEqual({ kind: "unverifiable" });
  });
});

const allowed = { kind: "continue" };
const blocked = { kind: "blocked_hidden" };
const stripped = { kind: "strip", toolCallIds: ["call-1"] };
const before = exposure();
const releasedBefore = exposure([released]);

describe("judgeResume に渡す中立値", () => {
  it.each([
    {
      name: "本物の本文・要約と上書きで解除を維持",
      saved: releasedBefore,
      current: now({ entries: [hidden], phases: [phase()] }),
      expected: allowed,
    },
    {
      name: "基本設定の hidden 化",
      saved: before,
      current: now({ entries: [hidden] }),
      expected: blocked,
    },
    {
      name: "露出済み Phase の hidden 化",
      saved: releasedBefore,
      current: now({
        entries: [hidden],
        phases: [phase(), phase({ id: "p2", contextModeOverride: "hidden" })],
      }),
      expected: blocked,
      appliedPhases: [
        ...released.appliedPhases,
        { phaseId: "p2", phaseVersion: 1 },
      ],
    },
    {
      name: "項目の版違いと null の要約",
      saved: before,
      current: now({ entries: [{ ...base, version: 2, summary: null }] }),
      expected: stripped,
    },
    {
      name: "Phase の版違いと null の本文上書き",
      saved: releasedBefore,
      current: now({
        entries: [hidden],
        phases: [phase({ version: 2, contentOverride: null })],
      }),
      expected: stripped,
    },
    {
      name: "Phase がアンカーを失う",
      saved: releasedBefore,
      current: now({
        entries: [hidden],
        phases: [phase({ anchorNodeId: null })],
      }),
      expected: blocked,
    },
    {
      name: "起点シーンが解決不能",
      saved: { ...before, anchorSceneId: "missing" },
      current: now(),
      expected: stripped,
    },
    {
      name: "未記録かつ全上書き null の Phase が story のフォールバックを起こす",
      saved: releasedBefore,
      current: now({
        entries: [hidden],
        phases: [
          phase(),
          phase({
            id: "p2",
            anchorNodeId: "unscheduled",
            contextModeOverride: null,
            summaryOverride: null,
            contentOverride: null,
          }),
        ],
        resolutionMode: { kind: "resolved", mode: "story" },
      }),
      expected: allowed,
    },
  ])("$name", async ({ current, saved, expected, appliedPhases }) => {
    const savedExposure = appliedPhases
      ? exposure([{ ...released, appliedPhases }])
      : saved;
    const f = fixture((sql, params) => {
      if (sql.includes("FROM codex_entries WHERE"))
        return current.entries.map(entryRow);
      if (sql.includes("FROM codex_entry_phases"))
        return current.phases
          .filter((phase) =>
            params.includes(
              sql.includes("WHERE entry_id IN") ? phase.entryId : phase.id,
            ),
          )
          .map(phaseRow);
      if (sql.includes("FROM tree_nodes")) return sceneRows;
      if (sql.includes("FROM trash_items")) return [];
      return [
        {
          phase_resolution_mode:
            current.resolutionMode.kind === "resolved"
              ? current.resolutionMode.mode
              : null,
        },
      ];
    });
    const result = await f.run({ exposure: savedExposure });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(judgeResume(savedExposure, current)).toEqual(expected);
    expect(judgeResume(savedExposure, result.now)).toEqual(expected);
  });
});
