import type { CodexEntryPhase } from "./readDomain/db/schema.js";
import { isCodexContextModeHiddenFromAi } from "./readDomain/features/codex/context/codexVisibilityPolicy.js";
import type { ResolvableCodexContextEntry } from "./readDomain/features/codex/context/resolvedCodexContext.js";
import type {
  PhaseResolutionMode,
  SceneTimeIndex,
} from "./readDomain/features/codex/context/sceneTimeIndex.js";
import { resolveCodexState } from "./readDomain/features/codex/phaseResolver.js";

/** 対象なしの会話の再開だけ、作者が見る最後の状態も確かめる。 */
export function resumeLatestHiddenIds(
  entries: readonly ResolvableCodexContextEntry[],
  phases: readonly CodexEntryPhase[],
  sceneTimeIndex: SceneTimeIndex,
  mode: PhaseResolutionMode,
): Set<string> {
  const byEntry = new Map<string, CodexEntryPhase[]>();
  for (const phase of phases) {
    const group = byEntry.get(phase.entryId) ?? [];
    group.push(phase);
    byEntry.set(phase.entryId, group);
  }
  const hidden = new Set<string>();
  for (const entry of entries) {
    const state = resolveCodexState(
      entry,
      byEntry.get(entry.id) ?? [],
      new Map(),
      new Map(),
      { kind: "latest" },
      sceneTimeIndex,
      mode,
    );
    if (isCodexContextModeHiddenFromAi(state.contextMode)) hidden.add(entry.id);
  }
  return hidden;
}
