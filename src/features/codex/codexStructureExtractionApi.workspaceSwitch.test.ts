import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

/*
 * 確認画面の書き込みが、待っている間に作業場（path か開き直しの番号）が替わったら行われないこと。
 * 切り替えは、書き込みより前に待つ所（前の操作の書き込み・先に待つ読み）で起こす。
 */

const appendDecisionMock = vi.hoisted(() => vi.fn());
const appendHumanDecisionMock = vi.hoisted(() => vi.fn());
const appendRevisionMock = vi.hoisted(() => vi.fn());
const reviseAndDecideAsHumanMock = vi.hoisted(() => vi.fn());
const prepareApplyMock = vi.hoisted(() => vi.fn());
const getRunMock = vi.hoisted(() => vi.fn());
const getRunReviewBundleMock = vi.hoisted(() => vi.fn());
const resolveSurfacesMock = vi.hoisted(() => vi.fn());

vi.mock("@/application/narrative-extraction/runRepository", () => ({
  createRun: vi.fn(),
  getRun: getRunMock,
  cancelRun: vi.fn(),
  listResumableRuns: vi.fn(),
}));
vi.mock("@/application/narrative-extraction/proposalRepository", () => ({
  saveProposalSet: vi.fn(),
  buildNativeReconciliationEnvelope: vi.fn(),
  buildSnapshotSourceBasis: vi.fn(),
  appendDecision: appendDecisionMock,
  appendHumanDecision: appendHumanDecisionMock,
  appendRevision: appendRevisionMock,
  reviseAndDecideAsHuman: reviseAndDecideAsHumanMock,
}));
vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/nativeApi")
    >()),
    narrativeExtractionGetRunReviewBundle: getRunReviewBundleMock,
  }),
);
vi.mock("./identityCorrectionApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./identityCorrectionApi")>()),
  resolveIdentityCorrectionSurfaces: resolveSurfacesMock,
}));
vi.mock(
  "@/application/narrative-extraction/codexCommitCoordinator",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/codexCommitCoordinator")
    >()),
    prepareAndApplyCodexCommit: prepareApplyMock,
  }),
);

import { resetNarrativeArtifactIndexForTests } from "@/application/narrative-extraction/artifactRepository";
import { CodexCommitScopeChangedError } from "@/application/narrative-extraction/codexCommitCoordinator";
import {
  bindExistingCodexEntityProposal,
  CODEX_ENTITY_BIND_PROPOSAL_KIND,
  unresolvedBindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import {
  CODEX_RELATION_CREATE_PROPOSAL_KIND,
  createCodexRelationProposalFromHypothesis,
} from "@/features/narrative-extraction/proposals/createCodexRelationProposal";
import {
  applyCodexStructureExtractionReview,
  bulkApproveSafeCodexStructureProposals,
  CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
  CODEX_STRUCTURE_PROPOSAL_SET_KIND,
  CODEX_STRUCTURE_REVIEW_ARTIFACT_KIND,
  decideCodexStructureProposal,
  rebindCodexStructureProposal,
  resetCodexStructureExtractionApiCachesForTests,
  resolveCodexStructureBinding,
  reviseCodexStructureProposal,
  reviseCodexStructureRelation,
  swapCodexStructureRelationEndpoints,
} from "./codexStructureExtractionApi";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexRelationReviewProposal,
  type CodexStructureExtractionReviewProjection,
} from "./codexStructureExtractionStore";
import type { CurrentCodexEntryRecord } from "./extraction/entityBulkSafety";
import { buildCodexReviewRevisionEnvelope } from "./extraction/reviewRevisionEnvelope";
import { buildCodexRelationSemanticKey } from "./extraction/relationVocabulary";

const PRESSED = { path: "/w", openRevision: 1 };
/** 同じ内容の写し（path が違う）と、同じ path の開き直し（番号が違う）。 */
const SWITCHES = [
  { label: "別の path", next: { path: "/copy", openRevision: 1 } },
  { label: "開き直し", next: { path: "/w", openRevision: 2 } },
] as const;

const switchWorkspace = (next: { path: string; openRevision: number }) =>
  setCurrentWorkspaceIdentity({ ...next });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const TYPES = [
  { ref: "T0001", sourceKey: "character", slug: "character", label: "人物" },
];
/** K0001 ライカ、K0002 ベルカ、K0003 リク（entry-K000x、版 1）。 */
const CATALOG = {
  entities: (
    [
      ["K0001", "ライカ"],
      ["K0002", "ベルカ"],
      ["K0003", "リク"],
    ] as const
  ).map(([ref, name]) => ({
    ref,
    sourceKey: `entry-${ref}`,
    name,
    typeRef: "T0001",
    expectedVersion: 1,
    aliases: [] as string[],
  })),
  types: TYPES,
};
const ENTRIES = CATALOG.entities.map((entity) => ({
  id: entity.sourceKey,
  name: entity.name,
  aliases: null,
  type: "character",
  version: 1,
}));

const evidence = [
  {
    anchorId: "a1",
    quote: "ライカ",
    documentRef: "D1",
    method: "exact" as const,
  },
];

