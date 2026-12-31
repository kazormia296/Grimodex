import { expect, it } from "vitest";
import { AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES } from "../shared/agentRunLimits.js";
import { mastraApprovalArgsTooLarge } from "./agentApprovalProtectedTools.js";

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
