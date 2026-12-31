import type { RawEvidenceReference } from "../../evidence/types";
import type { KnowledgePhaseRef } from "@/features/codex/extraction/existingPhaseMatcher";
import type { NarrativeAssertionContext } from "./eventOccurrence";
import type { EntityReference, ObservationBase } from "./entityIdentity";
import type {
  StateAssertionPayload,
  StateAssertionValue,
} from "./stateAssertion";

const MAX_QUOTE_LENGTH = 4_096;

export interface AuthorPhaseQuotePosition {
  readonly sourceRef: RawEvidenceReference["sourceRef"];
  readonly start: number;
  readonly end: number;
}

export type AuthorPhaseTemporalSelection = "recalled" | "unknown" | "current";

export interface AuthorPhaseObservationInput {
  readonly phaseId: KnowledgePhaseRef;
  readonly itemId: string;
  readonly subject: EntityReference;
  readonly quote?: string;
  readonly quotePosition: AuthorPhaseQuotePosition;
  readonly previousValue: StateAssertionValue | null;
  readonly nextValue: StateAssertionValue;
  readonly temporalSelection?: AuthorPhaseTemporalSelection;
  readonly assertion: NarrativeAssertionContext;
  readonly localId: string;
}

export type AuthorPhaseObservation = Omit<
  ObservationBase<"state-assertion", StateAssertionPayload>,
  "evidence"
> & {
  readonly phaseId: KnowledgePhaseRef;
  readonly itemId: string;
  readonly evidence: readonly (RawEvidenceReference & {
    readonly canonicalRange: { readonly start: number; readonly end: number };
  })[];
};

export type AuthorPhaseObservationError =
  | "missing-quote"
  | "empty-quote"
  | "quote-too-long";

export type CreateAuthorPhaseObservationResult =
  | { readonly ok: true; readonly observation: AuthorPhaseObservation }
  | { readonly ok: false; readonly reason: AuthorPhaseObservationError };

export function createAuthorPhaseObservation(
  input: AuthorPhaseObservationInput,
): CreateAuthorPhaseObservationResult {
  if (input.quote === undefined) return { ok: false, reason: "missing-quote" };
  if (input.quote.trim().length === 0)
    return { ok: false, reason: "empty-quote" };
  if (input.quote.length > MAX_QUOTE_LENGTH) {
    return { ok: false, reason: "quote-too-long" };
  }

  const temporalMode =
    input.temporalSelection === "recalled"
      ? "historical"
      : input.temporalSelection === "current"
        ? "current"
        : "unknown";
  const aspect =
    input.previousValue === null
      ? "begins"
      : input.nextValue.kind === "clear"
        ? "ends"
        : "changes";

  return {
    ok: true,
    observation: {
      localId: input.localId,
      kind: "state-assertion",
      phaseId: input.phaseId,
      itemId: input.itemId,
      evidence: [
        {
          sourceRef: input.quotePosition.sourceRef,
          quote: input.quote,
          canonicalRange: {
            start: input.quotePosition.start,
            end: input.quotePosition.end,
          },
        },
      ],
      assertion: input.assertion,
      payload: {
        subject: input.subject,
        facetKey: input.itemId,
        aspect,
        value: input.nextValue,
        temporalMode,
      },
    },
  };
}
