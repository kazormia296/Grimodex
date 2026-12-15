import { expect, vi } from "vitest";
import { CodexContextReadError, stripCodexContent } from "./codexContextIndex";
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

export function contextReadSequence(step: string) {
  const { entry, phase, last, override, detail, sceneTimeIndex } =
    codexPhaseRead("project-1", "scene-1");
  const row = stripCodexContent(entry);
  const deps = {
    listCodexContextMetadata: vi.fn(async () => [row]),
    listCodexEntriesByIds: vi.fn(async () => [entry]),
    listPhases: vi.fn(async () => [phase]),
    listPhaseDetailOverrides: vi.fn(async () => [override]),
    listRawDetailValues: vi.fn(async () => [detail]),
    listCodexContextSnapshot: vi.fn(async () => {
      if (step === "取得") throw new Error("snapshot");
      if (step === "項目")
        return {
          entries: [{ ...row, contextMode: "hidden" }],
          phases: [{ ...phase, contextModeOverride: null }],
        };
      return { entries: [row], phases: [step === "Phase" ? last : phase] };
    }),
    getTemporalResolution: () => {
      if (step === "解決" && deps.listCodexContextSnapshot.mock.calls.length)
        throw new Error("resolution");
      return { sceneTimeIndex, resolutionMode: "reading" };
    },
  };
  async function check(result: Promise<unknown>) {
    if (step === "同じ指定") await expect(result).resolves.toBeDefined();
    else await expect(result).rejects.toBeInstanceOf(CodexContextReadError);
    expect(deps.listCodexContextSnapshot).toHaveBeenCalledExactlyOnceWith(
      entry.projectId,
    );
    expect(deps.listCodexContextMetadata).toHaveBeenCalledOnce();
    expect(deps.listCodexEntriesByIds).toHaveBeenCalledOnce();
    for (const read of [
      deps.listPhases,
      deps.listPhaseDetailOverrides,
      deps.listRawDetailValues,
    ]) {
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.invocationCallOrder[1]).toBeLessThan(
        deps.listCodexContextSnapshot.mock.invocationCallOrder[0],
      );
    }
  }
  return { deps, check };
}
