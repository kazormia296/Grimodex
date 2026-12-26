// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeProseMirrorDocument } from "@/features/narrative-extraction/source/proseMirrorSerializer";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import type {
  NarrativeCorpusDocument,
  NarrativeSourceView,
} from "@/features/narrative-extraction/source/types";
import { parsePlotReviewResponse } from "@/features/plot-threads/extraction/plotReviewInput";
import { buildD4PlotReviewPayload } from "./d4PlotReviewPayload";
import { buildD4PlotReviewUnits } from "./d4PlotReviewUnits";

const hooks = vi.hoisted(() => ({
  mutateDevelopmentId: false,
  rejectReview: false,
  manifestOptions: null as unknown,
}));
vi.mock(
  "@/features/plot-threads/extraction/plotDevelopmentAdapter",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/plot-threads/extraction/plotDevelopmentAdapter")
      >();
    return {
      ...actual,
      adaptPlotDevelopments(
        input: Parameters<typeof actual.adaptPlotDevelopments>[0],
      ) {
        const result = actual.adaptPlotDevelopments(input);
        return hooks.mutateDevelopmentId
          ? {
              ...result,
              candidates: result.candidates.map((candidate) => ({
                ...candidate,
                developments: candidate.developments.map(
                  ({ inference, ...rest }) => ({
                    ...rest,
                    inference: {
                      ...inference,
                      payload: {
                        ...inference.payload,
                        developmentId: `altered:${inference.payload.developmentId}`,
                      },
                    },
                  }),
                ),
              })),
            }
          : result;
      },
    };
  },
);
vi.mock(
  "@/features/plot-threads/extraction/seedManifest",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/plot-threads/extraction/seedManifest")
      >();
    return {
      ...actual,
      buildPlotThreadSeedManifest(
        index: Parameters<typeof actual.buildPlotThreadSeedManifest>[0],
        options: Parameters<typeof actual.buildPlotThreadSeedManifest>[1],
      ) {
        hooks.manifestOptions = options;
        return actual.buildPlotThreadSeedManifest(index, options);
      },
    };
  },
);
vi.mock(
  "@/features/plot-threads/extraction/plotReviewPlan",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/plot-threads/extraction/plotReviewPlan")
      >();
    return {
      ...actual,
      buildPlotReviewPlan(
        plan: Parameters<typeof actual.buildPlotReviewPlan>[0],
        chosen: Parameters<typeof actual.buildPlotReviewPlan>[1],
      ) {
        if (hooks.rejectReview && plan.planned[0])
          return {
            units: [],
            rejected: [
              {
                hypothesisId: plan.planned[0].hypothesisId,
                reason: "duplicate-marker" as const,
              },
            ],
            unappliedChoices: [],
          };
        return actual.buildPlotReviewPlan(plan, chosen);
      },
    };
  },
);
afterEach(() => {
  hooks.mutateDevelopmentId = false;
  hooks.rejectReview = false;
  hooks.manifestOptions = null;
});

function paragraph(text: string) {
  return { type: "paragraph", content: text ? [{ type: "text", text }] : [] };
}

function canonicalFromParagraphs(paragraphs: string[]) {
  const result = serializeProseMirrorDocument(
    JSON.stringify({ type: "doc", content: paragraphs.map(paragraph) }),
  );
  if (!result.ok)
    throw new Error(`Serialization failed: ${result.diagnostics}`);
  return result.canonical;
}

