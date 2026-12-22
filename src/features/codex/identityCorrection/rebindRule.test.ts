import { describe, expect, it } from "vitest";
import { bindExistingCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import {
  buildCodexEntityProposalSafetyFlags,
  type CodexEntityReviewProposal,
  type CodexReviewEvidenceQuote,
  type CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import {
  rebindRuleTarget,
  rebindSceneChoice,
  rebindWholeChoice,
} from "./rebindRule";
import { ruleRow } from "./ruleRowFixture";

function quote(sceneId: string, title: string): CodexReviewEvidenceQuote {
  return {
    anchorId: `a-${sceneId}`,
    quote: "ミラは来た（架空）",
    documentRef: `D-${sceneId}`,
    sceneId,
    sceneTitle: title,
    method: "exact",
  };
}

function bound(
  overrides: Partial<CodexEntityReviewProposal> = {},
): CodexEntityReviewProposal {
  return {
    proposalId: "p-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "ミラ",
    proposal: bindExistingCodexEntityProposal(
      {
        narrativeEntityId: "ne-1",
        canonicalName: "ミラ",
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "bind-existing",
          entityRef: "K0001",
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId: "p-1" },
    ),
    evidence: [quote("scene-1", "第1章"), quote("scene-2", "第2章")],
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    learnedRuleBound: true,
    ...overrides,
  };
}

const catalog: CodexStructureCatalogSnapshot = {
  entities: [
    {
      ref: "K0001",
      sourceKey: "entry-hawk",
      name: "ミラ・ホーク",
      typeRef: "T0001",
      expectedVersion: 1,
      aliases: [],
    },
    {
      ref: "K0002",
      sourceKey: "entry-thorn",
      name: "ミラ・ソーン",
      typeRef: "T0001",
      expectedVersion: 1,
      aliases: [],
    },
  ],
  types: [
    { ref: "T0001", sourceKey: "character", slug: "character", label: "人物" },
  ],
};

describe("rebindRuleTarget", () => {
  it("規則で結んだ提案に、今の結び先・候補（今の結び先を除く）・根拠の場面を返す", () => {
    expect(rebindRuleTarget(bound(), catalog)).toEqual({
      surface: "ミラ",
      currentEntryId: "entry-hawk",
      currentName: "ミラ・ホーク",
      candidates: [
        { ref: "K0002", entryId: "entry-thorn", name: "ミラ・ソーン" },
      ],
      scenes: [
        { id: "scene-1", title: "第1章" },
        { id: "scene-2", title: "第2章" },
      ],
    });
  });

  it("規則で結んでいない・取り込み済み・拒否・規則が変わった／食い違う提案には出さない", () => {
    expect(
      rebindRuleTarget(bound({ learnedRuleBound: false }), catalog),
    ).toBeNull();
    expect(rebindRuleTarget(bound({ status: "rejected" }), catalog)).toBeNull();
    expect(
      rebindRuleTarget(
        bound({
          application: {
            revisionId: "r",
            appliedEntityKind: "entry",
            appliedEntityId: "entry-hawk",
          },
        }),
        catalog,
      ),
    ).toBeNull();
    expect(
      rebindRuleTarget(bound({ learnedRuleChanged: true }), catalog),
    ).toBeNull();
    expect(
      rebindRuleTarget(bound({ learnedRuleConflict: true }), catalog),
    ).toBeNull();
    expect(rebindRuleTarget(bound(), null)).toBeNull();
  });

  it("保留・承認済み（未取り込み）の提案には出す", () => {
    expect(
      rebindRuleTarget(bound({ status: "deferred" }), catalog),
    ).not.toBeNull();
    expect(
      rebindRuleTarget(bound({ status: "approved" }), catalog),
    ).not.toBeNull();
  });

  it("名前を直して根拠の引用に無い表記になった提案には出さない", () => {
    expect(
      rebindRuleTarget(bound({ displayTitle: "ミラ改" }), catalog),
    ).toBeNull();
  });

  it("結び先の項目が名簿に無い・候補が無い提案には出さない", () => {
    expect(
      rebindRuleTarget(bound(), {
        ...catalog,
        entities: [catalog.entities[1]!],
      }),
    ).toBeNull();
    expect(
      rebindRuleTarget(bound(), {
        ...catalog,
        entities: [catalog.entities[0]!],
      }),
    ).toBeNull();
  });

  it("根拠の場面は重複を除く（場面のない引用は数えない）", () => {
    const evidence = [
      quote("scene-1", "第1章"),
      quote("scene-1", "第1章"),
      { ...quote("scene-3", "x"), sceneId: undefined, sceneTitle: undefined },
    ];
    expect(rebindRuleTarget(bound({ evidence }), catalog)?.scenes).toEqual([
      { id: "scene-1", title: "第1章" },
    ]);
  });
});

describe("rebindWholeChoice", () => {
  const target = rebindRuleTarget(bound(), catalog)!;
  const entries = new Set(["entry-hawk", "entry-thorn"]);

  it("今の結び先を決めている作品全体の規則が 1 つなら、その版を置き換える", () => {
    expect(
      rebindWholeChoice(
        [ruleRow({ id: "rev-any", entry_id: "entry-hawk" })],
        target,
        "entry-thorn",
        entries,
      ),
    ).toEqual({ previousRevisionId: "rev-any" });
  });

  it("作品全体の規則が今の結び先ではない項目を指している時は、その規則が結んだ提案ではないので出さない", () => {
    expect(
      rebindWholeChoice(
        [ruleRow({ id: "rev-other", entry_id: "entry-other" })],
        target,
        "entry-thorn",
        new Set([...entries, "entry-other"]),
      ),
    ).toBeNull();
  });

  it("規則が無い・場面ごとの規則がある・食い違う・結び先が今の結び先でない時は出さない", () => {
    expect(rebindWholeChoice([], target, "entry-thorn", entries)).toBeNull();
    expect(
      rebindWholeChoice(
        [
          ruleRow({ id: "rev-any", entry_id: "entry-hawk" }),
          ruleRow({
            id: "rev-scene",
            scope_kind: "exact",
            scope_scene_id: "scene-9",
            entry_id: "entry-thorn",
          }),
        ],
        target,
        "entry-thorn",
        entries,
      ),
    ).toBeNull();
    expect(
      rebindWholeChoice(
        [
          ruleRow({ id: "r1", entry_id: "entry-hawk" }),
          ruleRow({ id: "r2", entry_id: "entry-thorn" }),
        ],
        target,
        "entry-thorn",
        entries,
      ),
    ).toBeNull();
    expect(
      rebindWholeChoice(
        [ruleRow({ id: "r1", entry_id: "entry-thorn" })],
        target,
        "entry-thorn",
        entries,
      ),
    ).toBeNull();
  });
});

describe("rebindSceneChoice", () => {
  const multi = rebindRuleTarget(bound(), catalog)!;
  const single = rebindRuleTarget(
    bound({ evidence: [quote("scene-1", "第1章")] }),
    catalog,
  )!;

  it("その場面の例外が無ければ作る。根拠の場面が 1 つだけの提案はすぐ結び直し、複数の場面は次の解析から", () => {
    expect(rebindSceneChoice([], single, "entry-thorn", "scene-1")).toEqual({
      previousRevisionId: null,
      immediate: true,
    });
    expect(rebindSceneChoice([], multi, "entry-thorn", "scene-2")).toEqual({
      previousRevisionId: null,
      immediate: false,
    });
  });

  it("同じ表記・同じ場面の例外が 1 つあれば置き換える（別の場面・別の表記の例外は関係しない）", () => {
    const exact = ruleRow({
      id: "rev-scene",
      scope_kind: "exact",
      scope_scene_id: "scene-2",
      entry_id: "entry-hawk",
    });
    expect(
      rebindSceneChoice(
        [
          exact,
          ruleRow({
            id: "other-scene",
            scope_kind: "exact",
            scope_scene_id: "scene-1",
            entry_id: "entry-hawk",
          }),
          ruleRow({
            id: "other-surface",
            scope_kind: "exact",
            scope_scene_id: "scene-2",
            surface_text: "別の表記",
          }),
        ],
        multi,
        "entry-thorn",
        "scene-2",
      ),
    ).toEqual({ previousRevisionId: "rev-scene", immediate: false });
  });

  it("同じ場面の例外が 2 つ以上・すでに同じ項目・根拠に無い場面なら出さない", () => {
    const exact = (id: string, entry: string) =>
      ruleRow({
        id,
        scope_kind: "exact",
        scope_scene_id: "scene-2",
        entry_id: entry,
      });
    expect(
      rebindSceneChoice(
        [exact("a", "entry-hawk"), exact("b", "entry-thorn")],
        multi,
        "entry-thorn",
        "scene-2",
      ),
    ).toBeNull();
    expect(
      rebindSceneChoice(
        [exact("a", "entry-thorn")],
        multi,
        "entry-thorn",
        "scene-2",
      ),
    ).toBeNull();
    expect(rebindSceneChoice([], multi, "entry-thorn", "scene-9")).toBeNull();
  });
});