function boundEntity(
  proposalId: string,
  name: string,
  entityRef: string,
  overrides: Partial<CodexEntityReviewProposal> = {},
): CodexEntityReviewProposal {
  return {
    proposalId,
    revisionId: `rev-${proposalId}`,
    proposalKey: `key-${proposalId}`,
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: name,
    proposal: bindExistingCodexEntityProposal(
      {
        narrativeEntityId: `ne-${proposalId}`,
        canonicalName: name,
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "bind-existing",
          entityRef,
          enrichment: { aliasesToAdd: [], summary: { kind: "leave" } },
        },
      },
      { proposalId },
    ),
    evidence,
    safety: buildCodexEntityProposalSafetyFlags({
      bindingKind: "bind-existing",
      typeStatus: "resolved",
      evidenceMethods: ["exact"],
      hasExistingCandidates: true,
      hasProperNameMention: true,
      aliasesAllExplicit: true,
    }),
    ...overrides,
  };
}

function approvedEntity(
  proposalId: string,
  name: string,
  entityRef: string,
  baseVersion = 1,
) {
  return boundEntity(proposalId, name, entityRef, {
    status: "approved",
    compiledOperation: {
      kind: "codex.entity.bind-existing",
      payload: {
        entryId: `entry-${entityRef}`,
        narrativeEntityId: `ne-${proposalId}`,
        baseVersion,
      },
    },
  });
}

/** 結び先が決まっていない提案（候補は entityRef）。 */
function unresolvedEntity(
  proposalId: string,
  name: string,
  entityRef: string,
): CodexEntityReviewProposal {
  return boundEntity(proposalId, name, entityRef, {
    proposal: unresolvedBindCodexEntityProposal(
      {
        narrativeEntityId: `ne-${proposalId}`,
        canonicalName: name,
        aliases: [],
        coarseClass: "person",
        typeResolution: { status: "resolved", typeRef: "T0001" },
        binding: {
          kind: "unresolved",
          candidates: [{ ref: entityRef, score: 0.9, methods: ["exact-name"] }],
          allowCreateNew: true,
        },
      },
      { proposalId },
    ),
  });
}

/** 向きのある関係「from → label → to」。from・to は実体の提案 ID。 */
function relation(
  proposalId: string,
  from: string,
  to: string,
  label = "師匠",
): CodexRelationReviewProposal {
  const proposal = createCodexRelationProposalFromHypothesis({
    hypothesis: {
      hypothesisId: `hyp-${proposalId}`,
      observationRefs: [],
      subjectResolved: true,
      objectResolved: true,
      payload: {
        subjectEntityId: `ne-${from}`,
        objectEntityId: `ne-${to}`,
        predicate: "friend_of",
        family: "social",
        validity: "current",
        directionality: "directed",
        forwardLabelSuggestion: label,
        inverseLabelSuggestion: "弟子",
      },
      epistemic: {
        polarity: "affirmed",
        commitment: "story-fact",
        support: "direct",
        narrativeFrame: "primary",
      },
    },
    gate: { kind: "proposal", validity: "current" },
    logicalRef: proposalId,
    relation: {
      relationType: "friend_of",
      directionality: "directed",
      forwardLabel: label,
      inverseLabel: "弟子",
    },
    dependencyProposalIds: [from, to],
    createId: () => proposalId,
  })!;
  return {
    proposalId,
    revisionId: `rev-${proposalId}`,
    proposalKey: `key-${proposalId}`,
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: label,
    proposal,
    evidence,
    subjectLabel: from,
    objectLabel: to,
  };
}

function existingRelation(fromRef: string, toRef: string, label = "師匠") {
  const record = {
    fromCodexId: `entry-${fromRef}`,
    toCodexId: `entry-${toRef}`,
    relationType: "friend_of",
    directionality: "directed" as const,
    forwardLabel: label,
    inverseLabel: "弟子",
  };
  return {
    ref: `R-${fromRef}-${toRef}-${label}`,
    sourceKey: `rel-${fromRef}-${toRef}-${label}`,
    semanticKey: buildCodexRelationSemanticKey({ projectId: "p1", ...record }),
    ...record,
  };
}

