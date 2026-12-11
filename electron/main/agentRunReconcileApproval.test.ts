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
import { AGENT_RUN_TOOL_KIND, agentRunToolKind } from "./agentRunToolKind.js";

const interactionStates = [
  "none",
  "pending",
  "approved",
  "rejected",
  "superseded",
  "expired",
  "cancelled",
] as const;
const savedResults = ["none", "success", "error"] as const;

type WriteRow =
  `${ApprovalLedgerInput["interactionState"]}/${ApprovalLedgerInput["capabilityState"]}/${ApprovalLedgerInput["executionState"]}`;
type ExpectedResults = readonly [
  ApprovalLedgerAction,
  ApprovalLedgerAction,
  ApprovalLedgerAction,
];

// DR-A3R-23、DR-A3R-27 と第5節。結果は「なし／成功／失敗」の順。
const writeTable: Partial<
  Record<WriteRow, ApprovalLedgerAction | ExpectedResults>
> = {
  "none/not_issued/pending": [
    "fixed_unexecuted",
    "stop_and_show",
    "reuse_result",
  ],
  "none/awaiting_approval/pending": [
    "fixed_unexecuted",
    "stop_and_show",
    "fixed_unexecuted",
  ],
  "none/issued/pending": ["fixed_unexecuted", "stop_and_show", "reuse_result"],
  "none/consumed/pending": "stop_and_show",
  "none/issued/failed": ["stop_and_show", "stop_and_show", "reuse_result"],
  "none/consumed/failed": ["stop_and_show", "stop_and_show", "reuse_result"],
  "none/consumed/committed": [
    "fixed_executed",
    "reuse_result",
    "fixed_executed",
  ],
  "pending/not_issued/pending": "reissue_card",
  "pending/awaiting_approval/pending": "reissue_card",
  "approved/not_issued/pending": [
    "fixed_unexecuted",
    "stop_and_show",
    "fixed_unexecuted",
  ],
  "approved/awaiting_approval/pending": [
    "fixed_unexecuted",
    "stop_and_show",
    "fixed_unexecuted",
  ],
  "approved/issued/pending": [
    "fixed_unexecuted",
    "stop_and_show",
    "fixed_unexecuted",
  ],
  "approved/consumed/pending": "stop_and_show",
  "approved/not_issued/committed": "fixed_executed",
  "approved/awaiting_approval/committed": "fixed_executed",
  "approved/issued/committed": "fixed_executed",
  "approved/consumed/committed": "fixed_executed",
  "approved/not_issued/failed": [
    "fixed_failed",
    "stop_and_show",
    "fixed_failed",
  ],
  "approved/awaiting_approval/failed": [
    "fixed_failed",
    "stop_and_show",
    "fixed_failed",
  ],
  "approved/issued/failed": ["fixed_failed", "stop_and_show", "fixed_failed"],
  "approved/consumed/failed": ["fixed_failed", "stop_and_show", "fixed_failed"],
  "rejected/not_issued/pending": "fixed_rejected",
  "rejected/awaiting_approval/pending": "fixed_rejected",
  "rejected/issued/pending": "fixed_rejected",
  "rejected/consumed/pending": "fixed_rejected",
  "rejected/not_issued/failed": [
    "fixed_rejected",
    "stop_and_show",
    "fixed_rejected",
  ],
  "rejected/awaiting_approval/failed": [
    "fixed_rejected",
    "stop_and_show",
    "fixed_rejected",
  ],
  "rejected/issued/failed": "stop_and_show",
  "rejected/consumed/failed": "stop_and_show",
  "superseded/not_issued/pending": "fixed_superseded",
  "superseded/awaiting_approval/pending": "fixed_superseded",
  "superseded/issued/pending": "fixed_superseded",
  "superseded/consumed/pending": "fixed_superseded",
  "superseded/not_issued/failed": [
    "fixed_superseded",
    "stop_and_show",
    "fixed_superseded",
  ],
  "superseded/awaiting_approval/failed": [
    "fixed_superseded",
    "stop_and_show",
    "fixed_superseded",
  ],
  "superseded/issued/failed": "stop_and_show",
  "superseded/consumed/failed": "stop_and_show",
  "expired/not_issued/pending": "fixed_expired",
  "expired/awaiting_approval/pending": "fixed_expired",
  "expired/issued/pending": "fixed_expired",
  "expired/consumed/pending": "fixed_expired",
};
const proposalRows: Partial<Record<WriteRow, ExpectedResults>> = {
  "none/consumed/committed": ["stop_and_show", "reuse_result", "stop_and_show"],
};

