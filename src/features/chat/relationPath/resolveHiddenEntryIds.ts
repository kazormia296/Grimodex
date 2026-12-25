import { useChatStore } from "@/features/chat/chatStore";
import { listCodexEntriesForContextByIds } from "@/features/codex/api";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { listPhasesByEntryIds } from "@/features/codex/phaseApi";
import type {
  SceneTimeIndex,
  TemporalAnchor,
} from "@/features/codex/phaseResolver";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { createEntryExclusionWatch } from "@/features/codex/context/codexExclusionCheck";
import {
  nonSceneTemporalAnchor,
  scopeForInput,
} from "../context/sources/nonSceneContextSource";
import { resolveCodexContextRows } from "../context/sources/codexContextIndex";

export function resolveRelationPathTemporalInput(): {
  anchor: TemporalAnchor;
  temporalResolution: {
    sceneTimeIndex: SceneTimeIndex;
    resolutionMode: unknown;
  };
} {
  const { chatScope, activeSceneId, threadFocusOverride, scopeAnchorId } =
    useChatStore.getState();
  const phaseState = usePhaseStore.getState();
  return {
    anchor: nonSceneTemporalAnchor({
      scope: scopeForInput({
        threadFocus: threadFocusOverride,
        chatScope,
        scopeAnchorId,
      }),
      activeSceneId,
    }),
    temporalResolution: {
      sceneTimeIndex: phaseState.sceneTimeIndex,
      resolutionMode: readAiPhaseModeValue(phaseState),
    },
  };
}

/** 時期による除外を画面表示用に解決する。 */
export function resolveConnectionsTemporalInput(): {
  anchor: TemporalAnchor;
  temporalResolution: {
    sceneTimeIndex: SceneTimeIndex;
    resolutionMode: unknown;
  };
} {
  const { chatScope, activeSceneId } = useChatStore.getState();
  const phaseState = usePhaseStore.getState();
  return {
    anchor:
      chatScope === "codex"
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
  const exclusionWatch = createEntryExclusionWatch(entryIds);
  const assertSettled = (phaseIds: readonly string[] = []) => {
    if (exclusionWatch.unsettled(phaseIds) || exclusionWatch.changed())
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

export async function resolveConnectionHiddenEntryIds(
  projectId: string,
  entryIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (entryIds.length === 0) return new Set();
  const { anchor, temporalResolution } = resolveConnectionsTemporalInput();
  const { projectEpoch } = usePhaseStore.getState();
  const exclusionWatch = createEntryExclusionWatch(entryIds);
  const assertSettled = (phaseIds: readonly string[] = []) => {
    if (exclusionWatch.unsettled(phaseIds) || exclusionWatch.changed())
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