function projectionOf(input: {
  readonly entities: readonly CodexEntityReviewProposal[];
  readonly relations?: readonly CodexRelationReviewProposal[];
  readonly existing?: readonly ReturnType<typeof existingRelation>[];
}): CodexStructureExtractionReviewProjection {
  return {
    runId: "run-1",
    projectId: "p1",
    workspacePath: PRESSED.path,
    openRevision: PRESSED.openRevision,
    proposalSetId: "ps-1",
    folderId: "f1",
    status: "completed",
    coverage: {},
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: input.entities,
    relationProposals: input.relations ?? [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: input.entities.length,
    relationCount: input.relations?.length ?? 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 0,
    catalog: CATALOG,
    existingRelations: input.existing ?? [],
  };
}

/** Native から読み直した時の返り値。関係の版だけ、画面より進んでいる。 */
function nativeReview(input: Parameters<typeof projectionOf>[0]) {
  const row = (
    kind: string,
    item: CodexEntityReviewProposal | CodexRelationReviewProposal,
    currentRevisionId: string | null | undefined,
  ) => ({
    proposalId: item.proposalId,
    proposalSetId: "ps-1",
    proposalKey: item.proposalKey,
    kind,
    status: item.status,
    payloadJson: buildCodexReviewRevisionEnvelope({
      reviewPayload: item.proposal.payload,
    }),
    currentRevisionId,
    createdAt: "t",
    updatedAt: "t",
    latestDecision: null,
  });
  const relations = input.relations ?? [];
  const taskCounts = projectionOf(input).taskCounts;
  return {
    run: {
      run: {
        runId: "run-1",
        projectId: "p1",
        surfacePathId: CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
        scopeJson: { folderId: "f1" },
        status: "completed",
        coverageJson: {},
      },
      tasks: [],
      taskCounts,
    },
    bundle: {
      runId: "run-1",
      projectId: "p1",
      artifacts: [
        {
          artifactId: "art-1",
          runId: "run-1",
          taskId: "t1",
          attemptId: "a1",
          artifactKind: CODEX_STRUCTURE_REVIEW_ARTIFACT_KIND,
          payloadStorage: "inline-json",
          payloadJson: {
            proposalSetId: "ps-1",
            evidenceByProposalId: Object.fromEntries(
              [...input.entities, ...relations].map((item) => [
                item.proposalId,
                evidence,
              ]),
            ),
          },
          payloadRef: null,
          payloadDigest: null,
          createdAt: "t",
        },
      ],
      proposalSet: {
        proposalSetId: "ps-1",
        runId: "run-1",
        projectId: "p1",
        setKind: CODEX_STRUCTURE_PROPOSAL_SET_KIND,
        status: "draft",
        summaryJson: {
          catalog: CATALOG,
          existingRelations: input.existing ?? [],
          relationDependencies: {},
        },
        createdAt: "t",
        updatedAt: "t",
        version: 0,
      },
      proposals: [
        ...input.entities.map((item) =>
          row(CODEX_ENTITY_BIND_PROPOSAL_KIND, item, item.revisionId),
        ),
        ...relations.map((item) =>
          row(
            CODEX_RELATION_CREATE_PROPOSAL_KIND,
            item,
            `${item.revisionId}-native`,
          ),
        ),
      ],
    },
  };
}

const publish = (input: Parameters<typeof projectionOf>[0]) =>
  useCodexStructureExtractionStore
    .getState()
    .setProjection(projectionOf(input));

/** 関係の一致を引き直さずに置く（既存の関係と一致しているのに、まだ applicable の状態）。 */
const publishWithoutRematch = (input: Parameters<typeof projectionOf>[0]) =>
  useCodexStructureExtractionStore.setState({
    projection: projectionOf(input),
  });

const current = () =>
  useCodexStructureExtractionStore.getState().projection ?? undefined;
const relationRow = (id: string) =>
  current()?.relationProposals.find((row) => row.proposalId === id);

/** 実体 3 件（ライカ・ベルカは承認済み、リクは結び先が未定）と、関係「ライカ → 師匠 → ベルカ」。 */
const publishDefault = () =>
  publish({
    entities: [
      approvedEntity("laika", "ライカ", "K0001"),
      approvedEntity("belka", "ベルカ", "K0002"),
      unresolvedEntity("riku", "リク", "K0003"),
    ],
    relations: [relation("rel", "laika", "belka")],
  });

beforeEach(() => {
  setCurrentWorkspaceIdentity({ ...PRESSED });
  resetCodexStructureExtractionStoreForTests();
  resetCodexStructureExtractionApiCachesForTests();
  appendDecisionMock.mockReset().mockResolvedValue({});
  appendHumanDecisionMock.mockReset().mockResolvedValue({});
  appendRevisionMock.mockReset().mockResolvedValue({ revisionId: "rev-new" });
  reviseAndDecideAsHumanMock
    .mockReset()
    .mockResolvedValue({ revisionId: "rev-decided" });
  prepareApplyMock.mockReset().mockResolvedValue({});
  resetNarrativeArtifactIndexForTests();
  getRunMock.mockReset().mockRejectedValue(new Error("no run"));
  getRunReviewBundleMock.mockReset();
  resolveSurfacesMock.mockReset().mockResolvedValue({ resolutions: [] });
});

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
});

interface EditCase {
  readonly label: string;
  /** この操作が入る列の提案。前の操作（保留）を先に送って待たせる。 */
  readonly target: { readonly proposalId: string; readonly kind?: "relation" };
  readonly run: () => Promise<void | false>;
  readonly write: ReturnType<typeof vi.fn>;
  /** 書かなかったことを呼び手に返す関数か（返さない関数は undefined）。 */
  readonly skipped: false | undefined;
}

