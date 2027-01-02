// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import { parsePlotReviewResponse } from "@/features/plot-threads/extraction/plotReviewInput";
import { buildD4SourceSnapshot } from "./d4Source";
import { reopenD4PlotReview, saveD4PlotReview } from "./d4PlotReviewSave";
import type { SaveProposalSetPayload } from "./nativeApi";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke }));

const binding = {
  authorityId: "workspace",
  generation: 1,
  authorityInstanceId: "1",
};
const ref = { projectId: "project", runId: "review" };
const task = {
  runId: ref.runId,
  taskId: "task",
  taskKind: "d4.review.plot-thread",
  attemptId: "attempt",
};
const completed = { status: "completed", completedAt: "2026-12-03T00:00:00Z" };
const run = {
  ...ref,
  ...completed,
  surfacePathId: "d4.review",
  specJson: { domain: "plot-thread" },
};
const secret = ["依頼の全文をここに置く", "除外した設定の文"];

async function reply() {
  const sceneIds = ["a", "b", "c"];
  const texts = ["旅に出る", "地図を探す", "港に着く"];
  const source = await buildD4SourceSnapshot({
    projectId: ref.projectId,
    language: "ja",
    snapshotId: "snapshot",
    createdAt: completed.completedAt,
    sceneIds,
    confirmedSceneIds: sceneIds,
    rows: sceneIds.map((nodeId, orderIndex) => ({
      nodeId,
      orderIndex,
      parentId: null,
      title: nodeId,
      sortOrder: nodeId,
      storyTimeOrder: null,
      version: 1,
      updatedAt: completed.completedAt,
      sourceUri: null,
      unsettled: false,
      externalConflict: false,
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: texts[orderIndex] }],
          },
        ],
      }),
    })),
  });
  if (!source.ok) throw new Error(source.reason);
  const { snapshot } = source;
  const sourceViews = await Promise.all(
    snapshot.documents.map((document, i) =>
      buildNarrativeSourceView({
        ref: `S000${i + 1}`,
        document,
        documentRange: { start: 0, end: document.canonical.text.length },
      }),
    ),
  );
  const parse = parsePlotReviewResponse(
    JSON.stringify({
      version: "plot-review-response@1",
      candidates: texts.slice(0, 2).map((name, i) => ({
        name,
        description: name,
        centralConcern: name,
        developments: [
          {
            advancement: "establishes",
            materiality: "major",
            centrality: "primary",
            explanation: name,
            citations: [{ sourceRef: sourceViews[i].ref, quote: name }],
          },
          {
            advancement: "progresses",
            materiality: "major",
            centrality: "primary",
            explanation: texts[2],
            citations: [{ sourceRef: sourceViews[2].ref, quote: texts[2] }],
          },
        ],
      })),
    }),
    {
      sources: new Map(sourceViews.map((view, i) => [view.ref, sceneIds[i]])),
      entryIds: new Set(),
    },
  );
  if (!parse.ok) throw new Error(parse.reason);
  let next = 0;
  return {
    snapshot,
    sourceViews,
    customInstruction: secret[0],
    parse: { ...parse, sentEntries: [{ name: secret[1] }] },
    sceneDocumentRefs: new Map(
      snapshot.documents.map((doc) => [doc.origin.nodeId, doc.ref]),
    ),
    coverage: "partial" as const,
    prominence: "supporting" as const,
    scopeEntry: "unknown" as const,
    hasStableClosureEvidence: false,
    catalog: [],
    resolveExistingMarker: () => ({ status: "absent" as const }),
    createId: () => `id-${++next}`,
  };
}

beforeEach(() => {
  invoke
    .mockReset()
    .mockResolvedValueOnce({
      runId: ref.runId,
      taskIds: [task.taskId],
      status: "running",
    })
    .mockResolvedValueOnce({ claimed: true, task });
});

function saved() {
  invoke.mockImplementationOnce(
    (_command, { payload }: { payload: SaveProposalSetPayload }) => ({
      proposalSetId: "set",
      proposals: payload.proposals.map(({ proposalKey }, i) => ({
        proposalKey,
        proposalId: `p${i}`,
        revisionId: `v${i}`,
        status: "unreviewed",
      })),
    }),
  );
  let finished = false;
  invoke.mockImplementation((command) => {
    if (command === "narrative_extraction_finish_task") {
      finished = true;
      return { ...task, ...completed };
    }
    if (command === "narrative_extraction_get_run") {
      return {
        run: finished ? run : { ...run, status: "running", completedAt: null },
      };
    }
    throw new Error(command);
  });
}

