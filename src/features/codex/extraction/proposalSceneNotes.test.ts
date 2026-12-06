import { describe, expect, it } from "vitest";
import type {
  CodexEntityReviewProposal,
  CodexReviewEvidenceQuote,
} from "../codexStructureExtractionStore";
import { computeProposalSceneNotes } from "./proposalSceneNotes";

function proposal(
  proposalId: string,
  displayTitle: string,
  evidence: Partial<CodexReviewEvidenceQuote>[],
): CodexEntityReviewProposal {
  return {
    proposalId,
    displayTitle,
    evidence: evidence.map((item, index) => ({
      anchorId: `${proposalId}-${index}`,
      quote: "q",
      documentRef: "D000001",
      method: "exact" as const,
      ...item,
    })),
  } as unknown as CodexEntityReviewProposal;
}

describe("computeProposalSceneNotes", () => {
  it("同じ名前が 2 件以上ある提案だけに、最初の場面名と残りの場面の数を付ける", () => {
    const notes = computeProposalSceneNotes([
      proposal("a", "ライカ", [
        { sceneId: "s1", sceneTitle: "教会籠城" },
        { sceneId: "s2", sceneTitle: "雪原の追跡" },
        { sceneId: "s1", sceneTitle: "教会籠城" },
      ]),
      proposal("b", "ライカ", [{ sceneId: "s3", sceneTitle: "峠の朝" }]),
      proposal("c", "リク", [{ sceneId: "s4", sceneTitle: "森の入口" }]),
    ]);
    expect(notes.get("a")).toEqual({ title: "教会籠城", more: 1 });
    expect(notes.get("b")).toEqual({ title: "峠の朝", more: 0 });
    expect(notes.has("c")).toBe(false);
  });

  it("場面名が無い根拠は数えず、全部無ければ注記を付けない。名前の前後の空白は同じ名前に数える", () => {
    const notes = computeProposalSceneNotes([
      proposal("a", "ライカ", [{ sceneId: "s1" }, { sceneTitle: "  " }]),
      proposal("b", " ライカ ", [
        { sceneId: "s2" },
        { sceneId: "s3", sceneTitle: "港の夜" },
      ]),
    ]);
    expect(notes.has("a")).toBe(false);
    expect(notes.get("b")).toEqual({ title: "港の夜", more: 0 });
  });

  it("場面の ID が無い根拠は、場面名で数える", () => {
    const notes = computeProposalSceneNotes([
      proposal("a", "ライカ", [
        { sceneTitle: "教会籠城" },
        { sceneTitle: "教会籠城" },
        { sceneTitle: "港の夜" },
      ]),
      proposal("b", "ライカ", []),
    ]);
    expect(notes.get("a")).toEqual({ title: "教会籠城", more: 1 });
    expect(notes.has("b")).toBe(false);
  });
});