const REL = { proposalId: "rel", kind: "relation" } as const;
const EDITS: readonly EditCase[] = [
  {
    label: "実体の却下",
    target: { proposalId: "laika" },
    run: () =>
      decideCodexStructureProposal({ proposalId: "laika", status: "rejected" }),
    write: appendHumanDecisionMock,
    skipped: false,
  },
  {
    label: "実体の承認",
    target: { proposalId: "laika" },
    run: () =>
      decideCodexStructureProposal({ proposalId: "laika", status: "approved" }),
    write: reviseAndDecideAsHumanMock,
    skipped: false,
  },
  {
    label: "関係の却下",
    target: REL,
    run: () => decideCodexStructureProposal({ ...REL, status: "rejected" }),
    write: appendHumanDecisionMock,
    skipped: false,
  },
  {
    label: "関係の承認",
    target: REL,
    run: () => decideCodexStructureProposal({ ...REL, status: "approved" }),
    write: reviseAndDecideAsHumanMock,
    skipped: false,
  },
  {
    label: "実体の直し",
    target: { proposalId: "laika" },
    run: () =>
      reviseCodexStructureProposal({
        proposalId: "laika",
        patch: { summary: "灰色の犬" },
      }),
    write: appendRevisionMock,
    skipped: undefined,
  },
  {
    label: "結び先の決定",
    target: { proposalId: "riku" },
    run: () =>
      resolveCodexStructureBinding({
        proposalId: "riku",
        resolution: { kind: "bind-existing", entityRef: "K0003" },
      }),
    write: appendRevisionMock,
    skipped: undefined,
  },
  {
    label: "結び先の選び直し",
    target: { proposalId: "laika" },
    run: () =>
      rebindCodexStructureProposal({ proposalId: "laika", entityRef: "K0003" }),
    write: appendRevisionMock,
    skipped: false,
  },
  {
    label: "関係の直し",
    target: REL,
    run: () =>
      reviseCodexStructureRelation({
        proposalId: "rel",
        patch: { forwardLabel: "先輩" },
      }),
    write: appendRevisionMock,
    skipped: false,
  },
  {
    label: "端の入れ替え",
    target: REL,
    run: () => swapCodexStructureRelationEndpoints({ proposalId: "rel" }),
    write: appendRevisionMock,
    skipped: false,
  },
];

describe.each(EDITS)("$label", ({ target, run, write, skipped }) => {
  /** 同じ提案の前の操作（保留）を送り、その書き込みを終わらせずに待たせてから run を押す。 */
  async function pressBehindPreviousWrite() {
    publishDefault();
    const previousWrite = deferred<object>();
    appendHumanDecisionMock.mockReturnValueOnce(previousWrite.promise);
    const previous = decideCodexStructureProposal({
      ...target,
      status: "held",
    });
    await vi.waitFor(() =>
      expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1),
    );
    write.mockClear();
    return { previous, previousWrite, pressed: run() };
  }

  it.each(SWITCHES)(
    "順番を待つ間に作業場が替わったら（$label）書かず、投げず、画面も変えない",
    async ({ next }) => {
      const { previous, previousWrite, pressed } =
        await pressBehindPreviousWrite();
      const before = current();
      switchWorkspace(next);
      previousWrite.resolve({});

      // 前の操作は書いた後なので、書かなかった印は返さない。
      await expect(previous).resolves.toBeUndefined();
      await expect(pressed).resolves.toBe(skipped);
      expect(write).not.toHaveBeenCalled();
      expect(appendDecisionMock).not.toHaveBeenCalled();
      expect(getRunMock).not.toHaveBeenCalled();
      expect(current()).toBe(before);
    },
  );

  it("待つ間に画面の状態が片付けられていても、作業場が替わっていれば投げない", async () => {
    const { previousWrite, pressed } = await pressBehindPreviousWrite();
    switchWorkspace(SWITCHES[0].next);
    useCodexStructureExtractionStore.getState().clearProjection();
    previousWrite.resolve({});
    await expect(pressed).resolves.toBe(skipped);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { label: "切り替えの途中", identity: null },
    { label: "別の path", identity: SWITCHES[0].next },
    { label: "開き直し", identity: SWITCHES[1].next },
  ])(
    "押した時が画面を作った作業場でなければ（$label）、書かず、画面も変えない",
    async ({ identity }) => {
      publishDefault();
      const before = current();
      setCurrentWorkspaceIdentity(identity);
      await expect(run()).resolves.toBe(skipped);
      // 切り替えが済んだ後に送り直しても書かない。
      switchWorkspace(SWITCHES[0].next);
      await expect(run()).resolves.toBe(skipped);
      expect(write).not.toHaveBeenCalled();
      expect(appendDecisionMock).not.toHaveBeenCalled();
      expect(current()).toBe(before);
    },
  );

  it("切り替えの途中に押した分は、元の作業場へ戻っても書かない", async () => {
    publishDefault();
    setCurrentWorkspaceIdentity(null);
    const pressed = run();
    switchWorkspace(PRESSED);
    await expect(pressed).resolves.toBe(skipped);
    expect(write).not.toHaveBeenCalled();
  });

  it("画面の内容が無いまま押した分は、待つ間に内容が入っても書かない", async () => {
    const pressed = run();
    publishDefault();
    await expect(pressed).resolves.toBe(skipped);
    expect(write).not.toHaveBeenCalled();
  });

  it("作業場が同じなら、順番を待った後に 1 回だけ書く", async () => {
    const { previousWrite, pressed } = await pressBehindPreviousWrite();
    previousWrite.resolve({});
    await expect(pressed).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("書き込みの間に作業場が替わったら、書いた後の画面の更新をしない", async () => {
    publishDefault();
    const before = current();
    write.mockImplementationOnce(async () => {
      switchWorkspace(SWITCHES[0].next);
      return { revisionId: "rev-new" };
    });
    await expect(run()).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
    expect(current()).toBe(before);
  });
});

describe("関係の承認", () => {
  it("承認全体の順番を待つ間に作業場が替わったら、後の承認を書かない", async () => {
    publish({
      entities: [
        approvedEntity("laika", "ライカ", "K0001"),
        approvedEntity("belka", "ベルカ", "K0002"),
      ],
      relations: [
        relation("rel", "laika", "belka"),
        relation("rel-2", "belka", "laika", "友人"),
      ],
    });
    const firstWrite = deferred<{ revisionId: string }>();
    reviseAndDecideAsHumanMock.mockReturnValueOnce(firstWrite.promise);
    const approve = (proposalId: string) =>
      decideCodexStructureProposal({
        proposalId,
        kind: "relation",
        status: "approved",
      });
    const first = approve("rel");
    const second = approve("rel-2");
    await vi.waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    switchWorkspace(SWITCHES[0].next);
    firstWrite.resolve({ revisionId: "rev-rel-2" });

    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBe(false);
    expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1);
  });

  // 登録済みの関係と一致していた承認は、保留の記録になる。
  const approveSatisfied = () => {
    publishWithoutRematch({
      entities: [
        approvedEntity("laika", "ライカ", "K0001"),
        approvedEntity("belka", "ベルカ", "K0002"),
      ],
      relations: [
        relation("rel", "laika", "belka"),
        relation("other", "belka", "laika", "友人"),
      ],
      existing: [existingRelation("K0001", "K0002")],
    });
    const otherWrite = deferred<{ revisionId: string }>();
    reviseAndDecideAsHumanMock.mockReturnValueOnce(otherWrite.promise);
    const other = decideCodexStructureProposal({
      proposalId: "other",
      kind: "relation",
      status: "approved",
    });
    return {
      other,
      otherWrite,
      pressed: decideCodexStructureProposal({ ...REL, status: "approved" }),
    };
  };

  it("登録済みと一致した承認の記録も、待つ間に作業場が替わったら書かない", async () => {
    const { otherWrite, pressed } = approveSatisfied();
    await vi.waitFor(() =>
      expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
    );
    switchWorkspace(SWITCHES[0].next);
    otherWrite.resolve({ revisionId: "rev-other" });
    await expect(pressed).resolves.toBe(false);
    expect(appendHumanDecisionMock).not.toHaveBeenCalled();
  });

  it("登録済みと一致した承認の記録は、作業場が同じなら 1 回書く", async () => {
    publishWithoutRematch({
      entities: [
        approvedEntity("laika", "ライカ", "K0001"),
        approvedEntity("belka", "ベルカ", "K0002"),
      ],
      relations: [relation("rel", "laika", "belka")],
      existing: [existingRelation("K0001", "K0002")],
    });
    await expect(
      decideCodexStructureProposal({ ...REL, status: "approved" }),
    ).resolves.toBeUndefined();
    expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1);
    expect(appendHumanDecisionMock.mock.calls[0]?.[0]).toMatchObject({
      proposalId: "rel",
      decision: "deferred",
      decisionJson: { reason: "already-satisfied" },
    });
  });
});

