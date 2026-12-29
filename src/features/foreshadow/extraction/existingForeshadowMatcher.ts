import type {
  ForeshadowExistingResolution,
  ForeshadowThreadCore,
  ForeshadowThreadHypothesisPayload,
} from "@/features/narrative-extraction/ir/inferences/foreshadowThreadHypothesis";
import type { ForeshadowReviewHypothesis } from "./foreshadowHypothesisAdapter";

export type ExistingForeshadowRef = `FS${string}`;

export interface ExistingForeshadowCatalogRecord {
  readonly ref: ExistingForeshadowRef;
  readonly title: string;
  readonly coreBridgeKind: ForeshadowThreadCore["bridgeKind"];
  readonly setupDocumentRefs: readonly string[];
  readonly payoffDocumentRef: string | null;
  readonly payoffConfirmed: boolean;
  readonly applicationProvenanceKeys?: readonly string[];
}

export interface MatchExistingForeshadowInput {
  readonly titleSuggestion: string;
  readonly coreBridgeKind: ForeshadowThreadCore["bridgeKind"];
  readonly setupDocumentRefs: readonly string[];
  readonly payoffDocumentRef: string | null;
  readonly provenanceKeys?: readonly string[];
}

function normalizeTitle(title: string): string {
  return title.trim().normalize("NFC").toLocaleLowerCase("und");
}

function hasOverlap(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const rightSet = new Set(right);
  return left.some((item) => rightSet.has(item));
}

/**
 * Deterministic existing-foreshadow match.
 * - Application Provenance hit → resolved
 * - Title + bridge kind + ≥1 shared setup doc → resolved
 * - Setup+payoff already present on record → already-satisfied
 * - Title-only → ambiguous (NEVER auto-bind)
 * - Otherwise → none
 */
export function matchExistingForeshadow(
  input: MatchExistingForeshadowInput,
  catalog: readonly ExistingForeshadowCatalogRecord[],
): ForeshadowExistingResolution {
  const provenance = new Set(input.provenanceKeys ?? []);

  for (const record of catalog) {
    const keys = record.applicationProvenanceKeys ?? [];
    if (keys.length > 0 && keys.some((key) => provenance.has(key))) {
      return {
        status: "resolved",
        ref: record.ref,
        method: "application-provenance",
      };
    }
  }

  const targetTitle = normalizeTitle(input.titleSuggestion);
  const titleMatches = catalog.filter(
    (record) => normalizeTitle(record.title) === targetTitle,
  );
  if (titleMatches.length === 0) {
    return { status: "none" };
  }

  for (const record of titleMatches) {
    const setupOverlap = hasOverlap(
      record.setupDocumentRefs,
      input.setupDocumentRefs,
    );
    const payoffMatch =
      record.payoffDocumentRef != null &&
      record.payoffDocumentRef === input.payoffDocumentRef;
    if (
      record.coreBridgeKind === input.coreBridgeKind &&
      setupOverlap &&
      record.payoffConfirmed &&
      payoffMatch
    ) {
      return {
        status: "already-satisfied",
        ref: record.ref,
        reason: "setup-and-payoff-present",
      };
    }
  }

  const overlapMatch = titleMatches.find(
    (record) =>
      record.coreBridgeKind === input.coreBridgeKind &&
      hasOverlap(record.setupDocumentRefs, input.setupDocumentRefs),
  );
  if (overlapMatch) {
    return {
      status: "resolved",
      ref: overlapMatch.ref,
      method: "core-and-marker-overlap",
    };
  }

  return {
    status: "ambiguous",
    candidates: titleMatches.map((record) => ({
      ref: record.ref,
      score: record.coreBridgeKind === input.coreBridgeKind ? 0.6 : 0.4,
      reasons:
        record.coreBridgeKind === input.coreBridgeKind
          ? ["name-only", "bridge-kind-match"]
          : ["name-only"],
    })),
  };
}

export function distinctDocumentRefs(
  hypothesis: ForeshadowThreadHypothesisPayload,
): readonly string[] {
  const refs = new Set<string>();
  for (const marker of hypothesis.setupMarkerCandidates) {
    refs.add(marker.documentRef);
  }
  for (const marker of hypothesis.payoffMarkerCandidates) {
    refs.add(marker.documentRef);
  }
  return [...refs];
}

export interface ForeshadowMatchedHypothesis extends ForeshadowReviewHypothesis {
  readonly authorChoice?: "create-new-chosen";
}

type HypothesisId = ForeshadowThreadHypothesisPayload["threadId"];

interface ReviewMatchInput {
  readonly items: readonly ForeshadowReviewHypothesis[];
  readonly catalog: readonly ExistingForeshadowCatalogRecord[];
  readonly refByForeshadowId: ReadonlyMap<string, ExistingForeshadowRef>;
  readonly choices?: ReadonlyMap<
    number,
    { kind: "existing"; ref: ExistingForeshadowRef } | { kind: "new" }
  >;
  readonly createNewHypothesisIds?: ReadonlySet<HypothesisId>;
  readonly provenanceKeys?: ReadonlyMap<number, readonly string[]>;
}

type UnappliedChoice =
  | { hypothesisId: HypothesisId; reason: "unknown-hypothesis" }
  | {
      acceptedIndex: number;
      reason:
        | "unknown-accepted-index"
        | "missing-existing-ref"
        | "conflicting-choices";
    };

