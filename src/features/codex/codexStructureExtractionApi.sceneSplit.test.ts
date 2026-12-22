import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IdentityCorrectionSurfaceInput,
  IdentityCorrectionSurfaceOutcome,
  IdentityCorrectionSurfaceResolveResult,
} from "../../../electron/shared/ipcContract";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  prepass: vi.fn(),
  setting: vi.fn(),
  resolve: vi.fn(),
  apply: vi.fn(),
}));

vi.mock("@/application/narrative-extraction/projectSnapshotAdapter", () => ({
  buildProjectNarrativeSnapshot: mocks.snapshot,
}));
vi.mock("./extraction/entityCandidatePrepass", () => ({
  runEntityCandidatePrepass: mocks.prepass,
}));
vi.mock("./identityCorrectionApi", () => ({
  resolveIdentityCorrectionSurfaces: mocks.resolve,
  applyIdentityCorrectionExtraction: mocks.apply,
}));
vi.mock("@/features/settings/api", async (original) => ({
  ...(await original<typeof import("@/features/settings/api")>()),
  getProjectSetting: mocks.setting,
}));

import { resetNarrativeArtifactIndexForTests } from "@/application/narrative-extraction/artifactRepository";
import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import {
  resetCodexStructureExtractionApiCachesForTests,
  startCodexStructureExtraction,
} from "./codexStructureExtractionApi";
import { resetCodexStructureExtractionStoreForTests } from "./codexStructureExtractionStore";

const typeCatalog = [
  {
    ref: "T0001",
    sourceKey: "character",
    slug: "character",
    label: "character",
    coarseClassHints: ["person" as const],
    expectedVersion: 1,
  },
];
const projectDoc = (nodeId: string, orderIndex: number, text: string) => ({
  sourceKey: `project:scene:${nodeId}`,
  parentSourceKey: null,
  title: nodeId,
  orderIndex,
  proseMirrorJson: JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  }),
  origin: {
    kind: "project-node" as const,
    projectId: "p1",
    nodeId,
    sourceVersion: 1,
    sourceUpdatedAt: "2026-08-10T00:00:00.000Z",
    sourceUri: null,
  },
});
const occurrence = (
  name: string,
  documentRef: string,
  index: number,
  text: string,
) => ({
  sourceRef: `source-${index}`,
  documentRef,
  quote: text,
  canonicalRange: {
    start: text.indexOf(name),
    end: text.indexOf(name) + name.length,
  },
  context: {
    prefix: text.slice(0, text.indexOf(name)),
    suffix: text.slice(text.indexOf(name) + name.length),
  },
  evidence: {
    id: `evidence-${name}-${index + 1}`,
    quote: text,
    documentRef,
    method: "exact",
  },
});
const entry = (id: string) => ({
  ref: id.toUpperCase(),
  sourceKey: `entry-${id}`,
  name: `項目${id.toUpperCase()}`,
  aliases: [],
  typeRef: "T0001",
  expectedVersion: 1,
});

function resolution(
  inputs: readonly IdentityCorrectionSurfaceInput[],
  outcome: (
    surface: string,
    sceneId: string | null,
  ) => IdentityCorrectionSurfaceOutcome,
): IdentityCorrectionSurfaceResolveResult {
  return {
    resolutions: inputs.map(({ surface, sceneIds }) => ({
      byScene: sceneIds.map((sceneId) => ({
        sceneId,
        outcome: outcome(surface, sceneId),
      })),
    })),
    unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
  };
}

type Projection = Awaited<ReturnType<typeof startCodexStructureExtraction>>;
const rows = (proposals: Projection["proposals"]) =>
  proposals.map((p) => [
    p.displayTitle,
    p.proposal.payload.binding.kind,
    p.proposal.payload.binding.kind === "bind-existing"
      ? p.proposal.payload.binding.entityRef
      : null,
    p.evidence.map((e) => e.anchorId),
    p.evidence.map((e) => e.sceneId),
  ]);
const relations = (proposals: Projection["relationProposals"]) =>
  proposals.map((p) => [
    [p.proposal.payload.subjectEntityId, p.proposal.payload.objectEntityId],
    p.evidence.map((e) => e.anchorId),
  ]);
