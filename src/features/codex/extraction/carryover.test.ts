import { describe, expect, it } from "vitest";
import type { CodexCarryoverJudgment } from "@/application/narrative-extraction/nativeApi";
import {
  CODEX_ENTITY_BIND_PROPOSAL_KIND,
  type BindCodexEntityPayload,
  type BindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import type { CodexStructureCatalogSnapshot } from "../codexStructureExtractionStore";
import { carryoverSurfaceKey, planCodexCarryover } from "./carryover";
import { hasSurfaceAlias } from "./surfaceAlias";

const catalog: CodexStructureCatalogSnapshot = {
  entities: [
    { ref: "E1", sourceKey: "entry-1", name: "陸", typeRef: "T1" },
    { ref: "E2", sourceKey: "entry-2", name: "海", typeRef: "T1" },
  ],
  types: [
    { ref: "T1", sourceKey: "type-1", slug: "person", label: "人物" },
    { ref: "T2", sourceKey: "type-2", slug: "place", label: "場所" },
  ],
};

const existingBinding = {
  kind: "bind-existing",
  entityRef: "E1",
  enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
} as const;
const existingKey = { kind: "bind-existing", entryId: "entry-1" } as const;
const unresolvedBinding = {
  kind: "unresolved",
  candidates: [
    { ref: "E1", score: 1, methods: [] },
    { ref: "E2", score: 0.8, methods: [] },
  ],
  allowCreateNew: true,
} as const;
const unresolvedKey = {
  kind: "unresolved",
  entryIds: ["entry-1", "entry-2"],
} as const;

function proposal(
  overrides: Partial<BindCodexEntityPayload> = {},
  proposalId = "p1",
) {
  const canonicalName = overrides.canonicalName ?? "陸さま";
  const payload: BindCodexEntityPayload = {
    narrativeEntityId: "entity",
    canonicalName,
    coarseClass: "person",
    aliases: [],
    typeResolution: { status: "resolved", typeRef: "T1" },
    binding: {
      kind: "create-new",
      entry: { name: canonicalName, aliases: [], summary: "元の要約" },
    },
    ...overrides,
  };
  const { binding, narrativeEntityId: logicalRef } = payload;
  const target: BindCodexEntityProposal["target"] =
    binding.kind === "bind-existing"
      ? { kind: "existing", entityRef: binding.entityRef }
      : {
          kind: binding.kind === "create-new" ? "new" : "unresolved",
          logicalRef,
        };
  return {
    proposalId,
    proposal: {
      proposalId,
      kind: CODEX_ENTITY_BIND_PROPOSAL_KIND,
      target,
      payload,
      dependencies: [],
    },
  };
}

function judgment({
  key,
  ...overrides
}: Partial<Omit<CodexCarryoverJudgment, "key">> & {
  key?: Partial<CodexCarryoverJudgment["key"]>;
} = {}): CodexCarryoverJudgment {
  return {
    key: {
      surface: "陸さま",
      binding: { kind: "create-new" },
      type: { status: "resolved", slug: "person" },
      ...key,
    },
    decision: null,
    edits: {},
    source: { runId: "old-run", proposalId: "old-proposal", carried: false },
    ...overrides,
  };
}

function plan(
  judgments: readonly CodexCarryoverJudgment[],
  proposals = [proposal()],
  ruleProposalIds: ReadonlySet<string> = new Set(),
) {
  return planCodexCarryover({
    judgments,
    proposals,
    ruleProposalIds,
    catalog,
    countRunId: "old-run",
  });
}

describe("carryoverSurfaceKey", () => {
  it("前後の空白を除き、NFC と ASCII の小文字化だけを行う", () => {
    expect(carryoverSurfaceKey(" \tAZ A\u030A É Ω Ａ カ\u3099\n")).toBe(
      "az Å É Ω Ａ ガ",
    );
  });
});

describe("planCodexCarryover", () => {
  it("counts only the previous analysis among judgments it cannot carry", () => {
    const lost = {
      key: {
        surface: "gone",
        binding: { kind: "create-new" as const },
        type: { status: "unresolved" as const },
      },
      decision: "rejected" as const,
      edits: {},
    };
    const from = (runId: string) => ({
      ...lost,
      source: { runId, proposalId: `${runId}-p`, carried: false },
    });
    expect(plan([from("old-run"), from("older-run")], [])).toEqual({
      actions: [],
      skipped: 1,
    });
  });

  it("承認だけや決定も直しもない判断は数えない", () => {
    expect(plan([judgment({ decision: "approved" }), judgment()], [])).toEqual({
      actions: [],
      skipped: 0,
    });
  });

  it("正規化した表記で対応づけ、承認付きの直しだけを写す", () => {
    const previous = judgment({
      key: { surface: "  RIKU A\u030A" },
      decision: "approved",
      edits: { canonicalName: " 陸 ", summary: " 新しい要約 " },
    });
    const row = proposal({ canonicalName: "riku Å" });
    const result = plan([previous], [row]);
    expect(result).toEqual({
      actions: [
        {
          proposalId: "p1",
          judgment: previous,
          decision: null,
          addsSurfaceAlias: false,
          nextPayload: {
            ...row.proposal.payload,
            canonicalName: "陸",
            binding: {
              kind: "create-new",
              entry: { name: "陸", aliases: [], summary: "新しい要約" },
            },
          },
        },
      ],
      skipped: 0,
    });
    expect(row.proposal.payload.canonicalName).toBe("riku Å");
  });

  it("拒否・後回し・保留を判断順に写し、同じ提案に一致した2つ目は数えない", () => {
    const rows = [
      proposal({}, "p1"),
      proposal({ canonicalName: "海" }, "p2"),
      proposal({ canonicalName: "空" }, "p3"),
    ];
    const previous = [
      judgment({ key: { surface: "空" }, decision: "held" }),
      judgment({ decision: "rejected" }),
      judgment({ decision: "held", edits: { canonicalName: "別の名前" } }),
      judgment({ key: { surface: "海" }, decision: "deferred" }),
    ];
    expect(plan(previous, rows)).toEqual({
      actions: [
        {
          proposalId: "p3",
          judgment: previous[0],
          decision: "held",
          nextPayload: null,
          addsSurfaceAlias: false,
        },
        {
          proposalId: "p1",
          judgment: previous[1],
          decision: "rejected",
          nextPayload: null,
          addsSurfaceAlias: false,
        },
        {
          proposalId: "p2",
          judgment: previous[3],
          decision: "deferred",
          nextPayload: null,
          addsSurfaceAlias: false,
        },
      ],
      skipped: 0,
    });
  });

  it.each([
    ["提案がない", []],
    ["表記が違う", [proposal({ canonicalName: "海" })]],
    ["結び方が違う", [proposal({ binding: existingBinding })]],
    [
      "種類が違う",
      [proposal({ typeResolution: { status: "resolved", typeRef: "T2" } })],
    ],
    ["2件一致する", [proposal(), proposal({}, "p2")]],
  ])("%sときは判断を数える", (_label, rows) => {
    expect(plan([judgment({ decision: "rejected" })], rows)).toEqual({
      actions: [],
      skipped: 1,
    });
  });

  it("規則が当たった提案は直しと決定を写さず、重複した判断は数えない", () => {
    const previous = judgment({
      decision: "held",
      edits: { canonicalName: "陸" },
    });
    expect(plan([previous, previous], [proposal()], new Set(["p1"]))).toEqual({
      actions: [],
      skipped: 1,
    });
  });

  it("既存の結び先はカタログ上の項目IDが同じときだけ一致する", () => {
    const previous = judgment({
      key: { binding: existingKey },
      decision: "held",
    });
    expect(
      plan([previous], [proposal({ binding: existingBinding })]).actions,
    ).toHaveLength(1);
    expect(
      plan(
        [previous],
        [proposal({ binding: { ...existingBinding, entityRef: "E2" } })],
      ),
    ).toEqual({
      actions: [],
      skipped: 1,
    });
  });

  it("未解決の結び先と曖昧な種類は候補の順序と重複を無視する", () => {
    const previous = judgment({
      key: {
        binding: {
          kind: "unresolved",
          entryIds: ["entry-2", "entry-1", "entry-2"],
        },
        type: { status: "ambiguous", slugs: ["place", "person"] },
      },
      decision: "held",
      edits: {
        type: { status: "ambiguous", slugs: ["person", "place", "person"] },
      },
    });
    const row = proposal({
      binding: unresolvedBinding,
      typeResolution: { status: "ambiguous", candidates: ["T1", "T2", "T1"] },
    });
    expect(plan([previous], [row]).actions[0]?.nextPayload).toBeNull();
    expect(
      plan(
        [previous],
        [
          proposal({
            ...row.proposal.payload,
            binding: {
              ...unresolvedBinding,
              candidates: unresolvedBinding.candidates.slice(1),
            },
          }),
        ],
      ),
    ).toEqual({ actions: [], skipped: 1 });
  });

  it.each([
    [
      "既存の結び先",
      { binding: existingKey },
      { binding: { ...existingBinding, entityRef: "missing" } },
    ],
    [
      "結び先の候補",
      { binding: unresolvedKey },
      {
        binding: {
          ...unresolvedBinding,
          candidates: [
            ...unresolvedBinding.candidates,
            { ref: "missing", score: 0, methods: [] },
          ],
        },
      },
    ],
    [
      "確定した種類",
      {},
      { typeResolution: { status: "resolved", typeRef: "missing" } },
    ],
    [
      "種類の候補",
      { type: { status: "ambiguous", slugs: ["person"] } },
      {
        typeResolution: { status: "ambiguous", candidates: ["T1", "missing"] },
      },
    ],
  ] satisfies readonly [
    string,
    Partial<CodexCarryoverJudgment["key"]>,
    Partial<BindCodexEntityPayload>,
  ][])(
    "%sにカタログで引けない参照があれば対応づけない",
    (_label, key, payload) => {
      expect(
        plan([judgment({ key, decision: "held" })], [proposal(payload)]),
      ).toEqual({
        actions: [],
        skipped: 1,
      });
    },
  );

  it("未解決から既存の項目を選び、確定した種類と要約も写す", () => {
    const previous = judgment({
      key: { binding: unresolvedKey, type: { status: "unresolved" } },
      edits: {
        binding: existingKey,
        type: { status: "resolved", slug: "place" },
        summary: "新しい要約",
      },
    });
    const row = proposal({
      binding: unresolvedBinding,
      typeResolution: { status: "unresolved" },
    });
    expect(plan([previous], [row]).actions[0]?.nextPayload).toEqual({
      ...row.proposal.payload,
      typeResolution: { status: "resolved", typeRef: "T2" },
      binding: {
        ...existingBinding,
        enrichment: {
          aliasesToAdd: [],
          summary: { kind: "fill-if-empty", value: "新しい要約" },
        },
      },
    });
  });

  it("未解決から新規作成を選び、名前と明示の別名の並びを直す", () => {
    const previous = judgment({
      key: { binding: unresolvedKey },
      edits: {
        binding: { kind: "create-new" },
        canonicalName: "陸",
        aliases: ["りく", "リク"],
      },
    });
    const row = proposal({
      binding: unresolvedBinding,
      aliases: [
        { surface: "リク", status: "explicit" },
        { surface: "彼", status: "coreference-only" },
        { surface: "りく", status: "explicit" },
      ],
    });
    expect(plan([previous], [row]).actions[0]?.nextPayload).toEqual({
      ...row.proposal.payload,
      canonicalName: "陸",
      aliases: [
        { surface: "りく", status: "explicit" },
        { surface: "リク", status: "explicit" },
      ],
      binding: {
        kind: "create-new",
        entry: { name: "陸", aliases: ["りく", "リク"], summary: null },
      },
    });
  });

  it.each([
    [
      "カタログにない結び先",
      unresolvedKey,
      unresolvedBinding,
      { binding: { kind: "bind-existing", entryId: "missing" } },
    ],
    [
      "未解決の候補の変更",
      unresolvedKey,
      unresolvedBinding,
      { binding: { kind: "unresolved", entryIds: ["entry-1"] } },
    ],
    [
      "確定した結び先の変更",
      existingKey,
      existingBinding,
      { binding: { kind: "create-new" } },
    ],
    [
      "カタログにない種類",
      existingKey,
      existingBinding,
      { type: { status: "resolved", slug: "missing" } },
    ],
    [
      "曖昧な種類への変更",
      existingKey,
      existingBinding,
      { type: { status: "ambiguous", slugs: ["person", "place"] } },
    ],
    [
      "未解決の種類への変更",
      existingKey,
      existingBinding,
      { type: { status: "unresolved" } },
    ],
  ] satisfies readonly [
    string,
    CodexCarryoverJudgment["key"]["binding"],
    BindCodexEntityPayload["binding"],
    CodexCarryoverJudgment["edits"],
  ][])("%sは他の直しと決定も写さない", (_label, key, binding, edits) => {
    const previous = judgment({
      key: { binding: key },
      decision: "rejected",
      edits: { canonicalName: "陸", ...edits },
    });
    expect(plan([previous], [proposal({ binding })])).toEqual({
      actions: [],
      skipped: 1,
    });
  });

  it("新規作成の要約には null を写す", () => {
    const result = plan([judgment({ edits: { summary: null } })]);
    expect(result.actions[0]?.nextPayload?.binding).toEqual({
      kind: "create-new",
      entry: { name: "陸さま", aliases: [], summary: null },
    });
  });

  it("既存の要約への null や未解決のままの要約は写さない", () => {
    const existing = proposal({
      binding: {
        ...existingBinding,
        enrichment: {
          aliasesToAdd: [],
          summary: { kind: "fill-if-empty", value: "元の要約" },
        },
      },
    });
    expect(
      plan(
        [judgment({ key: { binding: existingKey }, edits: { summary: null } })],
        [existing],
      ),
    ).toEqual({ actions: [], skipped: 0 });
    const unresolved = proposal({ binding: unresolvedBinding });
    const previous = judgment({
      key: { binding: unresolvedKey },
      edits: { summary: "新しい要約" },
    });
    expect(plan([previous], [unresolved])).toEqual({ actions: [], skipped: 0 });
  });

  it.each([false, true])(
    "名前を直した後で「別名として足す」を %s に合わせる",
    (addSurfaceAlias) => {
      const row = proposal({
        binding: {
          ...existingBinding,
          enrichment: {
            ...existingBinding.enrichment,
            aliasesToAdd: ["陸さま", "別の表記"],
          },
        },
      });
      const previous = judgment({
        key: { binding: existingKey },
        edits: { canonicalName: "陸さん", addSurfaceAlias },
      });
      const { actions, skipped } = plan([previous], [row]);
      const next = actions[0]?.nextPayload;
      expect(skipped).toBe(0);
      expect(actions[0]?.addsSurfaceAlias).toBe(addSurfaceAlias);
      expect(next && hasSurfaceAlias(next)).toBe(addSurfaceAlias);
      expect(next?.binding).toMatchObject({
        enrichment: {
          aliasesToAdd: addSurfaceAlias ? ["別の表記", "陸さん"] : ["別の表記"],
        },
      });
    },
  );

  it("名前が明示の別名と重なって追加の印が立てられないときは判断ごと数える", () => {
    const row = proposal({ binding: existingBinding });
    const previous = judgment({
      key: { binding: existingKey },
      decision: "rejected",
      edits: {
        canonicalName: "陸さん",
        aliases: ["陸さん"],
        addSurfaceAlias: true,
      },
    });
    expect(plan([previous], [row])).toEqual({ actions: [], skipped: 1 });
  });

  it("全て同じ直しは版を作らず、決定がなければ数えない", () => {
    const row = proposal({
      binding: existingBinding,
      aliases: [
        { surface: "陸", status: "explicit" },
        { surface: "彼", status: "coreference-only" },
      ],
    });
    const previous = judgment({
      key: { binding: existingKey },
      edits: {
        binding: existingKey,
        canonicalName: " 陸さま ",
        summary: null,
        type: { status: "resolved", slug: "person" },
        aliases: ["陸"],
        addSurfaceAlias: false,
      },
    });
    expect(plan([previous], [row])).toEqual({ actions: [], skipped: 0 });
    expect(
      plan([{ ...previous, decision: "held" }], [row]).actions[0]?.nextPayload,
    ).toBeNull();
  });
});
