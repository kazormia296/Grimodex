import { describe, expect, it } from "vitest";
import type { PhaseDetailOverrideItem } from "./bindCodexPhaseProposal";

describe("PhaseDetailOverrideItem", () => {
  it("matches the Rust detail-change write vocabulary", () => {
    const details = [
      { definitionRef: "d-inherit", write: { kind: "inherit" } },
      { definitionRef: "d-clear", write: { kind: "clear" } },
      {
        definitionRef: "d-set",
        write: { kind: "set", value: { kind: "text", text: "値" } },
      },
    ] satisfies readonly PhaseDetailOverrideItem[];

    expect(details.map(({ write }) => write.kind)).toEqual([
      "inherit",
      "clear",
      "set",
    ]);
  });
});