async function fixture(...scenes: string[][]) {
  const documents: NarrativeCorpusDocument[] = [];
  const sourceViews: NarrativeSourceView[] = [];
  for (const [orderIndex, paragraphs] of scenes.entries()) {
    const number = orderIndex + 1;
    const document: NarrativeCorpusDocument = {
      ref: `D${String(number).padStart(6, "0")}`,
      sourceKey: `project:scene:scene-${number}`,
      parentRef: null,
      title: `Scene ${number}`,
      orderIndex,
      canonical: canonicalFromParagraphs(paragraphs),
      contentDigest: `sha256:${"2".repeat(64)}`,
      documentDigest: `sha256:${"3".repeat(64)}`,
      artifactDigest: `sha256:${"5".repeat(64)}`,
      origin: {
        kind: "project-node",
        projectId: "project-a",
        nodeId: `scene-${number}`,
        sourceVersion: 7,
        sourceUpdatedAt: "2026-08-10T00:00:00.000Z",
        sourceUri: null,
      },
    };
    documents.push(document);
    sourceViews.push(
      await buildNarrativeSourceView({
        ref: `S${String(number).padStart(4, "0")}`,
        document,
        documentRange: { start: 0, end: document.canonical.text.length },
      }),
    );
  }
  return {
    snapshot: {
      schemaVersion: 1 as const,
      id: "snapshot-a",
      snapshotId: "snapshot-a",
      createdAt: "2026-08-10T00:01:00.000Z",
      language: "ja" as const,
      normalizerVersion: "gdx-canonical-text/1" as const,
      origin: { kind: "grimodex-project" as const, projectId: "project-a" },
      documents,
      omissions: [],
      digest: `sha256:${"1".repeat(64)}` as const,
      artifactDigest: `sha256:${"5".repeat(64)}` as const,
    },
    sourceViews,
    sceneDocumentRefs: new Map(
      documents.map((doc) => [
        doc.origin.kind === "project-node" ? doc.origin.nodeId : "",
        doc.ref,
      ]),
    ),
  };
}

const first = {
  advancement: "progresses",
  materiality: "major",
  centrality: "primary",
  explanation: "進展する",
  citations: [{ sourceRef: "S0002", quote: "帰り道を見つける" }],
};
const second = {
  advancement: "establishes",
  materiality: "major",
  centrality: "primary",
  explanation: "旅立つ",
  citations: [{ sourceRef: "S0001", quote: "旅に出る" }],
};
const candidate = (
  developments = [first, second],
  centralConcern = "帰路を探す",
) => ({
  name: "帰還",
  description: "故郷への旅",
  centralConcern,
  developments,
});

async function input(
  scenes = [["旅に出る。地図を失う。"], ["帰り道を見つける。家が見える。"]],
  rows: unknown[] = [candidate()],
  overrides: Record<string, unknown> = {},
) {
  const context = await fixture(...scenes);
  const sources =
    (overrides.sources as ReadonlyMap<string, string> | undefined) ??
    new Map([
      ...["S0001", "S0002"].map((ref, i) => [ref, `scene-${i + 1}`] as const),
    ]);
  const parse = parsePlotReviewResponse(
    JSON.stringify({ version: "plot-review-response@1", candidates: rows }),
    { sources, entryIds: new Set() },
  );
  if (!parse.ok) throw new Error(parse.reason);
  let id = 0;
  return {
    parse,
    snapshot: context.snapshot,
    sourceViews: context.sourceViews,
    sceneDocumentRefs: context.sceneDocumentRefs,
    coverage: "partial" as const,
    prominence: "supporting" as const,
    scopeEntry: "unknown" as const,
    hasStableClosureEvidence: false,
    catalog: [],
    resolveExistingMarker: () => ({ status: "absent" as const }),
    createId: () => `id-${++id}`,
    ...overrides,
  };
}

async function build(rows?: unknown[], overrides?: Record<string, unknown>) {
  return buildD4PlotReviewUnits(await input(undefined, rows, overrides));
}

