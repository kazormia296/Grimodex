import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { CodexEntryPhase } from "../../../db/schema.js";
import type { TreeNodeData } from "../../tree/types.js";
import { resolveCodexState } from "../phaseResolver.js";
import {
  decideCodexAiVisibility,
  listEntryIdsClosedForAi,
  type CodexResolutionState,
} from "./codexAiVisibility.js";
import { isCodexContextModeHiddenFromAi } from "./codexVisibilityPolicy.js";
import {
  resolveCodexContexts,
  type ResolvableCodexContextEntry,
} from "./resolvedCodexContext.js";
import { buildSceneTimeIndex } from "./sceneTimeIndex.js";

interface PhaseHiddenScopeCase {
  id: string;
  scenes: { sceneId: string; sortOrder: string; rawStoryKey: string | null }[];
  entries: ResolvableCodexContextEntry[];
  phases: Omit<CodexEntryPhase, "contentOverride" | "updatedAt" | "version">[];
  queries: {
    sceneId: string | null;
    resolution: CodexResolutionState;
    expectedTs: {
      hidden: string[];
      chat: Record<string, string | null>;
      agent: Record<string, { summary: string | null; released: boolean }>;
    };
  }[];
  expectedMcp?: { list: string[]; get: Record<string, string[] | null> };
}

const fixture = JSON.parse(
  readFileSync(
    "src-tauri/crates/grimodex-mcp/tests/fixtures/phase-hidden-scope-cases.json",
    "utf8",
  ),
) as { schemaVersion: number; cases: PhaseHiddenScopeCase[] };

function scene(
  projectId: string,
  value: PhaseHiddenScopeCase["scenes"][number],
): TreeNodeData {
  return {
    id: value.sceneId,
    projectId,
    parentId: null,
    nodeType: "scene",
    title: value.sceneId,
    synopsis: null,
    intent: null,
    sortOrder: value.sortOrder,
    status: null,
    storyTimeOrder: value.rawStoryKey,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function phase(row: PhaseHiddenScopeCase["phases"][number]): CodexEntryPhase {
  return {
    ...row,
    contentOverride: null,
    updatedAt: row.createdAt,
    version: 0,
  };
}

it("uses schema version 1 and the agreed MCP field types", () => {
  expect(fixture.schemaVersion).toBe(1);
  for (const value of fixture.cases) {
    if (!Object.hasOwn(value, "expectedMcp")) continue;
    const mcp = value.expectedMcp!;
    expect(Object.keys(mcp).sort()).toEqual(["get", "list"]);
    expect(Array.isArray(mcp.list)).toBe(true);
    expect(mcp.list.every((id) => typeof id === "string")).toBe(true);
    expect(mcp.get).toEqual(expect.any(Object));
    expect(Array.isArray(mcp.get)).toBe(false);
    for (const ids of Object.values(mcp.get)) {
      if (ids === null) continue;
      expect(Array.isArray(ids)).toBe(true);
      expect(ids.every((id) => typeof id === "string")).toBe(true);
    }
  }
});

it.each(
  fixture.cases.flatMap((value) =>
    value.queries.map((query) => ({
      value,
      query,
      name: `${value.id} / ${query.sceneId ?? "no scene"} / ${
        query.resolution.kind === "resolved"
          ? query.resolution.mode
          : query.resolution.kind
      }`,
    })),
  ),
)("$name", ({ value, query }) => {
  const index = buildSceneTimeIndex(
    value.scenes.map((item) => scene(value.id, item)),
  );
  const phases = value.phases.map(phase);
  const decision = decideCodexAiVisibility({
    entries: value.entries,
    phases,
    sceneId: query.sceneId,
    sceneTimeIndex: index,
    resolutionMode: query.resolution,
  });
  expect([...decision.hidden].sort(), "Agent hidden ids").toEqual(
    [...query.expectedTs.hidden].sort(),
  );
  const agent = Object.fromEntries(
    [...decision.texts].map(([id, { summary, released }]) => [
      id,
      { summary, released },
    ]),
  );
  expect(agent, "Agent summaries and releases").toEqual(query.expectedTs.agent);

  const chat: Record<string, string | null> = {};
  if (query.resolution.kind === "resolved") {
    const { mode } = query.resolution;
    const anchor = query.sceneId
      ? ({ kind: "scene", sceneId: query.sceneId } as const)
      : ({ kind: "base" } as const);
    const phasesByEntry = new Map(
      value.entries.map(({ id }) => [
        id,
        phases.filter(({ entryId }) => entryId === id),
      ]),
    );
    const closedIds = listEntryIdsClosedForAi({
      anchor,
      sceneTimeIndex: index,
      phasesByEntry,
    });
    for (const entry of value.entries) {
      const state = resolveCodexState(
        entry,
        phasesByEntry.get(entry.id) ?? [],
        new Map(),
        new Map(),
        anchor,
        index,
        mode,
        { foldForAi: true },
      );
      if (
        !closedIds.has(entry.id) &&
        !isCodexContextModeHiddenFromAi(state.contextMode)
      ) {
        chat[entry.id] = state.summary;
      }
    }
  }
  expect(chat, "chat summaries").toEqual(query.expectedTs.chat);
});

it("R10 / example 6: latest omits hidden Phase text, details and history ids", () => {
  const value = fixture.cases.find(
    ({ id }) => id === "R10-example-6-latest-skips-hidden-phase-history",
  )!;
  const [base] = value.entries;
  const result = resolveCodexContexts({
    entries: value.entries,
    phases: value.phases.map((row) => ({
      ...phase(row),
      contentOverride: row.id === "secret" ? "secret body" : null,
    })),
    baseDetailsByEntry: new Map([[base.id, new Map([["name", "base name"]])]]),
    phaseDetailOverrides: [
      { phaseId: "secret", definitionId: "name", value: "secret name" },
    ],
    anchor: { kind: "latest" },
    sceneTimeIndex: buildSceneTimeIndex(
      value.scenes.map((item) => scene(value.id, item)),
    ),
    resolutionMode: "reading",
  });
  expect(result.resolvedById.get(base.id)).toMatchObject({
    summary: base.summary,
    content: base.content,
    contextMode: "always",
    detailValues: new Map([["name", "base name"]]),
    appliedPhaseIds: ["public"],
    activePhaseId: "public",
    activePhaseLabel: "public",
  });
});
