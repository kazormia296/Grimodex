import fixture from "../../src-tauri/crates/grimodex-core/tests/fixtures/summary_read_safety.json" with { type: "json" };
import { summaryDocFromPlain, summaryPlainOrNull } from "./summaryDocument.js";

export const unreadableSummary = JSON.stringify({
  type: "doc",
  extra: "EXTRA-7Q2-META",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "TEXT-7Q2-TAIL" }] },
  ],
});
export const unreadableMark = "（概要はあるが、読めない）";
export const englishMark = "(summary exists but cannot be read)";

export const readableSummaries = [
  ...fixture.cases.filter((c) => c.readable),
  { name: "literal", stored: summaryDocFromPlain('{"type":"doc"}') },
].map(({ name, stored }) => ({
  name,
  stored,
  plain: summaryPlainOrNull(stored),
}));