describe("実体の直し：別名に足す時の、今の Codex の読み", () => {
  const press = (
    readEntries: () => Promise<readonly CurrentCodexEntryRecord[]>,
  ): Promise<void | false> => {
    publish({ entities: [boundEntity("riku", "リクさん", "K0003")] });
    return reviseCodexStructureProposal({
      proposalId: "riku",
      patch: { addSurfaceAlias: true },
      readEntries,
    });
  };

  it("読む間に作業場が替わったら書かない", async () => {
    await press(async () => {
      switchWorkspace(SWITCHES[0].next);
      return ENTRIES;
    });
    expect(appendRevisionMock).not.toHaveBeenCalled();
  });

  it("替わった先の Codex では足せない表記でも、判定せずに抜ける（投げない）", async () => {
    await expect(
      press(async () => {
        switchWorkspace(SWITCHES[0].next);
        return ENTRIES.map((entry) => ({ ...entry, name: "リクさん" }));
      }),
    ).resolves.toBeUndefined();
    expect(appendRevisionMock).not.toHaveBeenCalled();
  });

  it("作業場が同じなら 1 回書く", async () => {
    await press(async () => ENTRIES);
    expect(appendRevisionMock).toHaveBeenCalledTimes(1);
  });
});

describe("続きの記録（関係が登録済みと一致した時の保留）", () => {
  /** リクの結び先が決まると、関係「ライカ → 師匠 → リク」が既存の関係と一致する。 */
  const publishMatchAfterResolve = () =>
    publish({
      entities: [
        approvedEntity("laika", "ライカ", "K0001"),
        unresolvedEntity("riku", "リク", "K0003"),
      ],
      relations: [relation("rel", "laika", "riku")],
      existing: [existingRelation("K0001", "K0003")],
    });
  const resolveRiku = () =>
    resolveCodexStructureBinding({
      proposalId: "riku",
      resolution: { kind: "bind-existing", entityRef: "K0003" },
    });

  /** 関係の列で前の直しを待たせたまま、続きの記録をその後ろに並べる。 */
  async function queueFollowUpBehindRelationEdit() {
    publishMatchAfterResolve();
    const relationWrite = deferred<{ revisionId: string }>();
    appendRevisionMock.mockReturnValueOnce(relationWrite.promise);
    const relationEdit = reviseCodexStructureRelation({
      proposalId: "rel",
      patch: { forwardLabel: "師匠" },
    });
    await vi.waitFor(() => expect(appendRevisionMock).toHaveBeenCalledTimes(1));
    const resolved = resolveRiku();
    await vi.waitFor(() =>
      expect(relationRow("rel")?.applicability).toBe("already-satisfied"),
    );
    return { relationWrite, settled: Promise.all([relationEdit, resolved]) };
  }

  it("関係の順番を待つ間に作業場が替わったら書かない", async () => {
    const { relationWrite, settled } = await queueFollowUpBehindRelationEdit();
    switchWorkspace(SWITCHES[0].next);
    relationWrite.resolve({ revisionId: "rev-rel-2" });
    await settled;
    expect(appendDecisionMock).not.toHaveBeenCalled();
  });

  it("作業場が同じなら、順番を待った後に 1 回だけ書く", async () => {
    const { relationWrite, settled } = await queueFollowUpBehindRelationEdit();
    relationWrite.resolve({ revisionId: "rev-rel-2" });
    await settled;
    expect(appendDecisionMock).toHaveBeenCalledTimes(1);
  });

  it("1 件目を書く間に作業場が替わったら、2 件目は書かない", async () => {
    publish({
      entities: [
        approvedEntity("laika", "ライカ", "K0001"),
        unresolvedEntity("riku", "リク", "K0003"),
      ],
      relations: [
        relation("rel", "laika", "riku"),
        relation("rel-2", "riku", "laika", "友人"),
      ],
      existing: [
        existingRelation("K0001", "K0003"),
        existingRelation("K0003", "K0001", "友人"),
      ],
    });
    appendDecisionMock.mockImplementationOnce(async () => {
      switchWorkspace(SWITCHES[0].next);
      return {};
    });
    await resolveRiku();
    expect(appendDecisionMock).toHaveBeenCalledTimes(1);
    expect(appendDecisionMock.mock.calls[0]?.[0]).toMatchObject({
      proposalId: "rel",
    });
  });

  it.each([
    {
      label: "作業場が替わったら、読んだ版を取り込まず、続きの記録も書かない",
      switches: true,
    },
    {
      label: "作業場が同じなら、読んだ版を取り込み、続きの記録を 1 回書く",
      switches: false,
    },
  ])("選び直しの後の関係の読み直しの間に$label", async ({ switches }) => {
    // rel-old は選び直しの前から一致（読み直しの対象）。rel は選び直しで一致する。
    const review = {
      entities: [
        boundEntity("laika", "ライカ", "K0003"),
        approvedEntity("belka", "ベルカ", "K0002"),
        approvedEntity("laika-2", "ライカ", "K0001"),
      ],
      relations: [
        relation("rel", "laika", "belka"),
        relation("rel-old", "laika-2", "belka"),
      ],
      existing: [existingRelation("K0001", "K0002")],
    };
    publish(review);
    expect(relationRow("rel-old")?.applicability).toBe("already-satisfied");
    const native = nativeReview(review);
    getRunMock.mockResolvedValue(native.run);
    getRunReviewBundleMock.mockResolvedValueOnce(native.bundle);
    // 読み直しの最後の読み（覚えた規則との照合）の間に替わる。
    resolveSurfacesMock.mockImplementationOnce(async () => {
      if (switches) switchWorkspace(SWITCHES[0].next);
      return { resolutions: [] };
    });
    await expect(
      rebindCodexStructureProposal({ proposalId: "laika", entityRef: "K0001" }),
    ).resolves.toBeUndefined();
    expect(getRunReviewBundleMock).toHaveBeenCalledTimes(1);
    expect(resolveSurfacesMock).toHaveBeenCalledTimes(1);
    expect(relationRow("rel")?.applicability).toBe("already-satisfied");
    expect(relationRow("rel-old")?.revisionId).toBe(
      switches ? "rev-rel-old" : "rev-rel-old-native",
    );
    expect(appendDecisionMock).toHaveBeenCalledTimes(switches ? 0 : 1);
  });
});

