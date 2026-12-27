import type {
  BindPlotThreadProposalPayload,
  PlacePlotThreadMarkerProposalPayload,
} from "@/features/narrative-extraction/proposals/bindPlotThreadProposal";
import { isContractNonEmptyString } from "@/features/narrative-semantic-core/contracts/contractString";
import type { PlotReviewUnit } from "@/features/plot-threads/extraction/plotReviewPlan";

export interface D4PlotReviewPayload {
  readonly thread: {
    readonly threadHypothesisId: BindPlotThreadProposalPayload["threadHypothesisId"];
    readonly binding: BindPlotThreadProposalPayload["binding"];
    readonly name: string;
    readonly description: BindPlotThreadProposalPayload["description"];
    readonly prominence: null;
    readonly core: {
      readonly kind: "composite";
      readonly components: readonly [];
      readonly unifyingConcern: string;
    };
  };
  readonly markers: readonly PlacePlotThreadMarkerProposalPayload[];
  readonly blocked: boolean;
  readonly intent?: "create-new-chosen";
}

export type D4PlotPayloadDropReason =
  | "blank-name"
  | "unsupported-core"
  | "blank-concern"
  | "empty-refs"
  | "create-new-existing-marker";
export type D4PlotPayloadResult =
  | {
      readonly ok: true;
      readonly payload: D4PlotReviewPayload;
      readonly drops: readonly {
        readonly documentRef: string;
        readonly phaseType: PlacePlotThreadMarkerProposalPayload["phaseType"];
        readonly ref: string;
        readonly reason:
          | "duplicate-marker"
          | "empty-refs"
          | "create-new-existing-marker";
        readonly index: number;
        readonly beforeCount?: number;
        readonly afterCount?: number;
      }[];
    }
  | { readonly ok: false; readonly reason: D4PlotPayloadDropReason };

export function buildD4PlotReviewPayload(
  unit: PlotReviewUnit,
): D4PlotPayloadResult {
  const source = unit.threadProposal.payload;
  if (!isContractNonEmptyString(source.name)) {
    return { ok: false, reason: "blank-name" };
  }
  if (source.core.kind !== "composite" || source.core.components.length !== 0) {
    return { ok: false, reason: "unsupported-core" };
  }
  if (!isContractNonEmptyString(source.core.unifyingConcern)) {
    return { ok: false, reason: "blank-concern" };
  }

  let binding: BindPlotThreadProposalPayload["binding"];
  switch (source.binding.kind) {
    case "create-new":
      binding = { kind: "create-new" };
      break;
    case "bind-existing":
      binding = { kind: "bind-existing", threadRef: source.binding.threadRef };
      break;
    case "unresolved":
      binding = {
        kind: "unresolved",
        candidateThreadRefs: [...source.binding.candidateThreadRefs],
      };
      break;
  }

  let description: BindPlotThreadProposalPayload["description"];
  switch (source.description.kind) {
    case "set-on-create":
      description = { kind: "set-on-create", value: source.description.value };
      break;
    case "fill-if-empty":
      description = { kind: "fill-if-empty", value: source.description.value };
      break;
    case "leave":
      description = { kind: "leave" };
      break;
  }

  const usedMarkerRefs = new Set<string>();
  const markers: PlacePlotThreadMarkerProposalPayload[] = [];
  const drops: Extract<
    D4PlotPayloadResult,
    { readonly ok: true }
  >["drops"][number][] = [];
  for (const [index, proposal] of unit.markerProposals.entries()) {
    const marker = proposal.payload;
    if (
      source.binding.kind === "create-new" &&
      marker.existing.status !== "absent"
    ) {
      drops.push({
        documentRef: marker.documentRef,
        phaseType: marker.phaseType,
        ref:
          marker.existing.status === "same"
            ? marker.existing.markerRef
            : marker.existing.markerRefs.join(","),
        reason: "create-new-existing-marker",
        index,
      });
      continue;
    }
    let existing: PlacePlotThreadMarkerProposalPayload["existing"];
    switch (marker.existing.status) {
      case "absent":
        existing = { status: "absent" };
        break;
      case "same":
        if (usedMarkerRefs.has(marker.existing.markerRef)) {
          drops.push({
            documentRef: marker.documentRef,
            phaseType: marker.phaseType,
            ref: marker.existing.markerRef,
            reason: "duplicate-marker",
            index,
          });
          continue;
        }
        usedMarkerRefs.add(marker.existing.markerRef);
        existing = { status: "same", markerRef: marker.existing.markerRef };
        break;
      case "same-scene-different-phase": {
        const originalRefs = marker.existing.markerRefs;
        const markerRefs = originalRefs.filter(
          (ref) => !usedMarkerRefs.has(ref),
        );
        for (const ref of originalRefs) {
          if (!usedMarkerRefs.has(ref)) continue;
          drops.push({
            documentRef: marker.documentRef,
            phaseType: marker.phaseType,
            ref,
            reason: "duplicate-marker",
            index,
            beforeCount: originalRefs.length,
            afterCount: markerRefs.length,
          });
        }
        if (markerRefs.length === 0) {
          drops.push({
            documentRef: marker.documentRef,
            phaseType: marker.phaseType,
            ref: "",
            reason: "empty-refs",
            index,
            beforeCount: originalRefs.length,
            afterCount: 0,
          });
          continue;
        }
        for (const ref of markerRefs) usedMarkerRefs.add(ref);
        existing = { status: "same-scene-different-phase", markerRefs };
        break;
      }
    }
    markers.push({
      threadHypothesisId: marker.threadHypothesisId,
      documentRef: marker.documentRef,
      phaseType: marker.phaseType,
      note: marker.note,
      developmentInferenceIds: [...marker.developmentInferenceIds],
      evidenceAnchorIds: [...new Set(marker.evidenceAnchorIds)] as [
        string,
        ...string[],
      ],
      existing,
    });
  }

  return {
    ok: true,
    payload: {
      thread: {
        threadHypothesisId: source.threadHypothesisId,
        binding,
        name: source.name,
        description,
        prominence: null,
        core: {
          kind: "composite",
          components: [],
          unifyingConcern: source.core.unifyingConcern,
        },
      },
      markers,
      blocked: unit.blocked,
      ...(unit.intent !== undefined && { intent: unit.intent }),
    },
    drops,
  };
}
