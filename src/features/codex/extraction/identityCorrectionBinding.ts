/**
 * 訂正の規則（「この表記は項目 X」）で提案の結び先を差し替える部分。
 * 規則を読むのは Native で、ここは項目 ID を抽出の名簿の参照に直して、
 * 版の payload の binding だけを差し替える。
 */
import type { BindCodexEntityPayload } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import type { IdentityCorrectionSurfaceResolution } from "../../../../electron/shared/ipcContract";
import type { CodexStructureCatalogSnapshot } from "../codexStructureExtractionStore";

export const MAX_RULE_REVISIONS_PER_ITEM = 16;

export type IdentityCorrectionRuleSummary =
  | {
      readonly kind: "rule";
      readonly entryId: string;
      readonly ruleRevisionIds: readonly string[];
    }
  | {
      readonly kind: "conflict" | "scene-split";
      readonly ruleRevisionIds: readonly string[];
    };

export function summarizeRuleOutcome(
  byScene: IdentityCorrectionSurfaceResolution["byScene"],
): IdentityCorrectionRuleSummary | null {
  const ruleRevisionIds: string[] = [];
  const addRevisionId = (revisionId: string) => {
    if (
      !ruleRevisionIds.includes(revisionId) &&
      ruleRevisionIds.length < MAX_RULE_REVISIONS_PER_ITEM
    ) {
      ruleRevisionIds.push(revisionId);
    }
  };

  for (const { outcome } of byScene) {
    if (outcome.kind === "bound") addRevisionId(outcome.ruleRevisionId);
    if (outcome.kind === "conflict") {
      for (const revisionId of outcome.ruleRevisionIds)
        addRevisionId(revisionId);
    }
  }

  if (byScene.some(({ outcome }) => outcome.kind === "conflict")) {
    return { kind: "conflict", ruleRevisionIds };
  }

  const boundOutcomes = byScene.flatMap(({ outcome }) =>
    outcome.kind === "bound" ? [outcome] : [],
  );
  if (boundOutcomes.length === 0) return null;

  const entryId = boundOutcomes[0]!.entryId;
  if (
    boundOutcomes.length !== byScene.length ||
    boundOutcomes.some((outcome) => outcome.entryId !== entryId)
  ) {
    return { kind: "scene-split", ruleRevisionIds };
  }

  return { kind: "rule", entryId, ruleRevisionIds };
}

/** 規則が指す項目の、この抽出の名簿での参照。名簿に無ければ null（規則なしとして扱う）。 */
export function catalogRefForEntry(
  catalog: CodexStructureCatalogSnapshot,
  entryId: string,
): string | null {
  return (
    catalog.entities.find((entity) => entity.sourceKey === entryId)?.ref ?? null
  );
}

export function isBoundToRef(
  payload: BindCodexEntityPayload,
  entityRef: string,
): boolean {
  return (
    payload.binding.kind === "bind-existing" &&
    payload.binding.entityRef === entityRef
  );
}

/**
 * binding だけを差し替える。別名と要約は運ばないので、承認しても項目は書き換わらない。
 * Native はこの形（親の版の binding だけが違う）でないと適用の記録を受け付けない。
 */
export function bindPayloadToRuleEntry(
  payload: BindCodexEntityPayload,
  entityRef: string,
): BindCodexEntityPayload & {
  readonly binding: Extract<
    BindCodexEntityPayload["binding"],
    { readonly kind: "bind-existing" }
  >;
} {
  return {
    ...payload,
    binding: {
      kind: "bind-existing",
      entityRef,
      enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
    },
  };
}
