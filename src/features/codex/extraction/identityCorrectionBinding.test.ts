import { describe, expect, it } from "vitest";
import type { BindCodexEntityPayload } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import fixture from "../../../../policies/narrative/fixtures/identity-correction-rule-binding-v1.json";
import {
  bindPayloadToRuleEntry,
  catalogRefForEntry,
  isBoundToRef,
} from "./identityCorrectionBinding";
import { buildCodexReviewRevisionEnvelope } from "./reviewRevisionEnvelope";

const parent = fixture.parent
  .reviewPayload as unknown as BindCodexEntityPayload;
const catalog = {
  entities: [
    { ref: "K0001", sourceKey: "entry-1", name: "Mira" },
    { ref: "K0002", sourceKey: "entry-2", name: "Ren" },
  ],
  types: [],
} as unknown as Parameters<typeof catalogRefForEntry>[0];

describe("identity correction binding", () => {
  it("builds the revision shape Native accepts", () => {
    const next = buildCodexReviewRevisionEnvelope({
      reviewPayload: bindPayloadToRuleEntry(parent, fixture.entityRef),
    });
    expect(JSON.parse(JSON.stringify(next))).toEqual(fixture.applied);
  });

  it("replaces a binding to another entry and drops its enrichment", () => {
    const other: BindCodexEntityPayload = {
      ...parent,
      binding: {
        kind: "bind-existing",
        entityRef: "K0002",
        enrichment: {
          aliasesToAdd: ["Mira"],
          summary: { kind: "fill-if-empty", value: "..." },
        },
      },
    };
    expect(bindPayloadToRuleEntry(other, "K0001").binding).toEqual(
      fixture.applied.reviewPayload.binding,
    );
    expect(isBoundToRef(other, "K0001")).toBe(false);
    expect(isBoundToRef(other, "K0002")).toBe(true);
    expect(isBoundToRef(parent, "K0001")).toBe(false);
  });

  it("finds the catalog ref of the rule entry, or none", () => {
    expect(catalogRefForEntry(catalog, "entry-2")).toBe("K0002");
    expect(catalogRefForEntry(catalog, "entry-added-after-extraction")).toBe(
      null,
    );
  });
});
