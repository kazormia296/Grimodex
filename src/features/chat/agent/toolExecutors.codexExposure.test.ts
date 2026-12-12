// @vitest-environment happy-dom
import { eq, inArray } from "drizzle-orm";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { judgeResume } from "@/../electron/shared/agentRunResumeJudge";
import { db } from "@/db/client";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  codexEntryPhases,
} from "@/db/schema";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import {
  agentLoopToolResultMessage,
  formatAgentLoopToolResult,
} from "./agentLoopResume";
import { legacyReadInvokeBridge } from "./legacyReadInvokeBridge.testSupport";
import {
  bindLegacyReadHarnessPorts,
  seedLegacyReadFixture,
  setLegacyReadWorkspaceIdentity,
  setLegacyReadWorld,
} from "./legacyReadHarness.testSupport";
import { executeReadOnlyTool, executeTool } from "./toolExecutors";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  const { legacyReadInvokeBridge } =
    await import("./legacyReadInvokeBridge.testSupport");
  legacyReadInvokeBridge.bindActual(actual.invoke as never);
  return { ...actual, invoke: legacyReadInvokeBridge.invoke };
});
vi.mock("../contextBuilder", () => ({ countTokens: (s: string) => s.length }));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const projectId = "p-main";
const sceneId = "n-s3";
const callId = "露出の照合";
const countTokens = (text: string) => text.length;
const runSql = (sql: string, params: unknown[] = []) =>
  invoke("db_execute", { sql, params, method: "run" });
const run = (name: string, params: Record<string, unknown>, record = true) =>
  executeTool(name, callId, params, undefined, { includeSourceBasis: record });

beforeAll(async () => {
  bindLegacyReadHarnessPorts({
    executeRun: runSql,
    setTreeState: (state) => useTreeStore.setState(state),
    setPhaseState: (state) => usePhaseStore.setState(state),
  });
  setLegacyReadWorkspaceIdentity();
  await seedLegacyReadFixture();
  await db.insert(codexDetailDefinitions).values(
    ["c-item", "c-secret", "c-mage"].map((id) => ({
      id: `参照-${id}`,
      projectId,
      name: `参照-${id}`,
      typeSlug: "location",
      fieldType: "codex_reference",
      includeInContext: 1,
    })),
  );
  await db.insert(codexDetailValues).values(
    ["c-item", "c-secret", "c-mage"].map((id) => ({
      id: `値-${id}`,
      entryId: "c-tower",
      definitionId: `参照-${id}`,
      value: id,
    })),
  );
  await db
    .update(codexEntries)
    .set({ parentId: "c-tower", version: 7 })
    .where(inArray(codexEntries.id, ["c-mage", "c-secret"]));
  await db.insert(codexEntryPhases).values([
    {
      id: "ph-released-text",
      entryId: "c-released",
      anchorNodeId: "n-s2",
      version: 5,
      summaryOverride: "公開前の段階の要約",
    },
    {
      id: "ph-public",
      entryId: "c-aria",
      anchorNodeId: "n-s2",
      version: 8,
      summaryOverride: "基本設定が公開の項目の段階",
    },
  ]);
});

beforeEach(async () => {
  legacyReadInvokeBridge.reset();
  setLegacyReadWorkspaceIdentity();
  await setLegacyReadWorld({ projectId, activeSceneId: sceneId });
});

async function judge(cut: ReturnType<typeof formatAgentLoopToolResult>) {
  const entries = await db
    .select()
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));
  const phases = await db
    .select()
    .from(codexEntryPhases)
    .where(
      inArray(
        codexEntryPhases.entryId,
        entries.map(({ id }) => id),
      ),
    );
  expect(cut.exposure).toBeDefined();
  return judgeResume(
    {
      anchorSceneId: sceneId,
      complete: true,
      items: cut.exposure!.map((item) => ({
        ...item,
        source: "tool",
        toolCallId: cut.toolUseId,
      })),
    },
    {
      entries,
      phases,
      sceneTimeIndex: usePhaseStore.getState().sceneTimeIndex,
      resolutionMode: { kind: "resolved", mode: "reading" },
    },
  );
}

it.each([
  [
    "list_codex_by_type",
    { type: "character" },
    ["c-aria", "c-mage", "c-released"],
  ],
  ["get_codex_entry", { id: "c-tower" }, ["c-item", "c-mage", "c-tower"]],
  ["search_codex_by_tags", { tags: ["魔法"] }, ["c-aria", "c-mage"]],
  ["find_related_entries", { id: "c-mage" }, ["c-aria", "c-mage", "c-tower"]],
] as const)(
  "%s は本文の bytes を保ち、可視の項目だけを記録する",
  async (name, params, ids) => {
    const plain = await run(name, params, false);
    const recorded = await run(name, params);
    expect(plain.error).toBeUndefined();
    expect(recorded.error).toBeUndefined();
    expect(JSON.stringify(recorded.content)).toBe(
      JSON.stringify(plain.content),
    );
    expect(plain).not.toHaveProperty("exposure");
    expect(recorded.exposure?.map(({ entryId }) => entryId).sort()).toEqual(
      ids,
    );
    const research = await executeReadOnlyTool(name, callId, params);
    expect(research.error).toBeUndefined();
    expect(research).not.toHaveProperty("exposure");
    const child = await executeReadOnlyTool(name, callId, params, {
      includeSourceBasis: true,
    });
    expect(child.exposure).toEqual(recorded.exposure);
    expect(formatAgentLoopToolResult(child, 4_000, countTokens).content).toBe(
      formatAgentLoopToolResult(research, 4_000, countTokens).content,
    );
  },
);

