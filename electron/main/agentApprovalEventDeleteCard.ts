import type {
  AgentApprovalEventRemovals,
  AgentApprovalFieldChange,
  AgentApprovalFieldName,
  AgentApprovalParticipant,
  AgentApprovalRef,
  AgentApprovalValue,
} from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  valueChars,
  type AgentApprovalCardResult,
  type AgentApprovalRefLabels,
} from "./agentApprovalCard.js";
import { AGENT_APPROVAL_PARTICIPANTS_MAX } from "./agentApprovalEventParticipantsCard.js";

export interface AgentApprovalEventDeleteCardFacts {
  readonly eventId: string;
  readonly eventTitle: string | null;
  readonly before: {
    readonly title: string | null;
    readonly note: string | null;
    readonly kind: string | null;
    readonly precision: string | null;
    readonly startGranularity: string | null;
    readonly endGranularity: string | null;
    readonly startTime: number | null;
    readonly endTime: number | null;
    readonly startMinute: number | null;
    readonly endMinute: number | null;
    readonly primaryCodexId: string | null;
    readonly locationCodexId: string | null;
    readonly revealSceneId: string | null;
  };
  readonly participants: readonly {
    readonly codexEntryId: string;
    readonly role: string | null;
  }[];
  readonly sceneIds: readonly string[];
  readonly relations: readonly {
    readonly causeEventId: string;
    readonly effectEventId: string;
  }[];
  readonly complete: true;
  readonly refLabels: AgentApprovalRefLabels;
}

const FIELD_KINDS = {
  title: "text",
  note: "text",
  kind: "text",
  precision: "text",
  dateOrigin: "text",
  startGranularity: "text",
  endGranularity: "text",
  startTime: "number",
  endTime: "number",
  startMinute: "number",
  endMinute: "number",
  primaryCodexId: "refs",
  locationCodexId: "refs",
  revealSceneId: "refs",
} as const satisfies Partial<
  Record<AgentApprovalFieldName, AgentApprovalValue["kind"]>
>;

// 場面と関係の上限が決まるまで、参加者と同じ 64 件を仮置きする。
const SCENE_AND_RELATION_MAX = 64;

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

function fieldValue(
  kind: (typeof FIELD_KINDS)[keyof typeof FIELD_KINDS],
  value: unknown,
  refLabels: AgentApprovalRefLabels,
): AgentApprovalValue | null {
  if (value === null) return null;
  if (kind === "number") {
    if (typeof value === "number" && Number.isSafeInteger(value))
      return { kind, value };
  } else if (typeof value === "string") {
    if (kind === "text") return { kind, text: value };
    if (value === "") return null;
    return { kind, refs: [readRef(value, refLabels)] };
  }
  throw new Error("Unsupported previous field value");
}

export function buildAgentApprovalEventDeleteCard(
  facts: AgentApprovalEventDeleteCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const {
      eventId,
      eventTitle,
      before,
      participants: participantFacts,
      sceneIds,
      relations: relationFacts,
      complete,
      refLabels,
    } = facts;
    if (
      complete !== true ||
      typeof eventId !== "string" ||
      eventId === "" ||
      (eventTitle !== null && typeof eventTitle !== "string") ||
      typeof before !== "object" ||
      before === null ||
      Array.isArray(before) ||
      !Array.isArray(participantFacts) ||
      !Array.isArray(sceneIds) ||
      !Array.isArray(relationFacts) ||
      typeof refLabels?.get !== "function"
    )
      return unsupported;

    if (
      participantFacts.length > AGENT_APPROVAL_PARTICIPANTS_MAX ||
      sceneIds.length > SCENE_AND_RELATION_MAX ||
      relationFacts.length > SCENE_AND_RELATION_MAX
    )
      return { kind: "refused", reason: "request_too_large" };

    let chars = eventTitle?.length ?? 0;
    const fields: AgentApprovalFieldChange[] = [];
    for (const field of Object.keys(before) as (keyof typeof before)[]) {
      const value = fieldValue(FIELD_KINDS[field], before[field], refLabels);
      if (value === null) continue;
      chars += valueChars(value);
      fields.push({ field, before: value, after: null });
    }

    const participants: AgentApprovalParticipant[] = [];
    const participantIds = new Set<string>();
    for (const { codexEntryId, role } of participantFacts) {
      if (
        participantIds.has(codexEntryId) ||
        (role !== null && typeof role !== "string")
      )
        return unsupported;
      const entry = readRef(codexEntryId, refLabels);
      participantIds.add(entry.id);
      chars += (entry.label?.length ?? 0) + (role?.length ?? 0);
      participants.push({ entry, role });
    }

    const scenes: AgentApprovalRef[] = [];
    const seenSceneIds = new Set<string>();
    for (const id of sceneIds) {
      if (seenSceneIds.has(id)) return unsupported;
      const scene = readRef(id, refLabels);
      seenSceneIds.add(scene.id);
      chars += scene.label?.length ?? 0;
      scenes.push(scene);
    }

    const relations: AgentApprovalEventRemovals["relations"][number][] = [];
    const relationPairs = new Set<string>();
    for (const { causeEventId, effectEventId } of relationFacts) {
      const cause = readRef(causeEventId, refLabels);
      const effect = readRef(effectEventId, refLabels);
      const pair = JSON.stringify([cause.id, effect.id]);
      if (relationPairs.has(pair)) return unsupported;
      relationPairs.add(pair);
      chars += (cause.label?.length ?? 0) + (effect.label?.length ?? 0);
      relations.push({ cause, effect });
    }

    if (chars > AGENT_APPROVAL_CARD_MAX_CHARS)
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: {
        layout: "delete",
        toolName: "delete_event",
        target: { id: eventId, label: eventTitle },
        fields,
        removals: { complete: true, participants, scenes, relations },
      },
    };
  } catch {
    return unsupported;
  }
}
