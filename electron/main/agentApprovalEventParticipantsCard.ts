import type { AgentApprovalParticipant } from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  type AgentApprovalCardResult,
} from "./agentApprovalCard.js";
import { readObject, readOwn } from "./agentApprovalEventCard.js";

/** 問 118：参加者の件数の上限。超えたら切り詰めずにカードを開かない。 */
export const AGENT_APPROVAL_PARTICIPANTS_MAX = 64;

export interface AgentApprovalEventParticipantsCardFacts {
  readonly eventId: string;
  readonly preview: unknown;
}

interface ParticipantRow {
  readonly participant: AgentApprovalParticipant;
  readonly hidden: boolean;
}

function readParticipant(row: object): ParticipantRow {
  const id = readOwn(row, "codexEntryId");
  const label = readOwn(row, "name");
  const role = readOwn(row, "role");
  const hidden = readOwn(row, "hidden");
  if (
    typeof id !== "string" ||
    id === "" ||
    (label !== null && typeof label !== "string") ||
    (role !== null && typeof role !== "string") ||
    typeof hidden !== "boolean"
  )
    throw new Error("Unsupported preview participant");
  return { participant: { entry: { id, label }, role }, hidden };
}

// Native は同じ Codex を 1 行にまとめて返す。重複は契約違反として断る。
function assertDistinct(participants: readonly AgentApprovalParticipant[]) {
  const ids = new Set(participants.map(({ entry }) => entry.id));
  if (ids.size !== participants.length)
    throw new Error("Duplicate preview participant");
}

function readParticipants<T>(value: unknown, readRow: (row: object) => T): T[] {
  if (!Array.isArray(value))
    throw new Error("Expected a preview participant list");
  const rows: T[] = [];
  for (let index = 0; index < value.length; index++) {
    rows.push(readRow(readObject(readOwn(value, index))));
  }
  return rows;
}

export function buildAgentApprovalEventParticipantsCard(
  facts: AgentApprovalEventParticipantsCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const preview = readObject(facts.preview);
    // locked は承認しても書き込みが拒否されるため、カードを開かない。
    if (
      readOwn(preview, "status") !== "preview" ||
      readOwn(preview, "classification") !== "allow"
    )
      return unsupported;

    const version = readOwn(preview, "eventVersion");
    if (typeof version !== "number" || !Number.isSafeInteger(version))
      return unsupported;
    const label = readOwn(preview, "eventTitle");
    if (label !== null && typeof label !== "string") return unsupported;

    const before = readParticipants(
      readOwn(preview, "before"),
      (row) => readParticipant(row).participant,
    );
    const after = readParticipants(readOwn(preview, "after"), (row) => {
      const { participant, hidden } = readParticipant(row);
      const retained = readOwn(row, "retained");
      // 残る印は、要求に無いのに今 hidden の既存参加者だけに付く。
      if (typeof retained !== "boolean" || (retained && !hidden))
        throw new Error("Unsupported preview retention flag");
      return { ...participant, retained };
    });
    assertDistinct(before);
    assertDistinct(after);
    if (
      before.length > AGENT_APPROVAL_PARTICIPANTS_MAX ||
      after.length > AGENT_APPROVAL_PARTICIPANTS_MAX
    )
      return { kind: "refused", reason: "request_too_large" };

    let chars = label?.length ?? 0;
    for (const participants of [before, after]) {
      for (const { entry, role } of participants)
        chars += (entry.label?.length ?? 0) + (role?.length ?? 0);
    }
    if (chars > AGENT_APPROVAL_CARD_MAX_CHARS)
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: {
        layout: "participants",
        toolName: "set_event_participants",
        event: { id: facts.eventId, label },
        complete: true,
        before,
        after,
      },
    };
  } catch {
    return unsupported;
  }
}