it("実際の露出で項目と解除 Phase の非公開化、版の変更を判定する", async () => {
  const result = await run("list_codex_by_type", { type: "character" });
  const cut = formatAgentLoopToolResult(result, 20_000, countTokens);
  expect(cut.exposure).toContainEqual({
    entryId: "c-released",
    entryVersion: 0,
    released: true,
    appliedPhases: [
      { phaseId: "ph-released-text", phaseVersion: 5 },
      { phaseId: "ph-released", phaseVersion: 0 },
    ],
  });
  expect(cut.exposure).toContainEqual({
    entryId: "c-aria",
    entryVersion: 0,
    released: false,
    appliedPhases: [],
  });
  expect(await judge(cut)).toEqual({ kind: "continue" });
  const setEntry = (contextMode: string, version: number) =>
    db
      .update(codexEntries)
      .set({ contextMode, version })
      .where(eq(codexEntries.id, "c-aria"));
  const setPhase = (id: string, contextModeOverride: string | null) =>
    db
      .update(codexEntryPhases)
      .set({ contextModeOverride })
      .where(eq(codexEntryPhases.id, id));
  try {
    await setEntry("hidden", 1);
    expect(await judge(cut)).toEqual({ kind: "blocked_hidden" });
    await setEntry("mentioned", 0);
    await setPhase("ph-released", "hidden");
    expect(await judge(cut)).toEqual({ kind: "blocked_hidden" });
    await setPhase("ph-released", "mentioned");
    await setEntry("mentioned", 1);
    expect(await judge(cut)).toEqual({ kind: "strip", toolCallIds: [callId] });
    await setEntry("mentioned", 0);
    await setPhase("ph-public", "hidden");
    expect(await judge(cut)).toEqual({ kind: "continue" });
  } finally {
    await setEntry("mentioned", 0);
    await setPhase("ph-released", "mentioned");
    await setPhase("ph-public", null);
  }
});

it.each([
  ["get_codex_entry", "c-tower", "c-item"],
  ["find_related_entries", "c-mage", "c-mage"],
])(
  "%s は返した参照先や検索元の非公開化で再開を止める",
  async (name, id, hiddenId) => {
    const cut = formatAgentLoopToolResult(
      await run(name, { id }),
      20_000,
      countTokens,
    );
    expect(await judge(cut)).toEqual({ kind: "continue" });
    const setMode = (contextMode: string) =>
      db
        .update(codexEntries)
        .set({ contextMode })
        .where(eq(codexEntries.id, hiddenId));
    try {
      await setMode("hidden");
      expect(await judge(cut)).toEqual({ kind: "blocked_hidden" });
    } finally {
      await setMode("mentioned");
    }
  },
);

it("参照先を子として読み直しても、最初の版を一件だけ記録する", async () => {
  const setVersion = (version: number) =>
    db
      .update(codexEntries)
      .set({ version })
      .where(eq(codexEntries.id, "c-mage"));
  legacyReadInvokeBridge.setOnCall(async ({ cmd, args }) => {
    if (
      cmd !== "db_execute" ||
      !String(args?.["sql"]).includes('where ("codex_entries"."parent_id"')
    )
      return;
    legacyReadInvokeBridge.setOnCall(null);
    await setVersion(9);
  });
  try {
    const result = await run("get_codex_entry", { id: "c-tower" });
    expect(result.sourceBasis).toContainEqual({
      sourceKind: "codex_entry",
      sourceId: "c-mage",
      version: "9",
    });
    expect(
      result.exposure?.filter(({ entryId }) => entryId === "c-mage"),
    ).toEqual([
      {
        entryId: "c-mage",
        entryVersion: 7,
        released: false,
        appliedPhases: [],
      },
    ]);
  } finally {
    legacyReadInvokeBridge.setOnCall(null);
    await setVersion(7);
  }
});

it.each([
  ["list_codex_by_type", { type: "該当なし" }],
  ["get_codex_entry", { id: "該当なし" }],
  ["get_codex_entry", { id: "c-secret" }],
  ["search_codex_by_tags", { tags: [] }],
  ["find_related_entries", { id: "該当なし" }],
] as const)("%s の露出が空でも通知の切れ目に載る", async (name, params) => {
  const result = await run(name, params);
  expect(result.exposure).toEqual([]);
  const cut = formatAgentLoopToolResult(result, 20_000, countTokens);
  expect(cut.exposure).toEqual([]);
  expect(Object.keys(agentLoopToolResultMessage(cut.toolUseId, cut))).toEqual([
    "role",
    "toolUseId",
    "content",
    "isError",
  ]);
  expect(
    formatAgentLoopToolResult(
      { ...result, error: "失敗" },
      20_000,
      countTokens,
    ),
  ).not.toHaveProperty("exposure");
});

