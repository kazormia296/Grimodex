import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { AGENT_APPROVAL_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES } from "../shared/agentRunLimits.js";
import {
  mastraApprovalArgsTooLarge,
  recalledMastraApprovalError,
} from "./agentApprovalProtectedTools.js";

it("承認の断りの印と既存の固定文の照合値がともに一致した時だけ、想起で文に戻す", () => {
  const { tooLarge } = AGENT_APPROVAL_FIXED_TEXT_LOCALES.ja;
  const args = { reason: "request_too_large", digest: "a".repeat(64) };
  const call = {
    toolName: "delete_event",
    state: "output-error",
    args,
    errorText: `sha256:${createHash("sha256").update(JSON.stringify(tooLarge)).digest("hex")}`,
  };
  expect(recalledMastraApprovalError(call)).toBe(tooLarge);
  for (const other of [
    { toolName: "create_event" },
    { state: "result" },
    { args: { ...args, eventId: "normal" } },
    { args: { ...args, digest: "short" } },
    { args: { ...args, reason: "rejected" } },
    { errorText: `sha256:${"0".repeat(64)}` },
  ]) {
    expect(recalledMastraApprovalError({ ...call, ...other })).toBeUndefined();
  }
});

it.each(["delete_event", "remove_event_relation", "apply_ai_tree_plan"])(
  "%s は入れ子の大きな整数を Native で再直列化したときの増分も合算する",
  (name) => {
    const values = [2 ** 53 + 2, { n: -1.0000000000000002e16 }];
    const overhead = Buffer.byteLength(JSON.stringify({ values, text: "" }));
    // Native では末尾の .0 が 2 byte、指数表記への変換でさらに 5 byte 増える。
    const text = "x".repeat(
      AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES - overhead - 7,
    );
    expect(mastraApprovalArgsTooLarge(name, { values, text })).toBe(false);
    expect(mastraApprovalArgsTooLarge(name, { values, text: text + "x" })).toBe(
      true,
    );
  },
);

it("Native で短くなる値も Main で上限を超えたら断る。承認不要の道具は対象外", () => {
  const input = { value: 1e20, text: "" };
  input.text = "x".repeat(
    AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES +
      1 -
      Buffer.byteLength(JSON.stringify(input)),
  );
  expect(mastraApprovalArgsTooLarge("apply_ai_tree_plan", input)).toBe(true);
  expect(mastraApprovalArgsTooLarge("create_foreshadow", input)).toBe(false);
});
