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
import { resolveCodexContextRows } from "../context/sources/codexContextIndex";

export function resolveRelationPathTemporalInput(): {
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
  const entries = await listCodexEntriesForContextByIds(projectId, entryIds);
  const phases = await listPhasesByEntryIds(entries.map(({ id }) => id));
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