const baseEntry: ApprovalLedgerInput = {
  toolCallId: "tool",
  kind: "write",
  interactionState: "none",
  capabilityState: "not_issued",
  executionState: "pending",
  savedResult: "none",
  isProposal: false,
};

const combinations = interactionStates.flatMap((interactionState) =>
  AGENT_RUN_CAPABILITY_STATES.flatMap((capabilityState) =>
    AGENT_RUN_EXECUTION_STATES.flatMap((executionState) =>
      savedResults.flatMap((savedResult) =>
        [false, true].map((isProposal) => ({
          ...baseEntry,
          interactionState,
          capabilityState,
          executionState,
          savedResult,
          isProposal,
        })),
      ),
    ),
  ),
);

function expectedAction({
  kind,
  interactionState,
  capabilityState,
  executionState,
  savedResult,
  isProposal,
}: ApprovalLedgerInput): ApprovalLedgerAction {
  if (kind !== "write") {
    if (interactionState !== "none" || executionState !== "pending")
      return "stop_and_show";
    return savedResult === "none" ? "execute" : "reuse_result";
  }
  const key: WriteRow = `${interactionState}/${capabilityState}/${executionState}`;
  const row = (isProposal ? proposalRows[key] : undefined) ?? writeTable[key];
  return typeof row === "string"
    ? row
    : (row?.[savedResults.indexOf(savedResult)] ?? "stop_and_show");
}

function expectAction(entry: ApprovalLedgerInput, kind = entry.kind) {
  expect(reconcileApprovalLedger([{ ...entry, kind }])).toEqual([
    { toolCallId: entry.toolCallId, action: expectedAction(entry) },
  ]);
}

const caseLabel =
  "$interactionState/$capabilityState/$executionState 結果=$savedResult 提案=$isProposal";

describe("reconcileApprovalLedger", () => {
  describe.each(["write", "ask_user", "ui_state", "read"] as const)(
    "%s",
    (kind) => {
      it.each(combinations)(caseLabel, (entry) =>
        expectAction({ ...entry, kind }),
      );
    },
  );

  describe.each(Object.entries(AGENT_RUN_TOOL_KIND))(
    "道具 %s",
    (name, classification) => {
      const kind =
        classification === "codex_basis" || classification === "tree_basis"
          ? "read"
          : classification;
      const isProposal = name === "propose_scene_body";
      it.each(combinations.filter((entry) => entry.isProposal === isProposal))(
        caseLabel,
        (entry) => {
          const classified = agentRunToolKind(name);
          expect(classified).toBe(kind);
          expectAction({ ...entry, kind }, classified);
        },
      );
    },
  );

  it("2 回目の再開では保存済みの「未実行」を返す", () => {
    expect(
      reconcileApprovalLedger([{ ...baseEntry, savedResult: "error" }]),
    ).toEqual([{ toolCallId: "tool", action: "reuse_result" }]);
  });

  it("承認済みで未実行なら承認を再利用せず、固定の「未実行」を返す", () => {
    expect(
      reconcileApprovalLedger([
        {
          ...baseEntry,
          interactionState: "approved",
          capabilityState: "issued",
        },
      ]),
    ).toEqual([{ toolCallId: "tool", action: "fixed_unexecuted" }]);
  });

  it("版の食い違いで失敗し、消費済みで実行が pending の行は止める", () => {
    expect(
      reconcileApprovalLedger([
        { ...baseEntry, capabilityState: "consumed", savedResult: "error" },
      ]),
    ).toEqual([{ toolCallId: "tool", action: "stop_and_show" }]);
  });

  it("最後の応答の順序を保つ", () => {
    expect(
      reconcileApprovalLedger([
        { ...baseEntry, toolCallId: "z", interactionState: "pending" },
        { ...baseEntry, toolCallId: "a", savedResult: "error" },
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
        { ...baseEntry, savedResult: "error" },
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
    { savedResult: "true" },
    { isProposal: "true" },
  ])("型の外の値がある要素だけ止める（%j）", (fields) => {
    const invalidEntry = {
      ...baseEntry,
      toolCallId: "invalid",
      ...fields,
    } as ApprovalLedgerInput;
    expect(reconcileApprovalLedger([invalidEntry, baseEntry])).toEqual([
      { toolCallId: "invalid", action: "stop_and_show" },
      { toolCallId: "tool", action: "fixed_unexecuted" },
    ]);
  });
});
