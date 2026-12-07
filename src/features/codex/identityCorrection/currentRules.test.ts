import { describe, expect, it } from "vitest";
import { currentSurfaceRulesForEntry } from "./currentRules";
import { ruleRow } from "./ruleRowFixture";

describe("currentSurfaceRulesForEntry", () => {
  it("この項目の現行の表記規則を、表記・作品全体・場面の順で返す", () => {
    const rows = [
      ruleRow({ id: "scene", scope_kind: "exact", scope_scene_id: "s1" }),
      ruleRow({ id: "other-entry", entry_id: "entry-2" }),
      ruleRow({ id: "other-kind", kind: "preferred-binding" }),
      ruleRow({ id: "retired", state: "retired" }),
      ruleRow({ id: "no-surface", surface_text: null }),
      ruleRow({ id: "later", surface_text: "彼女" }),
      ruleRow({ id: "any" }),
      ruleRow({ id: "exclude", kind: "cannot-link-surface" }),
      ruleRow({
        id: "exclude-other",
        kind: "cannot-link-surface",
        entry_id: "entry-2",
      }),
    ];
    expect(
      currentSurfaceRulesForEntry(rows, "entry-1").map((row) => row.id),
    ).toEqual(["any", "exclude", "scene", "later"]);
  });
});
