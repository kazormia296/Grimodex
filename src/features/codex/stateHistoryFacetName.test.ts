import { describe, expect, it } from "vitest";
import { stateHistoryFacetName } from "./stateHistoryRows";

describe("stateHistoryFacetName", () => {
  it.each([
    ["role.current", "role"],
    ["identity.age", "age"],
    ["goal.active", "goal"],
  ])("maps the known facet %s to its name %s", (facetKey, name) => {
    expect(stateHistoryFacetName(facetKey)).toBe(name);
  });

  it("maps an unknown facet key to other, so the internal key is never shown", () => {
    expect(stateHistoryFacetName("internal.secret-key")).toBe("other");
    expect(stateHistoryFacetName("")).toBe("other");
  });
});
