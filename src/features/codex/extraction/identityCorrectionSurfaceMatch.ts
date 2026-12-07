import type { IdentityCorrectionSurfaceResolution } from "../../../../electron/shared/ipcContract";
import {
  matchExistingEntity,
  type ExistingEntityCatalogRecord,
} from "./existingEntityMatcher";
import {
  resolveEntityType,
  type KnowledgeTypeCatalogRecord,
} from "./entityResolver";

export function matchIdentityCorrectionSurface(
  surface: string,
  appearsAsProperName: boolean,
  catalog: readonly ExistingEntityCatalogRecord[],
  typeCatalog: readonly KnowledgeTypeCatalogRecord[],
  resolution?: IdentityCorrectionSurfaceResolution,
) {
  const exclusions = resolution?.byScene.some(
    ({ outcome }) => outcome.kind !== "bound",
  )
    ? resolution.excludedEntries
    : undefined;
  const ruleByEntryId = new Map(
    exclusions?.map(({ entryId, ruleRevisionId }) => [entryId, ruleRevisionId]),
  );
  const excludedRuleRevisionIds = new Set<string>();
  const eligibleCatalog = ruleByEntryId.size
    ? catalog.filter(({ sourceKey }) => {
        const ruleId = ruleByEntryId.get(sourceKey);
        if (!ruleId) return true;
        excludedRuleRevisionIds.add(ruleId);
        return false;
      })
    : catalog;

  const match = (entries: readonly ExistingEntityCatalogRecord[]) => {
    const existingResolution = matchExistingEntity(
      { surfaces: [surface] },
      entries,
    );
    const typeResolution = resolveEntityType({
      existingResolution,
      existingCatalog: entries,
      typeCatalog,
      coarseClass: appearsAsProperName ? "person" : "unknown",
    });
    return {
      typeRef:
        typeResolution.status === "resolved"
          ? typeResolution.typeRef
          : undefined,
      existingRef:
        existingResolution.status === "resolved"
          ? existingResolution.ref
          : undefined,
      existingCandidates:
        existingResolution.status === "ambiguous"
          ? existingResolution.candidates
          : undefined,
    };
  };

  return {
    fields: match(eligibleCatalog),
    excludedRuleRevisionIds: [...excludedRuleRevisionIds].sort(),
    matchWithoutExclusions: excludedRuleRevisionIds.size
      ? () => match(catalog)
      : undefined,
  };
}
