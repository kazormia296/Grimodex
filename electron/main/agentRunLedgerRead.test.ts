import { expect, it } from "vitest";
import { AGENT_RUN_LEDGER_MAX_ENTRIES } from "../shared/agentRunLimits.js";
import { parseAgentRunLedger } from "./agentRunLedgerRead.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";

const entry = Object.freeze({
  toolCallId: "call",
  name: "get_scene",
  canonicalArgs: Object.freeze({ sceneId: "scene" }),
  argsDigest: "digest",
  executionId: "execution",
  chatMessageId: "assistant",
  mainOwnedProvenanceId: "",
  model: "model",
  capabilityState: "not_issued",
  executionState: "pending",
} satisfies AgentRunLedgerEntry);

it("Native の欄を読み、入力を変更しない", () => {
  const rows = Object.freeze([entry]);
  const before = JSON.stringify(rows);
  expect(parseAgentRunLedger(rows)).toEqual(rows);
  expect(JSON.stringify(rows)).toBe(before);
  expect(parseAgentRunLedger([])).toEqual([]);
  expect(parseAgentRunLedger([{ ...entry, canonicalArgs: null }])).toEqual([
    { ...entry, canonicalArgs: null },
  ]);
  expect(
    parseAgentRunLedger([
      {
        ...entry,
        mainOwnedProvenanceId: "provenance",
        capabilityState: "consumed",
        executionState: "committed",
      },
    ]),
  ).toHaveLength(1);
});

it.each(Object.keys(entry))("%s の欠落を拒む", (key) => {
  const rows = [
    Object.fromEntries(Object.entries(entry).filter(([name]) => name !== key)),
  ];
  expect(parseAgentRunLedger(rows)).toBeUndefined();
});

it.each([
  ["余分な欄", { ...entry, extra: true }],
  [
    "継承した欄",
    {
      __proto__: entry,
      ...Object.fromEntries(
        Object.entries(entry).filter(([key]) => key !== "canonicalArgs"),
      ),
      extra: true,
    },
  ],
  ["余分な symbol 欄", { ...entry, [Symbol("extra")]: true }],
  ["非オブジェクト", null],
  ["配列", Object.assign([], entry)],
  ["文字列の型違い", { ...entry, model: 1 }],
  ["provenance の型違い", { ...entry, mainOwnedProvenanceId: null }],
  ["未知の capability", { ...entry, capabilityState: "unknown" }],
  ["未知の execution", { ...entry, executionState: "unknown" }],
])("%s を含むと台帳全体を拒む", (_, bad) => {
  expect(parseAgentRunLedger([entry, bad, entry])).toBeUndefined();
});

it.each(["toolCallId", "name", "argsDigest", "executionId", "chatMessageId"])(
  "%s の空文字を拒む",
  (key) =>
    expect(parseAgentRunLedger([{ ...entry, [key]: "" }])).toBeUndefined(),
);

it("model の空文字は受理する", () =>
  expect(parseAgentRunLedger([{ ...entry, model: "" }])).toHaveLength(1));

it("件数の上限まで受理する", () => {
  const rows = Array.from(
    { length: AGENT_RUN_LEDGER_MAX_ENTRIES },
    () => entry,
  );
  expect(parseAgentRunLedger(rows)).toHaveLength(AGENT_RUN_LEDGER_MAX_ENTRIES);
  expect(parseAgentRunLedger([...rows, entry])).toBeUndefined();
});
