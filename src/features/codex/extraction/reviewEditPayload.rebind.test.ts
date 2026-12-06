import { describe, expect, it } from "vitest";
import {
  bindExistingCodexEntityProposal,
  createNewBindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { rebindBindCodexEntityPayload } from "./reviewEditPayload";

const base = {
  narrativeEntityId: "ne-1",
  canonicalName: "ミラ",
  aliases: [{ surface: "ミー", status: "explicit" as const }],
  coarseClass: "person" as const,
  typeResolution: { status: "resolved" as const, typeRef: "T0001" },
};

describe("rebindBindCodexEntityPayload", () => {
  it("既存の項目に結んだ提案の結び先だけを変え、前の結び先へ足す別名・要約は運ばない", () => {
    const proposal = bindExistingCodexEntityProposal(
      {
        ...base,
        binding: {
          kind: "bind-existing",
          entityRef: "K0001",
          enrichment: {
            aliasesToAdd: ["ミラ"],
            summary: { kind: "fill-if-empty", value: "前の要約" },
          },
        },
      },
      { proposalId: "p-1" },
    );
    const next = rebindBindCodexEntityPayload(proposal.payload, "K0002");
    expect(next).toEqual({
      ...proposal.payload,
      binding: {
        kind: "bind-existing",
        entityRef: "K0002",
        enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
      },
    });
    expect(next?.canonicalName).toBe("ミラ");
    expect(next?.aliases).toEqual(proposal.payload.aliases);
  });

  it("同じ結び先・新規作成の提案は選び直せない（null）", () => {
    const bound = bindExistingCodexEntityProposal(
      {
        ...base,
        binding: {
          kind: "bind-existing",
          entityRef: "K0001",
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId: "p-1" },
    );
    expect(rebindBindCodexEntityPayload(bound.payload, "K0001")).toBeNull();
    const created = createNewBindCodexEntityProposal(
      {
        ...base,
        binding: {
          kind: "create-new",
          entry: { name: "ミラ", aliases: [], summary: null },
        },
      },
      { proposalId: "p-2" },
    );
    expect(rebindBindCodexEntityPayload(created.payload, "K0002")).toBeNull();
  });
});