function reviewResolution(
  { hypothesis, source }: ForeshadowReviewHypothesis,
  input: ReviewMatchInput,
  requireReview: boolean,
): ForeshadowExistingResolution {
  const title = normalizeTitle(hypothesis.titleSuggestion);
  const setups = hypothesis.setupMarkerCandidates.map(
    (marker) => marker.documentRef,
  );
  const keys = input.provenanceKeys?.get(source.acceptedIndex) ?? [];
  const id = source.candidate.existingForeshadowId;
  const hintRef =
    id === undefined ? undefined : input.refByForeshadowId.get(id);
  // catalog に行が無い ref は手掛かりとして扱わない（候補にも判定にも使わない）。
  const hint =
    hintRef !== undefined && input.catalog.some(({ ref }) => ref === hintRef)
      ? hintRef
      : undefined;
  const strong: {
    record: ExistingForeshadowCatalogRecord;
    method: "application-provenance" | "core-and-marker-overlap";
  }[] = [];
  const candidates: {
    ref: ExistingForeshadowRef;
    score: number;
    reasons: string[];
  }[] = [];

  for (const record of input.catalog) {
    const sameTitle = normalizeTitle(record.title) === title;
    const provenance = hasOverlap(record.applicationProvenanceKeys ?? [], keys);
    if (
      provenance ||
      (sameTitle && hasOverlap(record.setupDocumentRefs, setups))
    ) {
      const method = provenance
        ? "application-provenance"
        : "core-and-marker-overlap";
      strong.push({ record, method });
      candidates.push({ ref: record.ref, score: 1, reasons: [method] });
    } else if (sameTitle) {
      candidates.push({ ref: record.ref, score: 0.4, reasons: ["name-only"] });
    }
  }

  if (!requireReview && strong.length === 1) {
    const { record, method } = strong[0];
    // 返事の id が別の行を指す時は、確定済みでも既に満たした扱いにしない。
    if (
      (!hint || hint === record.ref) &&
      record.payoffConfirmed &&
      hypothesis.payoffMarkerCandidates.some(
        (marker) => marker.documentRef === record.payoffDocumentRef,
      )
    ) {
      return {
        status: "already-satisfied",
        ref: record.ref,
        reason: "setup-and-payoff-present",
      };
    }
    // 一件でも作者確認前の候補。結び付けや更新の許可ではない。
    if (!hint || hint === record.ref)
      return { status: "resolved", ref: record.ref, method };
  }
  if (hint) {
    const match = candidates.find(({ ref }) => ref === hint);
    if (match) match.reasons.push("ai-suggested");
    else candidates.push({ ref: hint, score: 0, reasons: ["ai-suggested"] });
  }
  return candidates.length || requireReview
    ? { status: "ambiguous", candidates }
    : { status: "none" };
}

export function matchForeshadowReviewHypotheses(
  input: ReviewMatchInput,
): readonly ForeshadowMatchedHypothesis[] {
  return matchForeshadowReviewHypothesesWithDiagnostics(input).items;
}

// 対象の仮説が残っていない指定も、仮説の列を増減させず別に返す。
export function matchForeshadowReviewHypothesesWithDiagnostics(
  input: ReviewMatchInput,
): {
  readonly items: readonly ForeshadowMatchedHypothesis[];
  readonly unappliedChoices: readonly UnappliedChoice[];
} {
  const unappliedChoices: UnappliedChoice[] = [];
  const remainingIndices = new Set(input.choices?.keys());
  const remainingIds = new Set(input.createNewHypothesisIds);
  const items = input.items.map((item): ForeshadowMatchedHypothesis => {
    const { source, hypothesis, meetsExistingMinimum } = item;
    const { acceptedIndex } = source;
    remainingIndices.delete(acceptedIndex);
    remainingIds.delete(hypothesis.threadId);
    const choice = input.choices?.get(acceptedIndex);
    const createNew =
      input.createNewHypothesisIds?.has(hypothesis.threadId) ||
      choice?.kind === "new";
    let existingResolution: ForeshadowExistingResolution;
    if (choice?.kind === "existing") {
      if (!createNew && input.catalog.some(({ ref }) => ref === choice.ref)) {
        existingResolution = {
          status: "resolved",
          ref: choice.ref,
          method: "user-confirmed",
        };
      } else {
        unappliedChoices.push({
          acceptedIndex,
          reason: createNew ? "conflicting-choices" : "missing-existing-ref",
        });
        existingResolution = reviewResolution(item, input, true);
      }
    } else if (createNew) {
      existingResolution = { status: "none" };
    } else {
      existingResolution = reviewResolution(item, input, false);
    }
    return {
      source,
      meetsExistingMinimum,
      hypothesis: { ...hypothesis, existingResolution },
      ...(createNew &&
        choice?.kind !== "existing" && { authorChoice: "create-new-chosen" }),
    };
  });
  for (const acceptedIndex of remainingIndices) {
    unappliedChoices.push({ acceptedIndex, reason: "unknown-accepted-index" });
  }
  for (const hypothesisId of remainingIds) {
    unappliedChoices.push({ hypothesisId, reason: "unknown-hypothesis" });
  }
  return { items, unappliedChoices };
}
