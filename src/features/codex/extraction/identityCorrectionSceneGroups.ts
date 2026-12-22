import type { IdentityCorrectionSurfaceResolution } from "../../../../electron/shared/ipcContract";
import type {
  CodexReviewEvidenceQuote,
  CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import {
  catalogRefForEntry,
  summarizeRuleOutcome,
  type IdentityCorrectionRuleSummary,
} from "./identityCorrectionBinding";
import type { matchIdentityCorrectionSurface } from "./identityCorrectionSurfaceMatch";

type SceneResolution = IdentityCorrectionSurfaceResolution["byScene"][number];
type SceneGroup = {
  sceneIds: string[];
  byScene: SceneResolution[];
};

export function identityCorrectionScenesCoverOccurrences(
  occurrenceSceneIds: readonly (string | null)[],
  byScene: IdentityCorrectionSurfaceResolution["byScene"],
): boolean {
  if (occurrenceSceneIds.length === 0) {
    return false;
  }
  if (occurrenceSceneIds.some((id) => id === null)) return false;
  const expected = new Set(
    occurrenceSceneIds.filter((id): id is string => id !== null),
  );
  if (expected.size === 0) return false;
  const resolved = new Set(
    byScene.flatMap(({ sceneId }) => (sceneId ? [sceneId] : [])),
  );
  return (
    resolved.size === expected.size &&
    byScene.every(({ sceneId }) => sceneId !== null) &&
    [...expected].every((sceneId) => resolved.has(sceneId))
  );
}

export type IdentityCorrectionSeedBinding = {
  readonly summary: IdentityCorrectionRuleSummary | null;
  readonly entityRef: string | null;
  readonly sceneIds: readonly string[];
  readonly byScene?: IdentityCorrectionSurfaceResolution["byScene"];
  readonly excludedRuleRevisionIds?: readonly string[];
  readonly matchWithoutExclusions?: ReturnType<
    typeof matchIdentityCorrectionSurface
  >["matchWithoutExclusions"];
};

export type IdentityCorrectionSeedGroupInput<
  TSeed extends {
    readonly existingRef?: string;
    readonly evidence?: readonly CodexReviewEvidenceQuote[];
  },
> = {
  readonly seed: TSeed;
  readonly binding: IdentityCorrectionSeedBinding;
  readonly relationEvidence?: readonly CodexReviewEvidenceQuote[];
};

export function splitIdentityCorrectionSeedGroups<
  TSeed extends {
    readonly existingRef?: string;
    readonly evidence?: readonly CodexReviewEvidenceQuote[];
  },
>(
  items: readonly IdentityCorrectionSeedGroupInput<TSeed>[],
  catalog: CodexStructureCatalogSnapshot,
): IdentityCorrectionSeedGroupInput<TSeed>[] {
  return items.flatMap((item) => {
    const { seed, binding, relationEvidence } = item;
    const byScene = binding.byScene;
    const evidence = seed.evidence;
    if (
      !byScene ||
      !evidence?.length ||
      !identityCorrectionScenesCoverOccurrences(
        evidence.map(({ sceneId }) => sceneId ?? null),
        byScene,
      )
    ) {
      return [item];
    }
    const groups = groupIdentityCorrectionScenes(
      byScene,
      catalog,
      seed.existingRef ?? null,
    );
    if (!groups) return [item];

    return groups.map((group) => {
      const summary = summarizeRuleOutcome(group.byScene);
      const entityRef =
        summary?.kind === "rule"
          ? catalogRefForEntry(catalog, summary.entryId)
          : null;
      const sceneIds = new Set(group.sceneIds);
      const usesFallback = group.byScene.some(
        ({ outcome }) => outcome.kind === "none",
      );
      return {
        seed: {
          ...seed,
          ...(usesFallback ? undefined : binding.matchWithoutExclusions?.()),
          evidence: evidence.filter(
            ({ sceneId }) => sceneId !== undefined && sceneIds.has(sceneId),
          ),
        },
        binding: {
          summary:
            summary?.kind === "rule" && entityRef === null ? null : summary,
          entityRef,
          sceneIds: group.sceneIds,
          byScene: group.byScene,
          ...(usesFallback && binding.excludedRuleRevisionIds
            ? { excludedRuleRevisionIds: binding.excludedRuleRevisionIds }
            : {}),
        },
        relationEvidence: relationEvidence?.filter(
          ({ sceneId }) => sceneId !== undefined && sceneIds.has(sceneId),
        ),
      };
    });
  });
}

export function groupIdentityCorrectionScenes(
  byScene: IdentityCorrectionSurfaceResolution["byScene"],
  catalog: CodexStructureCatalogSnapshot,
  fallbackRef: string | null,
): SceneGroup[] | null {
  if (
    byScene.length === 0 ||
    byScene.some(
      ({ sceneId, outcome }) => sceneId === null || outcome.kind === "conflict",
    )
  ) {
    return null;
  }

  const unboundKey = Symbol("unbound");
  const groups = new Map<string | symbol, SceneGroup>();
  for (const scene of byScene) {
    const ref =
      scene.outcome.kind === "bound"
        ? catalogRefForEntry(catalog, scene.outcome.entryId)
        : null;
    const key = ref ?? fallbackRef ?? unboundKey;
    const group = groups.get(key) ?? { sceneIds: [], byScene: [] };
    group.sceneIds.push(scene.sceneId!);
    group.byScene.push(
      scene.outcome.kind === "bound" && ref === null
        ? { ...scene, outcome: { kind: "none" } }
        : scene,
    );
    groups.set(key, group);
  }

  return groups.size > 1 ? [...groups.values()] : null;
}