describe("一括承認", () => {
  const publishTwo = () =>
    publish({
      entities: [
        boundEntity("laika", "ライカ", "K0001"),
        boundEntity("belka", "ベルカ", "K0002"),
      ],
    });
  const NOTHING = {
    approved: 0,
    approvedCreateNew: 0,
    approvedBindExisting: 0,
    failed: [],
    excluded: [],
  };

  it.each(SWITCHES)(
    "今の Codex を読む間に作業場が替わったら（$label）、1 件も書かず、何も報告しない",
    async ({ next }) => {
      publishTwo();
      const result = await bulkApproveSafeCodexStructureProposals({
        readEntries: async () => {
          switchWorkspace(next);
          return ENTRIES;
        },
      });
      expect(result).toEqual(NOTHING);
      expect(reviseAndDecideAsHumanMock).not.toHaveBeenCalled();
    },
  );

  it("読む間に作業場が替わり、画面の状態も片付いていたら、外した件としても報告しない", async () => {
    publishTwo();
    const result = await bulkApproveSafeCodexStructureProposals({
      readEntries: async () => {
        switchWorkspace(SWITCHES[0].next);
        useCodexStructureExtractionStore.getState().clearProjection();
        return ENTRIES;
      },
    });
    expect(result).toEqual(NOTHING);
  });

  it("1 件目を書く間に作業場が替わったら、2 件目は書かず、書いた 1 件だけを数える", async () => {
    publishTwo();
    reviseAndDecideAsHumanMock.mockImplementationOnce(async () => {
      switchWorkspace(SWITCHES[0].next);
      return { revisionId: "rev-decided" };
    });
    const result = await bulkApproveSafeCodexStructureProposals({
      readEntries: async () => ENTRIES,
    });
    expect(result).toEqual({
      ...NOTHING,
      approved: 1,
      approvedBindExisting: 1,
    });
    expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1);
  });

  it("提案の順番を待つ間に作業場が替わったら、その件を数えず、残りも書かない", async () => {
    publishTwo();
    const editWrite = deferred<{ revisionId: string }>();
    appendRevisionMock.mockReturnValueOnce(editWrite.promise);
    const edit = reviseCodexStructureProposal({
      proposalId: "laika",
      patch: { typeRef: "T0001" },
    });
    await vi.waitFor(() => expect(appendRevisionMock).toHaveBeenCalledTimes(1));
    const bulk = bulkApproveSafeCodexStructureProposals({ entries: ENTRIES });
    switchWorkspace(SWITCHES[0].next);
    editWrite.resolve({ revisionId: "rev-laika-2" });
    await edit;
    expect(await bulk).toEqual(NOTHING);
    expect(reviseAndDecideAsHumanMock).not.toHaveBeenCalled();
  });

  it("作業場が同じなら、対象の数だけ書く", async () => {
    publishTwo();
    const result = await bulkApproveSafeCodexStructureProposals({
      readEntries: async () => ENTRIES,
    });
    expect(result).toMatchObject({ approved: 2, failed: [], excluded: [] });
    expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(2);
  });
});

