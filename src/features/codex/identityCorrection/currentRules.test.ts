import { describe, expect, it } from "vitest";
import { mustLinkRulesForEntry } from "./currentRules";
import { ruleRow } from "./ruleRowFixture";

describe("mustLinkRulesForEntry", () => {
  it("この項目に結ぶ「この表記はこの項目」の規則だけを、表記・作品全体・場面の順で返す", () => {
    const rows = [
      ruleRow({ id: "scene", scope_kind: "exact", scope_scene_id: "s1" }),
      ruleRow({ id: "other-entry", entry_id: "entry-2" }),
      ruleRow({ id: "other-kind", kind: "preferred-binding" }),
      ruleRow({ id: "retired", state: "retired" }),
      ruleRow({ id: "no-surface", surface_text: null }),
      ruleRow({ id: "later", surface_text: "彼女" }),
      ruleRow({ id: "any" }),
    ];
    expect(mustLinkRulesForEntry(rows, "entry-1").map((row) => row.id)).toEqual(
      ["any", "scene", "later"],
    );
  });
});