it("筋ごとの引用を保存してから完了し、依頼と除外した設定を残さない", async () => {
  saved();
  const result = await saveD4PlotReview(await reply(), binding);
  expect(result).toMatchObject({ ...ref, proposalSetId: "set" });
  expect(invoke.mock.calls.map(([name]) => name)).toEqual([
    "narrative_extraction_create_run",
    "narrative_extraction_claim_task",
    "narrative_extraction_save_proposal_set",
    "narrative_extraction_finish_task",
    "narrative_extraction_get_run",
  ]);
  for (const text of secret)
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(text);
  for (const [, args] of invoke.mock.calls.slice(0, 4))
    expect(args.workspaceBinding).toEqual(binding);
  expect(invoke.mock.calls[0][1].payload).toMatchObject({
    scopeJson: { sceneIds: ["a", "b", "c"] },
    specJson: run.specJson,
    surfacePathId: run.surfacePathId,
  });
  const payload: SaveProposalSetPayload = invoke.mock.calls[2][1].payload;
  expect(payload.setKind).toBe("d4.plot-thread.review@1");
  expect(
    payload.proposals.map(({ reconciliationEnvelope: e }) =>
      e?.schemaVersion === 1 ? e.evidenceSet : undefined,
    ),
  ).toMatchObject([
    [
      { quote: "旅に出る", sourceKey: "project:scene:a" },
      { quote: "港に着く" },
    ],
    [
      { quote: "地図を探す", sourceKey: "project:scene:b" },
      { quote: "港に着く" },
    ],
  ]);
  const proposals = payload.proposals.map(({ payloadJson, kind }, i) => ({
    payloadJson,
    kind,
    proposalSetId: "set",
    proposalId: `p${i}`,
    currentRevisionId: `v${i}`,
    status: "unreviewed",
  }));
  invoke.mockResolvedValueOnce({ run }).mockResolvedValueOnce({
    ...ref,
    proposalSet: { ...ref, proposalSetId: "set", setKind: payload.setKind },
    proposals: [...proposals.reverse(), { kind: "foreshadow.thread.review" }],
    plotEvidenceByRevision: {
      v0: {
        freshness: "stale",
        quotes: [{ sceneTitle: "出発", quote: "旅に出る" }],
      },
      v1: {
        freshness: "fresh",
        quotes: [{ sceneTitle: "改題", quote: "地図を探す" }],
      },
    },
  });
  expect((await reopenD4PlotReview(ref)).proposals).toMatchObject([
    {
      proposalId: "p1",
      currentRevisionId: "v1",
      freshness: "fresh",
      quotes: [{ sceneTitle: "改題", quote: "地図を探す" }],
    },
    {
      proposalId: "p0",
      currentRevisionId: "v0",
      freshness: "stale",
      quotes: [{ sceneTitle: "出発", quote: "旅に出る" }],
    },
  ]);
});

it("同じ候補でも旧版の引用を現行版の根拠には使わない", async () => {
  invoke
    .mockReset()
    .mockResolvedValueOnce({ run })
    .mockResolvedValueOnce({
      ...ref,
      proposalSet: {
        ...ref,
        proposalSetId: "set",
        setKind: "d4.plot-thread.review@1",
      },
      proposals: [
        {
          kind: "plot.thread.review",
          proposalSetId: "set",
          proposalId: "p0",
          currentRevisionId: "v1",
        },
      ],
      plotEvidenceByRevision: {
        v0: { freshness: "fresh", quotes: [{ quote: "旧版" }] },
      },
    });
  await expect(reopenD4PlotReview(ref)).rejects.toThrow(
    "NEX_D4_RESUME_REVISION_INCONSISTENT",
  );
});

it("三つの筋のうち名前が空の一件だけを外し、二件を保存する", async () => {
  saved();
  const input = await reply();
  const [a, b] = input.parse.candidates;
  const blank = { ...a, name: "　" };
  const save = (candidates: typeof input.parse.candidates) =>
    saveD4PlotReview(
      { ...input, parse: { ...input.parse, candidates } },
      binding,
    );
  expect(await save([blank])).toMatchObject({
    outcome: "all-dropped",
    drops: [{ index: 0, reason: "blank-name" }],
  });
  expect(invoke).not.toHaveBeenCalled();
  expect(await save([a, blank, b])).toMatchObject({
    outcome: "saved",
    drops: [{ index: 1, reason: "blank-name" }],
  });
  const payload: SaveProposalSetPayload = invoke.mock.calls[2][1].payload;
  expect(payload.proposals).toMatchObject([
    { payloadJson: { thread: { name: a.name } } },
    { payloadJson: { thread: { name: b.name } } },
  ]);
});

it("候補がない返事では作業も提案も作らない", async () => {
  const input = await reply();
  expect(
    await saveD4PlotReview(
      {
        ...input,
        parse: { outcome: "no-candidates", candidates: [], dropped: [] },
      },
      binding,
    ),
  ).toMatchObject({ outcome: "no-candidates" });
  expect(invoke).not.toHaveBeenCalled();
});

it("作業を取得できなければ取り消し、提案を保存しない", async () => {
  invoke
    .mockReset()
    .mockResolvedValueOnce({ runId: ref.runId, taskIds: [task.taskId] })
    .mockResolvedValueOnce({ claimed: false });
  await expect(saveD4PlotReview(await reply(), binding)).rejects.toThrow(
    "NEX_D4_REVIEW_INCOMPLETE",
  );
  expect(invoke.mock.calls.map(([name]) => name)).toEqual([
    "narrative_extraction_create_run",
    "narrative_extraction_claim_task",
    "narrative_extraction_cancel_run",
  ]);
});

it("保存できないときは完了せず、失敗の記録にも設定を残さない", async () => {
  invoke
    .mockRejectedValueOnce(new Error(secret[0]))
    .mockResolvedValueOnce({ status: "failed" });
  await expect(saveD4PlotReview(await reply(), binding)).rejects.toThrow(
    secret[0],
  );
  expect(invoke.mock.calls.at(-1)?.[0]).toBe("narrative_extraction_fail_task");
  expect(JSON.stringify(invoke.mock.calls)).not.toContain(secret[0]);
  expect(invoke.mock.calls.map(([name]) => name)).not.toContain(
    "narrative_extraction_finish_task",
  );
});

it("完了の記録がなければ保存も開き直しも失敗し、空の一覧を返さない", async () => {
  saved();
  invoke.mockResolvedValueOnce({ ...task, ...completed }).mockResolvedValue({
    run: { ...run, completedAt: null, status: "running" },
  });
  await expect(saveD4PlotReview(await reply(), binding)).rejects.toThrow(
    "NEX_D4_REVIEW_INCOMPLETE",
  );
  await expect(reopenD4PlotReview(ref)).rejects.toThrow(
    "NEX_D4_REVIEW_INCOMPLETE",
  );
});