const bound = (
  entryId: string,
  ruleRevisionId: string,
  scope: "scene" | "project" = "scene",
) => ({ kind: "bound" as const, entryId, ruleRevisionId, scope });
async function extract(
  options: {
    surface?: string;
    existingEntries?: ReturnType<typeof entry>[];
    unmapped?: boolean;
  } = {},
) {
  const surface = options.surface ?? "羅紗";
  const text = `${surface}と蓮は友人だ`;
  const snapshot = await buildNarrativeCorpusSnapshot({
    snapshotId: "scene-split",
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "p1" },
    omissions: [],
    createdAt: "2026-08-10T00:01:00.000Z",
    documents: ["s1", "s2"].map((id, index) => projectDoc(id, index, text)),
  });
  if (!snapshot.ok) throw new Error("snapshot build failed");
  mocks.snapshot.mockResolvedValue({
    ok: true,
    snapshot: snapshot.snapshot,
    diagnostics: [],
  });
  const docs = snapshot.snapshot.documents;
  mocks.prepass.mockResolvedValue({
    status: "complete",
    rejections: [],
    seeds: [surface, "蓮"].map((name) => ({
      seedId: `seed-${name}`,
      surface: name,
      normalizedSurface: name,
      features: {
        occurrenceCount: 2,
        appearsAsProperName: true,
        appearsInDialogue: false,
        appearsInNarration: true,
      },
      occurrences: [
        ...docs.map(({ ref }, i) => occurrence(name, ref, i, text)),
        ...(options.unmapped ? [occurrence(name, "unknown", 2, text)] : []),
      ],
    })),
  });
  return startCodexStructureExtraction({
    projectId: "p1",
    folderId: "f1",
    sceneIds: ["s1", "s2"],
    authority: {
      projectId: "p1",
      currentProjectId: () => "p1",
      workspacePath: "/w",
      workspaceOpenRevision: 1,
    },
    workspacePath: "/w",
    openRevision: 1,
    useAi: false,
    skipNativePersist: true,
    typeCatalog,
    ...(options.existingEntries
      ? { existingEntries: options.existingEntries }
      : {}),
  });
}

beforeEach(() => {
  setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
  resetNarrativeArtifactIndexForTests();
  resetCodexStructureExtractionStoreForTests();
  resetCodexStructureExtractionApiCachesForTests();
  let id = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(
    (() => `fixed-${++id}`) as typeof crypto.randomUUID,
  );
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.setting.mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  setCurrentWorkspaceIdentity(null);
});

