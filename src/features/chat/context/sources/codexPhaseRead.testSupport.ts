import { expect } from "vitest";
import type { CodexEntryPhase } from "@/db/schema";
import type { CodexContextEntry } from "@/features/codex/api";
import { resolveCodexContextsForAi } from "@/features/codex/context/resolveCodexContextsForAi";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";

export function codexPhaseRead(
  projectId: string,
  sceneId: string,
  contextMode: "always" | "mentioned" = "always",
) {
  const timestamps = {
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: 0,
  };
  const entry: CodexContextEntry = {
    ...timestamps,
    id: "person-b",
    projectId,
    parentId: null,
    type: "character",
    name: "人物乙",
    aliases: null,
    excludedAliases: null,
    summary: "基本の情報",
    content: "{}",
    tagsCache: null,
    contextMode,
    childrenBudget: "compact",
    sourceChatMessageId: null,
  };
  const body = "段階の本文";
  const phase = {
    ...timestamps,
    id: "p1",
    entryId: entry.id,
    anchorNodeId: sceneId,
    label: "段階一",
    summaryOverride: "段階の情報",
    contentOverride: JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: body }] }],
    }),
    contextModeOverride: contextMode,
  } satisfies CodexEntryPhase;
  const last = { ...phase, contextModeOverride: "hidden" };
  const detail = {
    entryId: entry.id,
    definitionId: "color",
    fieldType: "text",
    fieldName: "色",
    value: "青色",
  };
  const override = {
    phaseId: phase.id,
    definitionId: detail.definitionId,
    value: "藍色",
  };
  const sceneTimeIndex = buildSceneTimeIndex([]);
  sceneTimeIndex.readingOrder.set(sceneId, 0);
  const resolve = (row: CodexEntryPhase) =>
    resolveCodexContextsForAi({
      entries: [entry],
      phases: [row],
      phaseDetailOverrides: [override],
      anchor: { kind: "scene", sceneId },
      resolutionMode: "reading",
      sceneTimeIndex,
    }).resolvedById.get(entry.id);
  expect(resolve(phase)).toMatchObject({
    contextMode,
    appliedPhaseIds: [phase.id],
  });
  expect(resolve(last)).toMatchObject({ contextMode, appliedPhaseIds: [] });
  return { entry, phase, last, detail, override, body, sceneTimeIndex };
}