describe("適用", () => {
  const apply = (onEntityApprovalsExcluded = vi.fn()) =>
    applyCodexStructureExtractionReview({
      projectId: "p1",
      entries: ENTRIES,
      onEntityApprovalsExcluded,
    });
  /** laika は承認の後に結び先の版が進んだもの（適用の前に外す）、belka は適用できるもの。 */
  const publishStale = () =>
    publish({
      entities: [
        approvedEntity("laika", "ライカ", "K0001", 0),
        approvedEntity("riku", "リク", "K0003", 0),
        approvedEntity("belka", "ベルカ", "K0002"),
      ],
    });

  it.each(SWITCHES)(
    "古い承認を外す順番を待つ間に作業場が替わったら（$label）、外す記録も commit もせず null を返す",
    async ({ next }) => {
      publishStale();
      const editWrite = deferred<{ revisionId: string }>();
      reviseAndDecideAsHumanMock.mockReturnValueOnce(editWrite.promise);
      const edit = decideCodexStructureProposal({
        proposalId: "laika",
        status: "approved",
      });
      await vi.waitFor(() =>
        expect(reviseAndDecideAsHumanMock).toHaveBeenCalledTimes(1),
      );
      const excluded = vi.fn();
      const applied = apply(excluded);
      switchWorkspace(next);
      editWrite.resolve({ revisionId: "rev-laika-2" });
      await edit;
      await expect(applied).resolves.toBeNull();
      expect(appendHumanDecisionMock).not.toHaveBeenCalled();
      expect(excluded).not.toHaveBeenCalled();
      expect(prepareApplyMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "", clears: false },
    { label: "（画面の状態が片付けられていても）", clears: true },
  ])(
    "1 件目を外す記録の間に作業場が替わったら$label、2 件目の記録も commit もしない",
    async ({ clears }) => {
      publishStale();
      appendHumanDecisionMock.mockImplementationOnce(async () => {
        switchWorkspace(SWITCHES[0].next);
        if (clears) {
          useCodexStructureExtractionStore.getState().clearProjection();
        }
        return {};
      });
      const excluded = vi.fn();
      await expect(apply(excluded)).resolves.toBeNull();
      expect(appendHumanDecisionMock).toHaveBeenCalledTimes(1);
      // 書いた 1 件は、今までどおり報告する。
      expect(excluded).toHaveBeenCalledWith([
        expect.objectContaining({ proposalId: "laika" }),
      ]);
      expect(prepareApplyMock).not.toHaveBeenCalled();
      expect(current()?.proposals[0]?.status).toBe(
        clears ? undefined : "approved",
      );
    },
  );

  it("切り替えの途中に押した適用は、記録も commit もせず null を返す", async () => {
    publishStale();
    setCurrentWorkspaceIdentity(null);
    await expect(apply()).resolves.toBeNull();
    expect(appendHumanDecisionMock).not.toHaveBeenCalled();
    expect(prepareApplyMock).not.toHaveBeenCalled();
  });

  it("commit の手順へ、送る直前に見る照合を渡す", async () => {
    publishStale();
    await expect(apply()).resolves.toBe(1);
    const options = prepareApplyMock.mock.calls[0]?.[1];
    expect(options?.isCurrent()).toBe(true);
    switchWorkspace(SWITCHES[0].next);
    expect(options?.isCurrent()).toBe(false);
  });

  it("commit の手順が送らずに止まったら null を返し、押し直しは同じ request・session を使う", async () => {
    publishStale();
    prepareApplyMock.mockRejectedValueOnce(new CodexCommitScopeChangedError());
    await expect(apply()).resolves.toBeNull();
    await expect(apply()).resolves.toBe(1);
    expect(prepareApplyMock).toHaveBeenCalledTimes(2);
    const [first, second] = prepareApplyMock.mock.calls.map(([input]) => ({
      requestId: input.requestId,
      sessionId: input.sessionId,
    }));
    expect(second).toEqual(first);
  });

  it("作業場が同じなら、古い承認の数だけ外す記録を書き、commit を 1 回する", async () => {
    publishStale();
    await expect(apply()).resolves.toBe(1);
    expect(appendHumanDecisionMock).toHaveBeenCalledTimes(2);
    expect(prepareApplyMock).toHaveBeenCalledTimes(1);
  });

  /** 適用の前の引き直しで、関係が登録済みと一致したと分かる。 */
  const publishSatisfiedOnApply = () =>
    publishWithoutRematch({
      entities: [
        approvedEntity("laika", "ライカ", "K0001"),
        approvedEntity("belka", "ベルカ", "K0002"),
      ],
      relations: [relation("rel", "laika", "belka")],
      existing: [existingRelation("K0001", "K0002")],
    });

  it("続きの記録の順番を待つ間に作業場が替わったら、記録も commit もしない", async () => {
    publishSatisfiedOnApply();
    const relationWrite = deferred<{ revisionId: string }>();
    appendRevisionMock.mockReturnValueOnce(relationWrite.promise);
    const edit = reviseCodexStructureRelation({
      proposalId: "rel",
      patch: { forwardLabel: "師匠" },
    });
    await vi.waitFor(() => expect(appendRevisionMock).toHaveBeenCalledTimes(1));
    const applied = apply();
    await vi.waitFor(() =>
      expect(relationRow("rel")?.applicability).toBe("already-satisfied"),
    );
    switchWorkspace(SWITCHES[0].next);
    relationWrite.resolve({ revisionId: "rev-rel-2" });
    await edit;
    await expect(applied).resolves.toBeNull();
    expect(appendDecisionMock).not.toHaveBeenCalled();
    expect(prepareApplyMock).not.toHaveBeenCalled();
  });

  it("外す記録の間に作業場が替わったら、関係の引き直しの結果で画面を作り直さない", async () => {
    publishWithoutRematch({
      entities: [
        approvedEntity("laika", "ライカ", "K0001", 0),
        approvedEntity("belka", "ベルカ", "K0002"),
      ],
      relations: [relation("rel", "laika", "belka")],
      existing: [existingRelation("K0001", "K0002")],
    });
    appendHumanDecisionMock.mockImplementationOnce(async () => {
      switchWorkspace(SWITCHES[0].next);
      useCodexStructureExtractionStore.getState().clearProjection();
      return {};
    });
    await expect(apply()).resolves.toBeNull();
    expect(current()).toBeUndefined();
    expect(prepareApplyMock).not.toHaveBeenCalled();
  });

  it("続きの記録の間に、別の作業場の確認画面に替わったら、その内容を読まずに抜ける（投げない）", async () => {
    publishSatisfiedOnApply();
    appendDecisionMock.mockImplementationOnce(async () => {
      switchWorkspace(SWITCHES[0].next);
      // 承認済みなのに結び先が未定：適用の内容として読むと投げる。
      publishWithoutRematch({
        entities: [
          { ...unresolvedEntity("riku", "リク", "K0003"), status: "approved" },
        ],
      });
      return {};
    });
    await expect(apply()).resolves.toBeNull();
    expect(prepareApplyMock).not.toHaveBeenCalled();
  });

  it("続きの記録を書く間に作業場が替わったら、commit をしない", async () => {
    publishSatisfiedOnApply();
    appendDecisionMock.mockImplementationOnce(async () => {
      switchWorkspace(SWITCHES[0].next);
      return {};
    });
    await expect(apply()).resolves.toBeNull();
    expect(appendDecisionMock).toHaveBeenCalledTimes(1);
    expect(prepareApplyMock).not.toHaveBeenCalled();
  });

  it("作業場が同じなら、続きの記録を 1 回書いて commit を 1 回する", async () => {
    publishSatisfiedOnApply();
    await expect(apply()).resolves.toBe(2);
    expect(appendDecisionMock).toHaveBeenCalledTimes(1);
    expect(prepareApplyMock).toHaveBeenCalledTimes(1);
  });
});
