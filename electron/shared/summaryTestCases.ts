import fixture from "../../src-tauri/crates/grimodex-core/tests/fixtures/summary_read_safety.json" with { type: "json" };
import { summaryDocFromPlain, summaryPlainOrNull } from "./summaryDocument.js";

export const readableSummaries = [
  ...fixture.cases.filter((c) => c.readable),
  { name: "literal", stored: summaryDocFromPlain('{"type":"doc"}') },
].map(({ name, stored }) => ({
  name,
  stored,
  plain: summaryPlainOrNull(stored),
}));
