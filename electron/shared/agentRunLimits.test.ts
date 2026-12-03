import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  AGENT_RUN_CHECKPOINT_DIGEST_MAX_BYTES,
  AGENT_RUN_CHECKPOINT_MAX_BYTES,
  AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES,
  AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES,
  AGENT_RUN_LEDGER_MAX_BYTES,
  AGENT_RUN_LEDGER_MAX_ENTRIES,
  AGENT_RUN_RESOLUTION_MAX_BYTES,
  AGENT_RUN_USER_MESSAGE_MAX_BYTES,
  deriveCheckpointByteCap,
} from "./agentRunLimits.js";
import { AGENT_RUN_USER_MESSAGE_MAX_BYTES as WIRE_USER_MESSAGE_MAX_BYTES } from "./agentRunLifecycleWire.js";

const rust = readFileSync(
  new URL(
    "../../src-tauri/crates/grimodex-db/src/agent_runs.rs",
    import.meta.url,
  ),
  "utf8",
);

it.each([
  ["MAX_CHECKPOINT_BYTES", AGENT_RUN_CHECKPOINT_MAX_BYTES],
  ["MAX_CHECKPOINT_DIGEST_BYTES", AGENT_RUN_CHECKPOINT_DIGEST_MAX_BYTES],
  ["MAX_AUDIT_EXECUTION_IDS", AGENT_RUN_LEDGER_MAX_ENTRIES],
  ["MAX_LEDGER_ENTRY_ARGS_BYTES", AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES],
  ["MAX_LEDGER_BYTES", AGENT_RUN_LEDGER_MAX_BYTES],
  ["MAX_INTERACTION_REQUEST_BYTES", AGENT_RUN_RESOLUTION_MAX_BYTES],
] as const)("Rust の上限 %s と一致する", (name, limit) => {
  const expression = new RegExp(
    `^const ${name}: usize = ([\\d_]+(?: \\* [\\d_]+)*);$`,
    "mu",
  ).exec(rust)?.[1];
  expect(expression).toBeDefined();
  const bytes = expression!
    .split(" * ")
    .reduce((value, factor) => value * Number(factor.replaceAll("_", "")), 1);
  expect(limit).toBe(bytes);
});

it("作者の発言と checkpoint 要求の暫定上限をそろえる", () => {
  expect(AGENT_RUN_USER_MESSAGE_MAX_BYTES).toBe(256 * 1024);
  expect(WIRE_USER_MESSAGE_MAX_BYTES).toBe(AGENT_RUN_USER_MESSAGE_MAX_BYTES);
  expect(AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES).toBe(1024 * 1024);
});

it.each([
  [60_000, 802_144],
  [300_000, 2_962_144],
  [1.25, 256 * 1024 + 12],
  [1_000_000, AGENT_RUN_CHECKPOINT_MAX_BYTES],
])("予算 %s から checkpoint の上限を導出する", (tokens, bytes) => {
  expect(deriveCheckpointByteCap(tokens)).toBe(bytes);
});

it.each([NaN, Infinity, -Infinity, 0, -1, "60000"])(
  "不正な予算 %s では checkpoint の上限を 256 KiB に抑える",
  (tokens) => {
    expect(deriveCheckpointByteCap(tokens as number)).toBe(256 * 1024);
  },
);
