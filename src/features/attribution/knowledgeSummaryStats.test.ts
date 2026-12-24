import { readFileSync } from "node:fs";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { loadKnowledgeSummaryAdjust } from "./knowledgeSummaryRead";
import {
  computeKnowledgeSummaryAdjust,
  mergeKnowledgeSummaryStats,
  type KnowledgeSummaryInput,
} from "./knowledgeSummaryStats";
import {
  loadKnowledgeAttributionStats,
  type KnowledgeAttributionStats,
} from "./projectStats";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke: execute }));

function doc(lines: string[], source: "ai" | "human" | null = "ai") {
  const attrs = source === "ai" ? { source, model: "test-model" } : { source };
  const marks = source ? [{ type: "authorship", attrs }] : [];
  return JSON.stringify({
    type: "doc",
    content: lines.map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text, marks }],
    })),
  });
}

function span(
  entryId: string,
  toPos: number,
  model = "__lane_summary__",
  phaseId: string | null = null,
) {
  return { entryId, fromPos: 0, toPos, model, phaseId };
}

const p1: KnowledgeSummaryInput = {
  entries: [
    { id: "E1", summary: doc(["AB", "C"]) },
    { id: "E2", summary: "XYZ" },
    { id: "E3", summary: "PQ" },
    { id: "E4", summary: doc(["AB"]) },
    { id: "E5", summary: doc(["WX"]) },
    { id: "E6", summary: doc(["😀"]) },
  ],
  phases: [
    { entryId: "E1", summaryOverride: doc(["RST"]) },
    { entryId: "E1", summaryOverride: doc(["UV"]) },
  ],
  aiSpans: [span("E3", 2), span("E4", 5)],
};

function stats(input: KnowledgeSummaryInput) {
  const base: Record<string, KnowledgeAttributionStats> = {};
  for (const { entryId, fromPos, toPos, model } of input.aiSpans) {
    const key = `codex:${entryId}`;
    base[key] ??= {
      lane: "codex",
      entityId: entryId,
      human: 0,
      ai: 0,
      unknown: 0,
      unmarked: 0,
      total: 0,
      modelBreakdown: {},
    };
    const row = base[key];
    const len = toPos - fromPos;
    row.ai += len;
    row.total += len;
    const name = model || "__unknown_model__";
    row.modelBreakdown[name] = (row.modelBreakdown[name] ?? 0) + len;
  }
  const original = structuredClone(base);
  const result = mergeKnowledgeSummaryStats(
    base,
    computeKnowledgeSummaryAdjust(input),
  );
  expect(base).toEqual(original);
  return result;
}

describe("knowledge summary attribution", () => {
  it("adds entry and phase marks to their parent entry", () => {
    const row = stats(p1)["codex:E1"];
    expect(row?.ai ?? 0).toBe(8);
    expect(row.total).toBe(8);
    expect(row.modelBreakdown).toEqual({ "test-model": 8 });
  });

  it("uses spans for plain summaries", () => {
    const result = stats(p1);
    expect(result["codex:E2"]?.ai ?? 0).toBe(0);
    expect(result["codex:E3"]?.ai ?? 0).toBe(2);
  });

  it("prefers AI marks to entry summary spans", () => {
    const row = stats(p1)["codex:E4"];
    expect(row?.ai ?? 0).toBe(2);
    expect(row.total).toBe(2);
    expect(row.modelBreakdown).toEqual({ "test-model": 2 });
  });

  it("includes hidden entries and phases in the view", async ({
    onTestFinished,
  }) => {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    onTestFinished(() => {
      execute.mockReset();
      sqlite.close();
    });
    sqlite.exec(`
      CREATE TABLE codex_entries (id, project_id, context_mode, summary);
      CREATE TABLE codex_entry_phases (entry_id, context_mode_override, summary_override);
      CREATE TABLE authorship_spans (codex_entry_id, from_pos, to_pos, model, phase_id, source);
      INSERT INTO codex_entries VALUES ('E1', 'p1', 'mentioned', NULL);
      INSERT INTO authorship_spans VALUES ('E5', 0, 5, '__lane_summary__', NULL, 'ai');
    `);
    sqlite
      .prepare("INSERT INTO codex_entries VALUES ('E5', 'p1', 'hidden', ?)")
      .run(doc(["WX"]));
    sqlite
      .prepare("INSERT INTO codex_entry_phases VALUES ('E1', 'hidden', ?)")
      .run(doc(["UV"]));
    sqlite
      .prepare("INSERT INTO codex_entry_phases VALUES ('E5', NULL, ?)")
      .run(doc(["ST"]));
    execute.mockImplementation(
      async (
        command,
        { sql, params }: { sql: string; params: SQLInputValue[] },
      ) => {
        expect(command).toBe("db_execute");
        return { rows: sqlite.prepare(sql).all(...params) };
      },
    );

    const adjust = await loadKnowledgeSummaryAdjust("p1");
    const result = mergeKnowledgeSummaryStats(
      {
        "codex:E5": {
          lane: "codex",
          entityId: "E5",
          human: 0,
          ai: 5,
          unknown: 0,
          unmarked: 0,
          total: 5,
          modelBreakdown: { __lane_summary__: 5 },
        },
      },
      adjust,
    );
    expect(result["codex:E5"]?.ai ?? 0).toBe(4);
    expect(result["codex:E5"]?.modelBreakdown).toEqual({ "test-model": 4 });
    expect(result["codex:E1"]?.ai ?? 0).toBe(2);
    expect(Object.values(result).reduce((sum, row) => sum + row.ai, 0)).toBe(6);
  });

  it("counts UTF-16 units", () => {
    expect(stats(p1)["codex:E6"]?.ai ?? 0).toBe(2);
  });

  it("keeps other model and phase spans", () => {
    const result = stats({
      entries: [{ id: "E11", summary: doc(["AB"]) }],
      phases: [{ entryId: "E11", summaryOverride: null }],
      aiSpans: [
        span("E11", 3, "x-model"),
        span("E11", 4, "__lane_summary__", "P_x"),
      ],
    });
    expect(result["codex:E11"]?.ai ?? 0).toBe(9);
    expect(result["codex:E11"].modelBreakdown).toEqual({
      "test-model": 2,
      "x-model": 3,
      __lane_summary__: 4,
    });
  });

  it("keeps AI summary spans only for unmarked documents", () => {
    const result = stats({
      entries: [
        { id: "E8", summary: doc(["QR"], null) },
        { id: "E10", summary: doc(["AB"]) },
      ],
      phases: [],
      aiSpans: [span("E8", 2), span("E10", 5)],
    });
    expect(result["codex:E8"]?.ai ?? 0).toBe(2);
    expect(result["codex:E10"]?.ai ?? 0).toBe(2);
  });

  it("omits AI for a human-marked summary", () => {
    const result = stats({
      entries: [{ id: "E9", summary: doc(["HI"], "human") }],
      phases: [],
      aiSpans: [span("E9", 2)],
    });
    expect(result["codex:E9"]?.ai ?? 0).toBe(0);
  });

  it("keeps spans for non-document JSON and plain text", () => {
    const entries = ["{}", '"doc"', "{"].map((summary, i) => ({
      id: `G${i + 1}`,
      summary,
    }));
    const result = stats({
      entries,
      phases: [],
      aiSpans: entries.map(({ id }) => span(id, 1)),
    });
    for (const { id } of entries) {
      expect(result[`codex:${id}`]?.ai ?? 0).toBe(1);
    }
  });

  it("totals codex AI characters for the view", () => {
    const total = Object.values(stats(p1)).reduce(
      (sum, row) => sum + row.ai,
      0,
    );
    expect(total).toBe(16);
  });
});

