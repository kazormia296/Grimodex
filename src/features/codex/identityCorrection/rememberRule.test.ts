import { describe, expect, it } from "vitest";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import {
  buildCodexEntityProposalSafetyFlags,
  type CodexEntityReviewProposal,
  type CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import { rememberRuleState, rememberRuleTarget } from "./rememberRule";
import { ruleRow } from "./ruleRowFixture";

function bindProposal(
  overrides: Partial<CodexEntityReviewProposal> & {
    surface?: string;
    entityRef?: string;
  } = {},
): CodexEntityReviewProposal {
  const { surface = "ミラ", entityRef = "K0001", ...rest } = overrides;
  return {
    proposalId: "p-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: surface,
    proposal: bindExistingCodexEntityProposal(
      {
        narrativeEntityId: "ne-1",
        canonicalName: surface,
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "bind-existing",
          entityRef,
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId: "p-1" },
    ),
    evidence: [
      {
        anchorId: "a-1",
        quote: `${surface}は来た（架空）`,
        documentRef: "D000001",
        sceneId: "scene-1",
        sceneTitle: "第1章",
        method: "exact",
      },
      {
        anchorId: "a-2",
        quote: `${surface}は来た（架空）`,
        documentRef: "D000002",
        sceneId: "scene-2",
        sceneTitle: "第2章",
        method: "exact",
      },
      {
        anchorId: "a-3",
        quote: `${surface}は来た（架空）`,
        documentRef: "D000003",
        sceneId: "scene-2",
        sceneTitle: "第2章",
        method: "exact",
      },
    ],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    ...rest,
  };
}

function catalog(
  entities: Array<{
    ref: string;
    name: string;
    aliases?: string[];
    sourceKey?: string;
  }> = [{ ref: "K0001", name: "ミラ・ホーク" }],
): CodexStructureCatalogSnapshot {
  return {
    entities: entities.map((entity) => ({
      ref: entity.ref,
      sourceKey: entity.sourceKey ?? `entry-${entity.ref}`,
      name: entity.name,
      typeRef: "T0001",
      expectedVersion: 1,
      aliases: entity.aliases ?? [],
    })),
    types: [
      {
        ref: "T0001",
        sourceKey: "character",
        slug: "character",
        label: "人物",
      },
    ],
  };
}

describe("rememberRuleTarget", () => {
  it("既存の項目に結んだ提案で、表記が結び先の名前にも別名にも無ければ、表記・結び先の項目と名前を返す", () => {
    expect(rememberRuleTarget(bindProposal(), catalog())).toEqual({
      surface: "ミラ",
      entryId: "entry-K0001",
      name: "ミラ・ホーク",
    });
  });

  it("表記が結び先の名前か別名と同じなら、覚えなくても次の解析で結ばれるので出さない（大小・正規化の違いも同じ表記）", () => {
    expect(
      rememberRuleTarget(bindProposal({ surface: "ミラ・ホーク" }), catalog()),
    ).toBeNull();
    expect(
      rememberRuleTarget(
        bindProposal(),
        catalog([{ ref: "K0001", name: "ミラ・ホーク", aliases: ["ミラ"] }]),
      ),
    ).toBeNull();
    expect(
      rememberRuleTarget(
        bindProposal({ surface: " Mira " }),
        catalog([{ ref: "K0001", name: "ミラ・ホーク", aliases: ["mira"] }]),
      ),
    ).toBeNull();
  });

  it("敬称つきの表記は自動では結ばれないので、名前に似ていても出す", () => {
    expect(
      rememberRuleTarget(
        bindProposal({ surface: "ミラさん" }),
        catalog([{ ref: "K0001", name: "ミラ", aliases: [] }]),
      ),
    ).toMatchObject({ surface: "ミラさん", name: "ミラ" });
  });

  it("結び先が決まっていない・新規作成・名簿に無い・取り込み済み・拒否した提案には出さない", () => {
    const base = bindProposal();
    const createNew = {
      ...base,
      proposal: {
        ...base.proposal,
        payload: {
          ...base.proposal.payload,
          binding: {
            kind: "create-new" as const,
            entry: { name: "ミラ", aliases: [], summary: null },
          },
        },
      },
    } as CodexEntityReviewProposal;
    expect(rememberRuleTarget(createNew, catalog())).toBeNull();
    expect(rememberRuleTarget(bindProposal(), undefined)).toBeNull();
    expect(
      rememberRuleTarget(bindProposal({ entityRef: "K9999" }), catalog()),
    ).toBeNull();
    expect(
      rememberRuleTarget(
        bindProposal({
          application: {
            revisionId: "rev-1",
            appliedEntityKind: "codex_entry",
            appliedEntityId: "entry-K0001",
          },
        }),
        catalog(),
      ),
    ).toBeNull();
    expect(
      rememberRuleTarget(bindProposal({ status: "rejected" }), catalog()),
    ).toBeNull();
  });

  it("保留・承認済み（未取り込み）の提案には出す", () => {
    for (const status of [
      "unreviewed",
      "deferred",
      "held",
      "approved",
    ] as const) {
      expect(
        rememberRuleTarget(bindProposal({ status }), catalog()),
      ).not.toBeNull();
    }
  });

  it("覚えた規則が変わった提案と、規則が食い違う提案には出さない", () => {
    expect(
      rememberRuleTarget(bindProposal({ learnedRuleChanged: true }), catalog()),
    ).toBeNull();
    expect(
      rememberRuleTarget(
        bindProposal({ learnedRuleConflict: true }),
        catalog(),
      ),
    ).toBeNull();
  });

  it("名前を直して、根拠の引用に無い表記になった提案には出さない（引用は表記が本文のまま入るものだけを数える）", () => {
    const edited = bindProposal({ surface: "ミラ" });
    const renamed = { ...edited, displayTitle: "ミラ改" };
    expect(rememberRuleTarget(renamed, catalog())).toBeNull();
    // 引用が「正確な一致」でなければ、表記があっても数えない。
    const fragmented = {
      ...edited,
      evidence: edited.evidence.map((row) => ({
        ...row,
        method: "fragmented" as const,
      })),
    };
    expect(rememberRuleTarget(fragmented, catalog())).toBeNull();
    // 大小・正規化の違いは同じ表記。
    const ascii = bindProposal({ surface: "mira" });
    const upper = {
      ...ascii,
      evidence: ascii.evidence.map((row) => ({ ...row, quote: "MIRA came" })),
    };
    expect(rememberRuleTarget(upper, catalog())).not.toBeNull();
  });

  it("表記が空の提案には出さない", () => {
    expect(
      rememberRuleTarget(bindProposal({ surface: "  " }), catalog()),
    ).toBeNull();
  });
});

describe("rememberRuleState", () => {
  const entries = new Set(["entry-a", "entry-b", "entry-c"]);
  const state = (rules: ReturnType<typeof ruleRow>[], surface = "ミラ") =>
    rememberRuleState(rules, surface, "entry-a", entries);

  it("この表記の規則が無ければ、覚える（別の表記・別の種類の規則は関係しない）", () => {
    expect(state([])).toEqual({ kind: "learn" });
    expect(
      state([
        ruleRow({ surface_text: "リク", entry_id: "entry-b" }),
        ruleRow({ id: "rev-2", kind: "preferred-binding" }),
      ]),
    ).toEqual({ kind: "learn" });
  });

  it("作品全体の 1 つの規則が別の項目を指していれば、その版の ID と項目つきで置き換える", () => {
    expect(state([ruleRow({ id: "rev-9", entry_id: "entry-b" })])).toEqual({
      kind: "replace",
      previousRevisionId: "rev-9",
      previousEntryId: "entry-b",
    });
  });

  it("表記は大小・前後の空白・正規化の違いを同じものとして比べる", () => {
    expect(
      state([ruleRow({ surface_text: " Mira ", entry_id: "entry-b" })], "mira"),
    ).toMatchObject({ kind: "replace" });
  });

  it("同じ項目をすでに覚えているなら出さない", () => {
    expect(state([ruleRow({ entry_id: "entry-a" })])).toBeNull();
  });

  it("この表記の場面ごとの規則があれば、根拠の場面でなくても出さない（結び先が消えていても同じ）", () => {
    expect(
      state([
        ruleRow({
          scope_kind: "exact",
          scope_scene_id: "scene-9",
          entry_id: "entry-b",
        }),
      ]),
    ).toBeNull();
    expect(
      state([
        ruleRow({
          scope_kind: "exact",
          scope_scene_id: "scene-9",
          entry_id: "entry-gone",
        }),
      ]),
    ).toBeNull();
  });

  it("作品全体の規則が 2 つ以上ある（食い違い）なら出さない", () => {
    expect(
      state([
        ruleRow({ id: "rev-1", entry_id: "entry-b" }),
        ruleRow({ id: "rev-2", entry_id: "entry-c" }),
      ]),
    ).toBeNull();
  });

  it("結び先が消えた作品全体の規則は数えず、覚える（Native も使わない）", () => {
    expect(state([ruleRow({ id: "rev-1", entry_id: "entry-gone" })])).toEqual({
      kind: "learn",
    });
    expect(
      state([
        ruleRow({ id: "rev-1", entry_id: "entry-gone" }),
        ruleRow({ id: "rev-2", entry_id: "entry-b" }),
      ]),
    ).toMatchObject({ kind: "replace", previousRevisionId: "rev-2" });
  });
});