describe("buildD4PlotReviewUnits", () => {
  it("解決済み返事を順序付き review unit にまとめ、全根拠を返す", async () => {
    const result = await build();
    expect(result.drops).toEqual([]);
    expect(result.items).toHaveLength(1);
    const [item] = result.items;
    expect(item.index).toBe(0);
    expect(item.unit.blocked).toBe(false);
    expect("intent" in item.unit).toBe(false);
    expect(item.unit.threadProposal.payload).toMatchObject({
      binding: { kind: "create-new" },
      name: "帰還",
      description: { kind: "set-on-create", value: "故郷への旅" },
      prominence: "supporting",
      core: {
        kind: "composite",
        components: [],
        unifyingConcern: "帰路を探す",
      },
    });
    expect(
      item.unit.markerProposals.map((marker) => [
        marker.payload.documentRef,
        marker.payload.phaseType,
      ]),
    ).toEqual([
      ["D000001", "introduce"],
      ["D000002", "develop"],
    ]);
    expect(
      item.unit.markerProposals.every(
        (marker) =>
          marker.payload.note === null &&
          marker.payload.existing.status === "absent",
      ),
    ).toBe(true);
    expect(item.anchors.map((anchor) => anchor.quote)).toEqual([
      "帰り道を見つける",
      "旅に出る",
    ]);
    expect(
      item.unit.markerProposals.flatMap(
        (marker) => marker.payload.evidenceAnchorIds,
      ),
    ).toEqual(item.anchors.map((anchor) => anchor.id).reverse());
  });

  it("非材料の展開を未採用として理由付きで返し、payload には保存しない", async () => {
    const result = await build([
      candidate([
        { ...first, materiality: "minor", centrality: "secondary" },
        first,
        second,
      ]),
    ]);
    expect(result.unadopted).toEqual([
      {
        stage: "signals",
        reason: "non-material-development",
        index: 0,
      },
    ]);
    const saved = buildD4PlotReviewPayload(result.items[0].unit);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.payload.markers).toHaveLength(2);
    expect(JSON.stringify(saved)).not.toContain("unadopted");
  });

  it("marker に使わない解決済み根拠も保持する", async () => {
    const result = await build([
      candidate([
        first,
        second,
        {
          advancement: "progresses",
          materiality: "minor",
          centrality: "secondary",
          explanation: "背景",
          citations: [{ sourceRef: "S0001", quote: "地図を失う" }],
        },
      ]),
    ]);
    expect(result.items[0].unit.markerProposals).toHaveLength(2);
    expect(result.items[0].anchors).toHaveLength(3);
  });

  it("呼び手の prominence・scope・closure・既存照合と marker resolver を通す", async () => {
    const resolves = { ...first, advancement: "resolves" };
    const result = await build([candidate([resolves, second])], {
      prominence: "minor",
      scopeEntry: "preexisting-before-scope",
      hasStableClosureEvidence: true,
      catalog: [
        {
          ref: "PT1",
          name: "帰還",
          coreKind: "composite",
          markerDocumentRefs: ["D000001"],
        },
      ],
      resolveExistingMarker: () => ({
        status: "same-scene-different-phase",
        markerRefs: ["M1"],
      }),
    });
    const item = result.items[0];
    expect(item.unit.threadProposal.payload.prominence).toBe("minor");
    expect(item.unit.threadProposal.payload.binding).toEqual({
      kind: "bind-existing",
      threadRef: "PT1",
    });
    expect(item.unit.threadProposal.payload.description).toEqual({
      kind: "fill-if-empty",
      value: "故郷への旅",
    });
    expect(
      item.unit.markerProposals.map((marker) => marker.payload.phaseType),
    ).toEqual(["develop", "resolve"]);
    expect(item.unit.blocked).toBe(true);
    expect(item.unit.blockedReason).toBe("same-scene-different-phase");
  });

  it("各段で落ちた候補を一度だけ、元の番号で返す", async () => {
    const unknownCitation = candidate([
      { ...first, citations: [{ sourceRef: "S0002", quote: "存在しない" }] },
      second,
    ]);
    const mismatch = candidate([first, second]);
    const noMaterial = candidate([
      { ...first, materiality: "minor", centrality: "secondary" },
      { ...second, materiality: "minor", centrality: "secondary" },
    ]);
    const noConcern = candidate([first, second], "　");
    const oneScene = candidate([second]);
    expect((await build([unknownCitation])).drops).toContainEqual({
      stage: "evidence",
      reason: "unresolved-citation",
      index: 0,
    });
    expect(
      (
        await build([mismatch], {
          sources: new Map([
            ["S0001", "scene-1"],
            ["S0002", "scene-1"],
          ]),
        })
      ).drops,
    ).toContainEqual({
      stage: "signals",
      reason: "document-mismatch",
      index: 0,
    });
    expect((await build([noMaterial])).drops).toContainEqual({
      stage: "signals",
      reason: "no-material-development",
      index: 0,
    });
    expect((await build([noConcern])).drops).toContainEqual({
      stage: "hypothesis",
      reason: "no-hypothesis",
      index: 0,
    });
    const result = await build([candidate(), unknownCitation, oneScene]);
    expect(result.items.map(({ index }) => index)).toEqual([0]);
    expect(result.drops.map(({ index }) => index)).toEqual([1, 2]);
    expect(result.drops).toContainEqual({
      stage: "evidence",
      reason: "unresolved-citation",
      index: 1,
    });
    expect(result.drops).toContainEqual({
      stage: "eligibility",
      reason: "not-meeting-new-thread-minimum",
      index: 2,
    });
  });

  it("parse が落とした番号と採用候補の番号を別々に保持する", async () => {
    const unknownEntry = { ...candidate(), relatedEntryIds: ["x"] };
    const result = await build([{}, candidate()]);
    expect(result.drops).toContainEqual({
      stage: "parse",
      reason: "invalid-candidate",
      index: 0,
    });
    expect((await build([unknownEntry])).drops).toStrictEqual([
      { stage: "parse", reason: "unknown-entry", index: 0 },
    ]);
    expect(result.items.map(({ index }) => index)).toEqual([0]);
  });

  it("複数の強い既存一致は unresolved としてブロックする", async () => {
    const records = ["PT1", "PT2"].map((ref) => ({
      ref,
      name: "帰還",
      coreKind: "composite" as const,
      markerDocumentRefs: ["D000001"],
    }));
    const result = await build(undefined, { catalog: records });
    expect(result.items[0].unit.threadProposal.payload.binding).toEqual({
      kind: "unresolved",
      candidateThreadRefs: ["PT1", "PT2"],
    });
    expect(result.items[0].unit.blocked).toBe(true);
    expect(result.items[0].unit.markerProposals).toEqual([]);
    expect(result.items[0].anchors).toHaveLength(2);
  });

  it("P04 の developmentId を変更しても inference ID を marker に渡す", async () => {
    hooks.mutateDevelopmentId = true;
    const result = await build();
    expect(result.drops).toEqual([]);
    expect(
      result.items[0].unit.markerProposals.flatMap(
        (marker) => marker.payload.developmentInferenceIds,
      ),
    ).toEqual(["id-4", "id-3"]);
  });

  it("review plan の rejected を review-unit drop にする", async () => {
    hooks.rejectReview = true;
    expect((await build()).drops).toContainEqual({
      stage: "review-unit",
      reason: "duplicate-marker",
      index: 0,
    });
  });

  it("seed manifest に空白でない関心と全根拠 site 数を渡す", async () => {
    await build();
    const options = hooks.manifestOptions as {
      resolveHasCoreConcern: (key: string) => boolean;
      resolveExactEvidenceSites: (key: string) => number;
    } | null;
    expect(options?.resolveHasCoreConcern("0")).toBe(true);
    expect(options?.resolveExactEvidenceSites("0")).toBe(2);
    await build([candidate([first, second], "　")]);
    const blankOptions = hooks.manifestOptions as {
      resolveHasCoreConcern: (key: string) => boolean;
    } | null;
    expect(blankOptions?.resolveHasCoreConcern("0")).toBe(false);
  });
});
