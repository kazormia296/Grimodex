import { useChatStore } from "@/features/chat/chatStore";
import {
  entryExclusionGeneration,
  isEntryExclusionPending,
  isEntryUnverified,
} from "@/features/codex/entryExclusion";
import { listCodexEntriesForContextByIds } from "@/features/codex/api";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { listPhasesByEntryIds } from "@/features/codex/phaseApi";
import { capturePhaseExclusionCheck } from "@/features/codex/phaseExclusion";
import type {
  SceneTimeIndex,
  TemporalAnchor,
} from "@/features/codex/phaseResolver";
import {
  hasUnverifiedPhaseList,
  usePhaseStore,
} from "@/features/codex/phaseStore";
import { isPhaseExclusionPending } from "@/features/codex/phaseExclusion";
import { resolveCodexContextRows } from "../context/sources/codexContextIndex";

export function resolveRelationPathTemporalInput(): {
  anchor: TemporalAnchor;
  temporalResolution: {
    sceneTimeIndex: SceneTimeIndex;
    resolutionMode: unknown;
  };
} {
  const { chatScope, activeSceneId, threadFocusOverride } =
    useChatStore.getState();
  const phaseState = usePhaseStore.getState();
  return {
    anchor:
      chatScope === "codex" && !threadFocusOverride
        ? { kind: "latest" }
        : activeSceneId
          ? { kind: "scene", sceneId: activeSceneId }
          : { kind: "base" },
    temporalResolution: {
      sceneTimeIndex: phaseState.sceneTimeIndex,
      resolutionMode: readAiPhaseModeValue(phaseState),
    },
  };
}

export async function resolveHiddenEntryIds(
  projectId: string,
  entryIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (entryIds.length === 0) return new Set();
  const { anchor, temporalResolution } = resolveRelationPathTemporalInput();
  const { projectEpoch } = usePhaseStore.getState();
  const phaseUnsettled = capturePhaseExclusionCheck();
  const generations = entryIds.map(entryExclusionGeneration);
  const assertSettled = (phaseIds: readonly string[] = []) => {
    if (
      hasUnverifiedPhaseList(entryIds) ||
      entryIds.some(
        (id, index) =>
          isEntryExclusionPending(id) ||
          isEntryUnverified(id) ||
          generations[index] !== entryExclusionGeneration(id),
      ) ||
      phaseIds.some((id) => phaseUnsettled(id) || isPhaseExclusionPending(id))
    )
      throw new Error("Codex exclusion changed during relation path read");
  };
  assertSettled();
  const entries = await listCodexEntriesForContextByIds(projectId, entryIds);
  const phases = await listPhasesByEntryIds(entries.map(({ id }) => id));
  assertSettled(phases.map(({ id }) => id));
  if (usePhaseStore.getState().projectEpoch !== projectEpoch)
    throw new Error("Project changed during relation path read");
  const { resolvedById } = resolveCodexContextRows(
    entries,
    phases,
    anchor,
    temporalResolution,
  );
  const hidden = new Set<string>();
  for (const id of entryIds) {
    const resolved = resolvedById.get(id);
    if (!resolved || isCodexContextModeHiddenFromAi(resolved.contextMode))
      hidden.add(id);
  }
  return hidden;
}
