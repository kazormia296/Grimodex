import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "../shared/agentApprovalChannel.js";
import {
  buildAgentApprovalFieldsCard,
  type AgentApprovalCardFacts,
  type AgentApprovalCardResult,
} from "./agentApprovalCard.js";
import { buildAgentApprovalEventUpdateCard } from "./agentApprovalEventCard.js";
import { buildAgentApprovalEventCreateCard } from "./agentApprovalEventCreateCard.js";
import { buildAgentApprovalEventDeleteCard } from "./agentApprovalEventDeleteCard.js";
import {
  buildAgentApprovalEventRelationCard,
  buildAgentApprovalSceneLinkCard,
} from "./agentApprovalEventLinkCards.js";
import { buildAgentApprovalEventParticipantsCard } from "./agentApprovalEventParticipantsCard.js";
import { buildAgentApprovalTreePlanCard } from "./agentApprovalTreePlanCard.js";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

export function buildAgentApprovalCard(
  toolName: string,
  modelInput: unknown,
  facts: AgentApprovalCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const tool = AGENT_APPROVAL_PROTECTED_TOOL_NAMES.find(
      (name) => name === toolName,
    );
    if (tool === undefined || !isRecord(modelInput)) return unsupported;

    switch (tool) {
      case "create_codex_entry":
      case "update_codex_entry":
      case "create_foreshadow":
      case "update_foreshadow":
      case "create_snippet":
        return buildAgentApprovalFieldsCard(tool, modelInput, facts);

      case "create_event": {
        const { eventPreview: preview, refLabels } = facts;
        if (preview === undefined) return unsupported;
        return buildAgentApprovalEventCreateCard({ preview, refLabels });
      }

      case "update_event":
      case "set_event_participants": {
        if (tool === "update_event" && facts.updateRefusal) {
          return { kind: "refused", reason: facts.updateRefusal };
        }
        const { eventId } = modelInput;
        const { eventPreview: preview } = facts;
        if (!isId(eventId) || preview === undefined) return unsupported;
        return tool === "update_event"
          ? buildAgentApprovalEventUpdateCard({
              eventId,
              preview,
              refLabels: facts.refLabels,
            })
          : buildAgentApprovalEventParticipantsCard({ eventId, preview });
      }

      case "delete_event": {
        const { eventId } = modelInput;
        const { eventDelete, refLabels } = facts;
        if (!isId(eventId) || eventDelete === undefined) return unsupported;
        return buildAgentApprovalEventDeleteCard({
          ...eventDelete,
          eventId,
          refLabels,
        });
      }

      case "stamp_scene_event":
      case "unstamp_scene_event": {
        const { sceneId, eventId, kind } = modelInput;
        const { linkedBefore, refLabels } = facts;
        if (
          !isId(sceneId) ||
          !isId(eventId) ||
          (tool === "unstamp_scene_event" && kind !== undefined) ||
          (kind !== undefined &&
            kind !== "draw" &&
            kind !== "touch" &&
            kind !== "unclassified") ||
          typeof linkedBefore !== "boolean"
        )
          return unsupported;
        return buildAgentApprovalSceneLinkCard({
          toolName: tool,
          sceneId,
          eventId,
          linkedBefore,
          kind,
          refLabels,
        });
      }

      case "add_event_relation":
      case "remove_event_relation": {
        const { causeEventId, effectEventId } = modelInput;
        const { relatedBefore, refLabels } = facts;
        if (
          !isId(causeEventId) ||
          !isId(effectEventId) ||
          typeof relatedBefore !== "boolean"
        )
          return unsupported;
        return buildAgentApprovalEventRelationCard({
          toolName: tool,
          causeEventId,
          effectEventId,
          relatedBefore,
          refLabels,
        });
      }

      case "apply_ai_tree_plan": {
        const { treeNodes } = facts;
        if (treeNodes === undefined) return unsupported;
        return buildAgentApprovalTreePlanCard({
          ops: modelInput.ops,
          nodes: treeNodes,
        });
      }

      default: {
        const exhaustive: never = tool;
        void exhaustive;
        return unsupported;
      }
    }
  } catch {
    return unsupported;
  }
}