interface SharedCase {
  id: string;
  entries: { id: string; contextMode: string; summary: string }[];
  phases: {
    id: string;
    entryId: string;
    contextModeOverride: string | null;
    summaryOverride: string;
  }[];
  spans: {
    entryId: string;
    phaseId: string | null;
    source: string;
    model: string | null;
    fromPos: number;
    toPos: number;
  }[];
  /** ai は画面と MCP が数える分、screenHiddenAi は画面だけが数える非表示の分。 */
  expected: { ai: number; screenHiddenAi?: number };
}

// MCP の集計の試験（grimodex-mcp）と共有する、保存された状態と期待値の表。
const sharedCases = (
  JSON.parse(
    readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../src-tauri/crates/grimodex-mcp/tests/fixtures/summary-attribution-cases.json",
      ),
      "utf8",
    ),
  ) as { cases: SharedCase[] }
).cases;

/** 表の 1 件を SQLite に入れ、画面の読みをそのまま向ける。 */
function openSharedCase({ entries, phases, spans }: SharedCase) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  onTestFinished(() => {
    execute.mockReset();
    sqlite.close();
  });
  sqlite.exec(`
    CREATE TABLE codex_entries (id, project_id, context_mode, summary);
    CREATE TABLE codex_entry_phases (id, entry_id, context_mode_override, summary_override);
    CREATE TABLE authorship_spans (codex_entry_id, snippet_id, from_pos, to_pos, source, model, phase_id);
    CREATE TABLE snippets (id, project_id);
  `);
  const entry = sqlite.prepare(
    "INSERT INTO codex_entries VALUES (?, 'p1', ?, ?)",
  );
  for (const { id, contextMode, summary } of entries) {
    entry.run(id, contextMode, summary);
  }
  const phase = sqlite.prepare(
    "INSERT INTO codex_entry_phases VALUES (?, ?, ?, ?)",
  );
  for (const row of phases) {
    phase.run(
      row.id,
      row.entryId,
      row.contextModeOverride,
      row.summaryOverride,
    );
  }
  const span = sqlite.prepare(
    "INSERT INTO authorship_spans VALUES (?, NULL, ?, ?, ?, ?, ?)",
  );
  for (const row of spans) {
    span.run(
      row.entryId,
      row.fromPos,
      row.toPos,
      row.source,
      row.model,
      row.phaseId,
    );
  }
  execute.mockImplementation(
    async (
      command,
      { sql, params }: { sql: string; params: SQLInputValue[] },
    ) => {
      expect(command).toBe("db_execute");
      return { rows: sqlite.prepare(sql).all(...params) };
    },
  );
}

describe("summary attribution cases shared with MCP", () => {
  it.each(sharedCases)("$id", async (value) => {
    openSharedCase(value);

    const result = mergeKnowledgeSummaryStats(
      await loadKnowledgeAttributionStats("p1"),
      await loadKnowledgeSummaryAdjust("p1"),
    );

    const ai = Object.values(result).reduce((sum, row) => sum + row.ai, 0);
    const { expected } = value;
    expect(ai).toBe(expected.ai + (expected.screenHiddenAi ?? 0));
  });

  it("keeps the compared forms in the table", () => {
    expect(sharedCases.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        "marks-without-summary-row",
        "summary-sentinel-row-with-marks",
        "model-named-row-with-marks",
      ]),
    );
    // screenHiddenAi は、非表示の項目か段階がある場合だけに置く。
    for (const { entries, phases, expected } of sharedCases) {
      const hidden =
        entries.some(({ contextMode }) => contextMode === "hidden") ||
        phases.some(
          ({ contextModeOverride }) => contextModeOverride === "hidden",
        );
      if (!hidden) expect(expected.screenHiddenAi).toBeUndefined();
    }
  });
});
