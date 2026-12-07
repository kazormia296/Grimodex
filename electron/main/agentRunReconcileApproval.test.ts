import { describe, expect, it } from "vitest";
import {
  AGENT_RUN_CAPABILITY_STATES,
  AGENT_RUN_EXECUTION_STATES,
} from "../shared/agentRunTypes.js";
import {
  reconcileApprovalLedger,
  type ApprovalLedgerAction,
  type ApprovalLedgerInput,
} from "./agentRunReconcileApproval.js";

const interactionStates = [
  "none",
  "pending",
  "approved",
  "rejected",
  "superseded",
  "expired",
  "cancelled",
] as const;

type WriteRow =
  `${ApprovalLedgerInput["interactionState"]}/${ApprovalLedgerInput["capabilityState"]}/${ApprovalLedgerInput["executionState"]}`;

// 第5節。結果のペアは checkpoint 結果なし／ありの順。
const writeTable: Partial<
  Record<
    WriteRow,
    ApprovalLedgerAction | readonly [ApprovalLedgerAction, ApprovalLedgerAction]
  >
> = {
  "none/not_issued/pending": ["execute", "reuse_result"],
  "none/awaiting_approval/pending": "fixed_unexecuted",
  "pending/not_issued/pending": "reissue_card",
  "pending/awaiting_approval/pending": "reissue_card",
  "approved/not_issued/pending": "fixed_unexecuted",
  "approved/awaiting_approval/pending": "fixed_unexecuted",
  "approved/issued/pending": "fixed_unexecuted",
  "approved/consumed/pending": "stop_and_show",
  "approved/not_issued/committed": "fixed_executed",
  "approved/awaiting_approval/committed": "fixed_executed",
  "approved/issued/committed": "fixed_executed",
  "approved/consumed/committed": "fixed_executed",
  "approved/not_issued/failed": "fixed_failed",
  "approved/awaiting_approval/failed": "fixed_failed",
  "approved/issued/failed": "fixed_failed",
  "approved/consumed/failed": "fixed_failed",
  "rejected/not_issued/pending": "fixed_rejected",
  "rejected/awaiting_approval/pending": "fixed_rejected",
  "rejected/issued/pending": "fixed_rejected",
  "rejected/consumed/pending": "fixed_rejected",
  "superseded/not_issued/pending": "fixed_superseded",
  "superseded/awaiting_approval/pending": "fixed_superseded",
  "superseded/issued/pending": "fixed_superseded",
  "superseded/consumed/pending": "fixed_superseded",
  "expired/not_issued/pending": "fixed_expired",
  "expired/awaiting_approval/pending": "fixed_expired",
  "expired/issued/pending": "fixed_expired",
  "expired/consumed/pending": "fixed_expired",
};

const baseEntry: ApprovalLedgerInput = {
  toolCallId: "tool",
  kind: "write",
  interactionState: "none",
  capabilityState: "not_issued",
  executionState: "pending",
  hasCheckpointResult: false,
};

const combinations = interactionStates.flatMap((interactionState) =>
  AGENT_RUN_CAPABILITY_STATES.flatMap((capabilityState) =>
    AGENT_RUN_EXECUTION_STATES.flatMap((executionState) =>
      [false, true].map((hasCheckpointResult) => ({
        ...baseEntry,
        interactionState,
        capabilityState,
        executionState,
        hasCheckpointResult,
      })),
    ),
  ),
);

describe("reconcileApprovalLedger", () => {
  const caseLabel =
    "$interactionState/$capabilityState/$executionState checkpoint=$hasCheckpointResult";

  it.each(combinations)(`write ${caseLabel}`, (entry) => {
    const row =
      writeTable[
        `${entry.interactionState}/${entry.capabilityState}/${entry.executionState}`
      ];
    const action =
      typeof row === "string"
        ? row
        : (row?.[Number(entry.hasCheckpointResult)] ?? "stop_and_show");
    expect(reconcileApprovalLedger([entry])).toEqual([
      { toolCallId: "tool", action },
    ]);
  });

  describe.each(["ask_user", "ui_state", "read"] as const)("%s", (kind) => {
    it.each(combinations)(caseLabel, (entry) => {
      const action =
        entry.interactionState === "none" && entry.executionState === "pending"
          ? entry.hasCheckpointResult
            ? "reuse_result"
            : "execute"
          : "stop_and_show";
      expect(reconcileApprovalLedger([{ ...entry, kind }])).toEqual([
        { toolCallId: "tool", action },
      ]);
    });
  });

  it("最後の応答の順序を保つ", () => {
    expect(
      reconcileApprovalLedger([
        { ...baseEntry, toolCallId: "z", interactionState: "pending" },
        { ...baseEntry, toolCallId: "a", hasCheckpointResult: true },
        { ...baseEntry, toolCallId: "m", interactionState: "cancelled" },
      ]),
    ).toEqual([
      { toolCallId: "z", action: "reissue_card" },
      { toolCallId: "a", action: "reuse_result" },
      { toolCallId: "m", action: "stop_and_show" },
    ]);
  });

  it("toolCallId が重複したら重複していない要素も止める", () => {
    expect(
      reconcileApprovalLedger([
        baseEntry,
        { ...baseEntry, toolCallId: "other" },
        { ...baseEntry, hasCheckpointResult: true },
      ]),
    ).toEqual([
      { toolCallId: "tool", action: "stop_and_show" },
      { toolCallId: "other", action: "stop_and_show" },
      { toolCallId: "tool", action: "stop_and_show" },
    ]);
  });

  it.each([
    { kind: "unknown" },
    { interactionState: "resolved" },
    {
      capabilityState: "unknown",
      interactionState: "approved",
      executionState: "committed",
    },
    { capabilityState: "unknown", kind: "read" },
    { executionState: "unknown", interactionState: "approved" },
    { hasCheckpointResult: "true" },
  ])("型の外の値がある要素だけ止める（%j）", (fields) => {
    const invalidEntry = {
      ...baseEntry,
      toolCallId: "invalid",
      ...fields,
    } as ApprovalLedgerInput;
    expect(reconcileApprovalLedger([invalidEntry, baseEntry])).toEqual([
      { toolCallId: "invalid", action: "stop_and_show" },
      { toolCallId: "tool", action: "execute" },
    ]);
  });
});
