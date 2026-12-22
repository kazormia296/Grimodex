import { expect, it } from "vitest";
import { checkAgentApprovalResume } from "./agentApprovalResumeCheck.js";
import type {
  AgentRunLedgerEntry,
  PendingApproval,
} from "./agentRunRecorderPort.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";

const canonicalArgs = { eventId: "event", title: "Updated" };
const argsDigest = agentToolInputDigest("update_event", canonicalArgs)!;
const ledgerEntry: AgentRunLedgerEntry = {
  name: "update_event",
  canonicalArgs,
  argsDigest,
  executionId: "execution",
  toolCallId: "call",
  chatMessageId: "message",
  model: "model",
  mainOwnedProvenanceId: "",
  capabilityState: "not_issued",
  executionState: "pending",
};
const interaction: PendingApproval = {
  toolName: ledgerEntry.name,
  executionId: ledgerEntry.executionId,
  toolCallId: ledgerEntry.toolCallId,
  argsDigest,
  interactionId: "interaction",
  version: 17,
  targetBasis: [{ sourceKind: "event", sourceId: "event", version: "3" }],
};

it.each(["not_issued", "awaiting_approval"] as const)(
  "derives the call from the saved Interaction and %s ledger entry",
  (capabilityState) => {
    expect(
      checkAgentApprovalResume(interaction, {
        ...ledgerEntry,
        capabilityState,
      }),
    ).toEqual({
      kind: "available",
      executionId: "execution",
      toolCallId: "call",
      toolName: "update_event",
      modelInput: canonicalArgs,
      chatMessageId: "message",
      interactionId: "interaction",
      interactionVersion: 17,
      savedBasis: interaction.targetBasis,
    });
  },
);

it.each<[string, Partial<PendingApproval>, Partial<AgentRunLedgerEntry>]>([
  ["ledger digest mismatch", {}, { argsDigest: "different" }],
  ["Interaction digest mismatch", { argsDigest: "different" }, {}],
  ["digest rejected by the tool", {}, { canonicalArgs: { unexpected: true } }],
  [
    "arguments changed",
    {},
    { canonicalArgs: { ...canonicalArgs, title: "Changed" } },
  ],
  ["arguments are null", {}, { canonicalArgs: null }],
  ["arguments are an array", {}, { canonicalArgs: [] }],
  [
    "arguments have a custom prototype",
    {},
    { canonicalArgs: Object.create(canonicalArgs) },
  ],
  ["tool is unprotected", { toolName: "search" }, { name: "search" }],
  ["tool differs", {}, { name: "create_event" }],
  ["execution differs", {}, { executionId: "different" }],
  ["execution is empty", { executionId: "" }, { executionId: "" }],
  ["tool call differs", {}, { toolCallId: "different" }],
  ["tool call is empty", { toolCallId: "" }, { toolCallId: "" }],
  ["capability was issued", {}, { capabilityState: "issued" }],
  ["capability was consumed", {}, { capabilityState: "consumed" }],
  ["execution committed", {}, { executionState: "committed" }],
  ["execution failed", {}, { executionState: "failed" }],
])("refuses reopening when %s", (_reason, saved, ledger) => {
  expect(
    checkAgentApprovalResume(
      { ...interaction, ...saved },
      { ...ledgerEntry, ...ledger },
    ),
  ).toEqual({ kind: "unavailable" });
});
