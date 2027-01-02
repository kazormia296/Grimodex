import type { AgentApprovalRef } from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  type AgentApprovalCardResult,
  type AgentApprovalRefLabels,
} from "./agentApprovalCard.js";

export interface AgentApprovalSceneLinkCardFacts {
  readonly toolName: "stamp_scene_event" | "unstamp_scene_event";
  readonly sceneId: string;
  readonly eventId: string;
  readonly linkedBefore: boolean;
  readonly kind?: "draw" | "touch" | "unclassified";
  readonly refLabels: AgentApprovalRefLabels;
}

export interface AgentApprovalEventRelationCardFacts {
  readonly toolName: "add_event_relation" | "remove_event_relation";
  readonly causeEventId: string;
  readonly effectEventId: string;
  readonly relatedBefore: boolean;
  readonly refLabels: AgentApprovalRefLabels;
}

function readRef(
  id: string,
  refLabels: AgentApprovalRefLabels,
): AgentApprovalRef {
  if (typeof id !== "string" || id === "")
    throw new Error("Expected a non-empty reference ID");
  const label = refLabels.get(id) ?? null;
  if (label !== null && typeof label !== "string")
    throw new Error("Unsupported reference label");
  return { id, label };
}

export function buildAgentApprovalSceneLinkCard(
  facts: AgentApprovalSceneLinkCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const { toolName, sceneId, eventId, linkedBefore, refLabels } = facts;
    const kind = facts.kind ?? "unclassified";
    if (
      (toolName !== "stamp_scene_event" &&
        toolName !== "unstamp_scene_event") ||
      typeof linkedBefore !== "boolean" ||
      !["draw", "touch", "unclassified"].includes(kind)
    )
      return unsupported;

    const scene = readRef(sceneId, refLabels);
    const event = readRef(eventId, refLabels);
    if (
      (scene.label?.length ?? 0) + (event.label?.length ?? 0) >
      AGENT_APPROVAL_CARD_MAX_CHARS
    )
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: { layout: "scene_link", toolName, scene, event, linkedBefore, kind },
    };
  } catch {
    return unsupported;
  }
}

export function buildAgentApprovalEventRelationCard(
  facts: AgentApprovalEventRelationCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const { toolName, causeEventId, effectEventId, relatedBefore, refLabels } =
      facts;
    if (
      (toolName !== "add_event_relation" &&
        toolName !== "remove_event_relation") ||
      typeof relatedBefore !== "boolean" ||
      causeEventId === effectEventId
    )
      return unsupported;

    const cause = readRef(causeEventId, refLabels);
    const effect = readRef(effectEventId, refLabels);
    if (
      (cause.label?.length ?? 0) + (effect.label?.length ?? 0) >
      AGENT_APPROVAL_CARD_MAX_CHARS
    )
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: {
        layout: "event_relation",
        toolName,
        cause,
        effect,
        relatedBefore,
      },
    };
  } catch {
    return unsupported;
  }
}