describe("Codex extraction scene splits", () => {
  it.each(["none", "read-failure"] as const)(
    "locks the unsplit baseline for %s",
    async (mode) => {
      if (mode === "none")
        mocks.resolve.mockImplementation(
          async (
            _p: string,
            inputs: readonly IdentityCorrectionSurfaceInput[],
          ) => resolution(inputs, () => ({ kind: "none" })),
        );
      else mocks.resolve.mockRejectedValue(new Error("unavailable"));
      const projection = await extract();
      expect(rows(projection.proposals)).toEqual([
        [
          "羅紗",
          "create-new",
          null,
          ["evidence-羅紗-1", "evidence-羅紗-2"],
          ["s1", "s2"],
        ],
        [
          "蓮",
          "create-new",
          null,
          ["evidence-蓮-1", "evidence-蓮-2"],
          ["s1", "s2"],
        ],
      ]);
      expect(relations(projection.relationProposals)).toEqual([
        [
          ["ne-1", "ne-2"],
          ["evidence-羅紗-1", "evidence-羅紗-2"],
        ],
      ]);
      expect(mocks.resolve.mock.calls[0]?.[1]).toEqual([
        { surface: "羅紗", sceneIds: ["s1", "s2"] },
        { surface: "蓮", sceneIds: ["s1", "s2"] },
      ]);
      expect(mocks.apply).not.toHaveBeenCalled();
    },
  );

  it("splits same-title proposals and keeps relation evidence on matching endpoints", async () => {
    mocks.resolve.mockImplementation(
      async (_p: string, inputs: readonly IdentityCorrectionSurfaceInput[]) =>
        resolution(inputs, (s, scene) =>
          s === "羅紗" && scene === "s1"
            ? bound("entry-x", "rx")
            : { kind: "none" },
        ),
    );
    const { proposals, relationProposals } = await extract({
      existingEntries: [entry("x"), entry("y")],
    });
    const same = proposals.filter((p) => p.displayTitle === "羅紗");
    expect(rows(same)).toEqual([
      ["羅紗", "create-new", null, ["evidence-羅紗-1"], ["s1"]],
      ["羅紗", "create-new", null, ["evidence-羅紗-2"], ["s2"]],
    ]);
    expect(new Set(same.map((p) => p.proposalId)).size).toBe(2);
    expect(new Set(same.map((p) => p.hypothesisId)).size).toBe(2);
    expect(
      new Set(same.map((p) => p.proposal.payload.narrativeEntityId)).size,
    ).toBe(2);
    expect(relations(relationProposals)).toEqual([
      [["ne-1", "ne-3"], ["evidence-羅紗-1"]],
      [["ne-2", "ne-3"], ["evidence-羅紗-2"]],
    ]);
  });

  it("applies scene and project rules separately, but leaves conflict and unmapped appearances whole", async () => {
    const twoRules = async (
      _p: string,
      inputs: readonly IdentityCorrectionSurfaceInput[],
    ) =>
      resolution(inputs, (s, scene) =>
        s === "羅紗" && scene === "s1"
          ? bound("entry-x", "scene-rule")
          : s === "羅紗"
            ? bound("entry-y", "project-rule", "project")
            : { kind: "none" },
      );
    mocks.resolve.mockImplementation(twoRules);
    const both = await extract({ existingEntries: [entry("x"), entry("y")] });
    expect(
      rows(both.proposals.filter((p) => p.displayTitle === "羅紗")),
    ).toEqual([
      ["羅紗", "create-new", null, ["evidence-羅紗-1"], ["s1"]],
      ["羅紗", "create-new", null, ["evidence-羅紗-2"], ["s2"]],
    ]);

    resetCodexStructureExtractionStoreForTests();
    resetCodexStructureExtractionApiCachesForTests();
    mocks.resolve.mockImplementation(
      async (_p: string, inputs: readonly IdentityCorrectionSurfaceInput[]) =>
        resolution(inputs, (s, scene) =>
          s === "羅紗" && scene === "s1"
            ? {
                kind: "bound",
                entryId: "entry-x",
                ruleRevisionId: "rx",
                scope: "scene",
              }
            : s === "羅紗" && scene === "s2"
              ? { kind: "conflict", ruleRevisionIds: ["ry", "rz"] }
              : { kind: "none" },
        ),
    );
    expect(
      (await extract()).proposals.filter((p) => p.displayTitle === "羅紗"),
    ).toHaveLength(1);
    resetCodexStructureExtractionStoreForTests();
    resetCodexStructureExtractionApiCachesForTests();
    expect(
      (await extract({ unmapped: true })).proposals.filter(
        (p) => p.displayTitle === "羅紗",
      ),
    ).toHaveLength(1);
  });

  it("counts missing catalog targets once and keeps remaining relational or dismissed groups", async () => {
    mocks.resolve.mockImplementation(
      async (_p: string, inputs: readonly IdentityCorrectionSurfaceInput[]) =>
        resolution(inputs, (s, scene) =>
          s === "羅紗" && scene === "s1"
            ? {
                kind: "bound",
                entryId: "missing",
                ruleRevisionId: "rm",
                scope: "scene",
              }
            : s === "羅紗"
              ? {
                  kind: "bound",
                  entryId: "entry-x",
                  ruleRevisionId: "rx",
                  scope: "project",
                }
              : { kind: "none" },
        ),
    );
    expect(
      (await extract({ existingEntries: [entry("x")] }))
        .identityCorrectionRulesWithoutCatalogEntry,
    ).toBeUndefined();
    const split = async (surface: string) => {
      mocks.resolve.mockImplementation(
        async (_p: string, inputs: readonly IdentityCorrectionSurfaceInput[]) =>
          resolution(inputs, (s, scene) =>
            s === surface && scene === "s1"
              ? bound("entry-x", "rx")
              : { kind: "none" },
          ),
      );
      return extract({ surface, existingEntries: [entry("x")] });
    };
    expect(
      (await split("兄さん")).proposals.filter(
        (p) => p.displayTitle === "兄さん",
      ),
    ).toHaveLength(2);
    mocks.setting.mockResolvedValue(JSON.stringify(["羅紗"]));
    resetCodexStructureExtractionStoreForTests();
    resetCodexStructureExtractionApiCachesForTests();
    expect(
      (await split("羅紗")).proposals.filter((p) => p.displayTitle === "羅紗"),
    ).toHaveLength(2);
  });
});