it("get_codex_entry も解除した項目の適用 Phase を全件記録し、解除を担った Phase の非公開化で止める", async () => {
  const cut = formatAgentLoopToolResult(
    await run("get_codex_entry", { id: "c-released" }),
    20_000,
    countTokens,
  );
  expect(cut.exposure).toContainEqual({
    entryId: "c-released",
    entryVersion: 0,
    released: true,
    appliedPhases: [
      { phaseId: "ph-released-text", phaseVersion: 5 },
      { phaseId: "ph-released", phaseVersion: 0 },
    ],
  });
  expect(await judge(cut)).toEqual({ kind: "continue" });
  const setPhase = (contextModeOverride: string) =>
    db
      .update(codexEntryPhases)
      .set({ contextModeOverride })
      .where(eq(codexEntryPhases.id, "ph-released"));
  try {
    await setPhase("hidden");
    expect(await judge(cut)).toEqual({ kind: "blocked_hidden" });
  } finally {
    await setPhase("mentioned");
  }
});

it("プロジェクトが無いときは露出を記録しない", async () => {
  await setLegacyReadWorld({ projectId: "" });
  expect(await run("get_codex_entry", { id: "c-tower" })).not.toHaveProperty(
    "exposure",
  );
  expect(await run("search_codex_by_tags", { tags: [] })).not.toHaveProperty(
    "exposure",
  );
});

it("記録時に可視性の SELECT が失敗しても親と子のモデルに候補 ID を渡さない", async () => {
  legacyReadInvokeBridge.setOnCall(({ cmd, args }) => {
    if (
      cmd === "db_execute" &&
      String(args?.["sql"]).includes('"context_mode"') &&
      String(args?.["params"]).includes("c-secret")
    )
      throw new Error("可視性判定失敗");
  });
  try {
    const params = { type: "character" };
    const parent = await run("list_codex_by_type", params);
    const child = await executeReadOnlyTool(
      "list_codex_by_type",
      callId,
      params,
      { includeSourceBasis: true },
    );
    for (const result of [parent, child]) {
      expect(result.error).toBeTruthy();
      expect(result).not.toHaveProperty("exposure");
      expect(
        JSON.stringify(formatAgentLoopToolResult(result, 4_000, countTokens)),
      ).not.toMatch(/c-secret|select|params/i);
    }
  } finally {
    legacyReadInvokeBridge.setOnCall(null);
  }
});

it("読み取りに失敗したときは結果にも通知にも露出を持たない", async () => {
  legacyReadInvokeBridge.setOnCall(({ cmd }) => {
    if (cmd === "db_execute") throw new Error("読み取り失敗");
  });
  try {
    const result = await run("get_codex_entry", { id: "c-tower" });
    expect(result.error).toEqual(expect.any(String));
    expect(result).not.toHaveProperty("exposure");
    const cut = formatAgentLoopToolResult(result, 20_000, countTokens);
    expect(cut.isError).toBe(true);
    expect(cut).not.toHaveProperty("exposure");
  } finally {
    legacyReadInvokeBridge.setOnCall(null);
  }
});

it.each([
  [codexEntries, "c-aria"],
  [codexEntryPhases, "ph-released"],
] as const)(
  "使った項目または Phase の版が不正なら露出を欄ごと省く（%#）",
  async (table, id) => {
    const setVersion = (version: number) =>
      db.update(table).set({ version }).where(eq(table.id, id));
    try {
      await setVersion(-1);
      const result = await run("list_codex_by_type", { type: "character" });
      expect(result.error).toBeUndefined();
      expect(result).not.toHaveProperty("exposure");
    } finally {
      await setVersion(0);
    }
  },
);

it("一覧の件数が上限を超えたとき、本文を保ち露出の欄を丸ごと落とす", async () => {
  await runSql(`
    WITH RECURSIVE ids (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM ids WHERE i < 4096)
    INSERT INTO codex_entries (id, project_id, type, name, created_at, updated_at)
    SELECT '露出上限-' || i, 'p-main', 'item', '項目', '2026-12-06', '2026-12-06' FROM ids
  `);
  try {
    const result = await run("list_codex_by_type", { type: "item" });
    expect(result.content).toHaveLength(4097);
    expect(result).not.toHaveProperty("exposure");
  } finally {
    await runSql("DELETE FROM codex_entries WHERE id LIKE '露出上限-%'");
  }
});

it("適用 Phase が上限を超えたとき、本文を保ち露出の欄を丸ごと落とす", async () => {
  await runSql(`
    WITH RECURSIVE ids (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM ids WHERE i < 511)
    INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, created_at, updated_at)
    SELECT '露出上限-' || i, 'c-released', 'n-s2', '2026-12-06', '2026-12-06' FROM ids
  `);
  try {
    const result = await run("list_codex_by_type", { type: "character" });
    expect(result.content).toHaveLength(3);
    expect(result).not.toHaveProperty("exposure");
  } finally {
    await runSql("DELETE FROM codex_entry_phases WHERE id LIKE '露出上限-%'");
  }
});
