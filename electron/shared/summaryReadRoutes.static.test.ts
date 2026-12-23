import { readFileSync } from "node:fs";
import path from "node:path";
import { assert, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const codexSummaryLines = "src/features/codex/context/codexSummaryLines.ts";
const codexEntryTools = "electron/shared/readDomain/core/codexEntryTools.ts";
const codexTools = "electron/shared/readDomain/core/codexTools.ts";
const codexVisibility = "electron/shared/readDomain/core/codexVisibility.ts";
const phaseResolver =
  "electron/shared/readDomain/features/codex/phaseResolver.ts";
const nonSceneSource =
  "src/features/chat/context/sources/nonSceneContextSource.ts";
const mcpDb = "src-tauri/crates/grimodex-mcp/src/db.rs";
const agentIds = ["chat_agent_main", "agent_research_subagent"];
const searchAndListIds = [...agentIds, "context_creator"];
const copyAction = {
  path: "src/application/chat/chatContextStoreActions.ts",
  anchor: "createChatContextStoreActions",
};
const contextIds = [
  "chat_agent_main",
  "chat_stream_non_agent",
  "ab_chat",
  "cli_chat_stream",
  "codex_app_server",
  "codex_app_cli_fallback",
];

const routes = [
  {
    id: "A1",
    surface: "chat",
    files: [
      { path: codexEntryTools, anchor: "assembleCodexEntry" },
      { path: phaseResolver, anchor: "resolveCodexState" },
    ],
    registryIds: agentIds,
  },
  {
    id: "A2",
    surface: "chat",
    files: [
      { path: codexEntryTools, anchor: "assembleCodexEntry" },
      { path: codexVisibility, anchor: "codexToolRow" },
    ],
    registryIds: agentIds,
  },
  {
    id: "A3",
    surface: "chat",
    files: [
      { path: codexTools, anchor: "readCodexLikeRows" },
      { path: codexTools, anchor: "searchCodex" },
    ],
    registryIds: searchAndListIds,
  },
  {
    id: "A4",
    surface: "chat",
    files: [
      { path: codexTools, anchor: "listCodexByType" },
      { path: codexTools, anchor: "searchCodexByTags" },
      { path: codexTools, anchor: "findRelatedEntries" },
      { path: codexVisibility, anchor: "codexToolRow" },
    ],
    registryIds: searchAndListIds,
  },
  {
    id: "A5",
    surface: "chat",
    files: [
      {
        path: "src/features/chat/context/sources/sceneContextSource.ts",
        anchor: "collectSceneContext",
      },
      { path: nonSceneSource, anchor: "collectNonSceneContext" },
      {
        path: "electron/shared/readDomain/features/codex/context/resolvedCodexContext.ts",
        anchor: "contextSummary",
      },
    ],
    registryIds: contextIds,
  },
  {
    id: "A6",
    surface: "chat",
    files: [
      { path: nonSceneSource, anchor: "buildResolvedCodexScopeBlocks" },
      { path: phaseResolver, anchor: "formatTimelineContext" },
    ],
    registryIds: contextIds,
  },
  {
    id: "A7",
    surface: "chat",
    files: [
      {
        path: "src/features/chat/chatApi.ts",
        anchor: "listPinnedCodexEntries",
      },
    ],
    registryIds: contextIds,
  },
  {
    id: "A8",
    surface: "chat",
    files: [
      {
        path: "src/features/codex/relationExpansion.ts",
        anchor: "expandCodexRelationsBFS",
      },
      {
        path: "src/features/codex/childrenBudget.ts",
        anchor: "buildChildrenContext",
      },
    ],
    registryIds: ["relation_injection"],
  },
  {
    id: "A9",
    surface: "chat",
    files: [
      {
        path: "src/application/chat/chatTurnStoreActions.ts",
        anchor: "createChatTurnStoreActions",
      },
    ],
    registryIds: [
      "codex_app_server",
      "codex_app_cli_fallback",
      "cli_chat_stream",
    ],
  },
  {
    id: "A10",
    surface: "chat",
    files: [copyAction],
    registryIds: [],
  },
  {
    id: "A11",
    surface: "chat",
    files: [
      {
        path: "src/application/chat/chatAgentToolHandlers.ts",
        anchor: "createChatResearchSubagentHandler",
      },
    ],
    registryIds: ["agent_research_subagent"],
  },
  {
    id: "A12",
    surface: "chat",
    files: [copyAction],
    registryIds: ["ab_chat"],
  },
  {
    id: "A13",
    surface: "chat",
    files: [
      { path: nonSceneSource, anchor: "buildResolvedCodexScopeBlocks" },
      {
        path: "src/features/chat/contextBuilder.ts",
        anchor: "buildSystemPrompt",
      },
    ],
    registryIds: contextIds,
  },
  {
    id: "B1",
    surface: "feature",
    files: [
      { path: "src/features/foreshadow/api.ts", anchor: "detectRelatedCodex" },
    ],
    registryIds: ["foreshadow_audit_chapter", "foreshadow_propose_past_setups"],
  },
  {
    id: "B2",
    surface: "feature",
    files: [
      {
        path: "src/features/editor/inlineAi/inlineAiContext.ts",
        anchor: "buildInlineAiContextForSend",
      },
      { path: codexSummaryLines, anchor: "buildCodexSummaries" },
      {
        path: "src/features/codex/context/codexExclusionCheck.ts",
        anchor: "confirmCodexSummaries",
      },
    ],
    registryIds: ["inline_ai_stream", "ab_inline"],
  },
  {
    id: "B3",
    surface: "feature",
    files: [
      {
        path: "src/features/editor/beat/buildBeatContext.ts",
        anchor: "buildBeatCodexSummaries",
      },
      { path: codexSummaryLines, anchor: "buildCodexSummaries" },
    ],
    registryIds: ["beat_generation", "beat_alternative"],
  },
  {
    id: "B4",
    surface: "feature",
    files: [
      {
        path: "src/features/map/aiBranchContext.ts",
        anchor: "collectAiBranchSeeds",
      },
      {
        path: "src/features/map/aiBranchContext.ts",
        anchor: "fetchActiveSessionSpotlight",
      },
    ],
    registryIds: ["map_branch"],
  },
  {
    id: "B5",
    surface: "feature",
    files: [
      {
        path: "src/features/post-effect/consistencyPayloadBuilder.ts",
        anchor: "buildCodexPayload",
      },
    ],
    registryIds: ["post_effect_consistency"],
  },
  {
    id: "B6",
    surface: "feature",
    files: [
      {
        path: "src/features/impact-review/snapshot.ts",
        anchor: "buildCodexSnapshot",
      },
      {
        path: "src/features/impact-review/diff.ts",
        anchor: "computeCodexDiff",
      },
      { path: "src/features/impact-review/diff.ts", anchor: "diffPhases" },
      {
        path: "src/features/impact-review/runImpactReview.ts",
        anchor: "runImpactReview",
      },
    ],
    registryIds: ["post_effect_impact_review"],
  },
  {
    id: "B6a",
    stage: 3, // 端末内の検索の入力で、外部の AI へ送らない。
    surface: "feature",
    files: [
      {
        path: "src/features/impact-review/runImpactReview.ts",
        anchor: "runImpactReview",
      },
      {
        path: "src/features/impact-review/narrowing.ts",
        anchor: "narrowCandidateScenes",
      },
    ],
    registryIds: ["semantic_search"],
  },
  {
    id: "B7",
    surface: "feature",
    files: [
      {
        path: "src-tauri/crates/grimodex-db/src/narrative_extraction/nir1_entity_relation.rs",
        anchor: "canonical_codex_text",
      },
    ],
    registryIds: [],
  },
  {
    id: "R-03",
    surface: "feature",
    files: [
      {
        path: "electron/native/grimodex-node/src/nir1_prepared_request.rs",
        anchor: "render_plain_chat_payload_from_material",
      },
    ],
    registryIds: ["nir1_local_generation_writing"],
  },
  {
    id: "C1",
    surface: "index",
    files: [
      {
        path: "src-tauri/crates/grimodex-semantic/src/codex_search.rs",
        anchor: "load_codex_chunk_from_db",
      },
      { path: codexTools, anchor: "searchCodex" },
      { path: codexVisibility, anchor: "dropHiddenCodexRows" },
    ],
    registryIds: ["semantic_search"],
  },
  {
    id: "C2",
    surface: "index",
    files: [
      { path: "src-tauri/crates/grimodex-db/src/fts.rs", anchor: "search_fts" },
      {
        path: "src-tauri/crates/grimodex-db/src/fts/identity_search.rs",
        anchor: "codex_rows",
      },
    ],
    registryIds: [],
  },
  {
    id: "C3",
    surface: "index",
    files: [
      {
        path: "src-tauri/crates/grimodex-semantic/src/codex_index.rs",
        anchor: "read_codex_for_index",
      },
    ],
    registryIds: ["semantic_embedding_index"],
  },
  {
    id: "D1",
    surface: "mcp",
    files: [{ path: mcpDb, anchor: "map_codex_summary" }],
    registryIds: [],
  },
  {
    id: "D2",
    surface: "mcp",
    files: [
      { path: mcpDb, anchor: "get_codex_entry_full" },
      {
        path: "src-tauri/crates/grimodex-mcp/src/tools/codex.rs",
        anchor: "get_codex_entry",
      },
    ],
    registryIds: [],
  },
  {
    id: "D3",
    surface: "mcp",
    files: [{ path: mcpDb, anchor: "search_fts" }],
    registryIds: [],
  },
  {
    id: "D4",
    surface: "mcp",
    files: [{ path: mcpDb, anchor: "search_codex_by_tags" }],
    registryIds: [],
  },
  {
    id: "D5",
    surface: "mcp",
    files: [{ path: mcpDb, anchor: "find_related_entries" }],
    registryIds: [],
  },
  {
    id: "D6",
    surface: "mcp",
    files: [
      {
        path: "src-tauri/crates/grimodex-mcp/src/tools/context.rs",
        anchor: "to_context_entry",
      },
    ],
    registryIds: [],
  },
];

it("概要を読む31経路に一意のIDがあり、用途別の件数が一致する", () => {
  expect(routes).toHaveLength(31);
  expect(new Set(routes.map(({ id }) => id)).size).toBe(31);
  expect(routes.filter((r) => r.stage === 3).map((r) => r.id)).toEqual(["B6a"]);
  const counts = { chat: 13, feature: 9, index: 3, mcp: 6 };
  for (const [surface, count] of Object.entries(counts)) {
    expect(routes.filter((route) => route.surface === surface)).toHaveLength(
      count,
    );
  }
});

it.each(["A3", "A4"])("%s に Context Creator の検索・一覧を含む", (id) => {
  expect(routes.find((route) => route.id === id)?.registryIds).toContain(
    "context_creator",
  );
});

it("B4 に進行中のセッションから概要を読む箇所を含む", () => {
  expect(routes.find((route) => route.id === "B4")?.files).toContainEqual({
    path: "src/features/map/aiBranchContext.ts",
    anchor: "fetchActiveSessionSpotlight",
  });
});

it("B6 の送信差分には現在の概要の判定と段階 ID を渡す", () => {
  const source = readFileSync(
    path.join(repoRoot, "src/features/impact-review/runImpactReview.ts"),
    "utf8",
  );
  expect(source).toMatch(
    /const diffPayload: ImpactDiffPayload = \{[^}]*changes:\s*changesForAi\(\s*changes,\s*phaseSummaryIds,\s*built,\s*lang,?\s*\)/u,
  );
});

const registry = readFileSync(
  path.join(repoRoot, "src/features/ai-verification/aiPathRegistry.ts"),
  "utf8",
);
const registered = new Set(
  Array.from(registry.matchAll(/^\s*id:\s*"([^"]+)"/gmu), (match) => match[1]),
);

it.each(routes)(
  "$id のファイルに定義があり、対応するAI経路が登録されている",
  ({ files, registryIds }) => {
    for (const { path: file, anchor } of files) {
      const source = readFileSync(path.join(repoRoot, file), "utf8").replace(
        /\/\*[\s\S]*?\*\//gu,
        "",
      );
      const definition = new RegExp(
        `^\\s*(?:export |pub )?(?:async )?(?:fn|function|const) +${anchor}\\b`,
        "mu",
      );
      assert(definition.test(source), `${file}: ${anchor}`);
    }
    for (const id of registryIds) assert(registered.has(id), id);
  },
);
