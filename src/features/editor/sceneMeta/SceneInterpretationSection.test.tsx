// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanup,
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import i18next from "i18next";
import type {
  SceneProposalItem,
  SceneProposalPage,
} from "@/application/narrative-extraction/nativeApi";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { tryAcquireChronicleAction } from "@/features/chronicle/chronicleActionLock";
import { useChronicleExtractionStore } from "@/features/chronicle/chronicleExtractionStore";
import { getChronicleSceneWriteEpoch } from "@/features/chronicle/chronicleSceneWriteEpoch";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import type { ChronicleProposalActionResult } from "@/features/chronicle/extraction/chronicleProposalActions";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useProjectStore } from "@/features/project/projectStore";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { SceneInterpretationMount } from "./SceneInterpretationMount";
import { SceneInterpretationSection } from "./SceneInterpretationSection";
import {
  runSceneBatch,
  sceneBatchKey,
  useSceneBatchStore,
} from "./sceneBatchStore";
import { currentSceneCardResult } from "./sceneProposalPresentation";
import { useSceneEventTitles } from "./useSceneEventTitles";

const list = vi.fn();
const reapprove = vi.fn();
const approve = vi.fn();
const decide = vi.fn();
const apply = vi.fn();
const readApplyOrder = vi.fn();
const readTarget = vi.fn();
const resolveDuplicate = vi.fn();
const resolveCandidates = vi.fn();
const refreshReview = vi.fn();
const listEvents = vi.fn();
// The scene's "same as before" count. Its own tests use the real reader; the batch tests
// below hold it unavailable, so their scripted list reads keep their order.
const sameCount = vi.fn();

vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/nativeApi")
    >()),
    narrativeExtractionListSceneProposals: (...args: unknown[]) =>
      list(...args),
  }),
);
vi.mock("@/features/chronicle/chronicleReapproveAll", () => ({
  reapproveInChunks: (...args: unknown[]) => reapprove(...args),
}));
vi.mock("@/features/chronicle/chronicleExtractionApi", () => ({
  refreshChronicleReview: (...args: unknown[]) => refreshReview(...args),
}));
vi.mock(
  "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi",
  () => ({
    getNarrativeRuntimePolicy: async () => ({
      effectiveMode: "manual-apply",
      version: 1,
    }),
  }),
);
vi.mock("@/features/chronicle/extraction/chronicleProposalActions", () => ({
  getChronicleProposalActionTarget: (...args: unknown[]) => readTarget(...args),
  approveAndApplyChronicleProposal: (...args: unknown[]) => approve(...args),
  recordChronicleProposalRejectionOrHold: (...args: unknown[]) =>
    decide(...args),
  retryChronicleProposalApply: (...args: unknown[]) => apply(...args),
  getChronicleProposalApplyOrder: (...args: unknown[]) =>
    readApplyOrder(...args),
  resolveChronicleProposalDuplicate: (...args: unknown[]) =>
    resolveDuplicate(...args),
  resolveChronicleProposalCandidates: (...args: unknown[]) =>
    resolveCandidates(...args),
}));
vi.mock("./sceneSameBatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sceneSameBatch")>()),
  readSceneSameTargets: (...args: unknown[]) => sameCount(...args),
}));
// Only what the panel calls: the real module would pull the db client into the
// first load of the lazy panel.
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEvents(...args),
}));

// パネルは遅延読込み。混んだ機械では最初の読込みが試験の中の待ちに収まらないので、
// 先に読み込んでおく。待ちは 10 秒にし、試験の上限も合わせて延ばす。
vi.setConfig({ testTimeout: 60_000 });
const slow = { timeout: 10_000 };
beforeAll(async () => {
  await import("./SceneInterpretationPanel");
}, 120_000);

const SCENES: Readonly<Record<string, string>> = {
  s1: "朝の教室",
  s2: "放課後の屋上",
};
const sceneTitleOf = (id: string) => SCENES[id] ?? null;

// Built with a cast so the fixture does not depend on which fields of the
// page item a neighbouring change adds (the reader's identifiers).
const BASE = {
  proposalId: "p1",
  runId: "run1",
  revisionId: "r1",
  title: "転校生が来る",
  evidence: [{ sceneId: "s1", quote: "新しい生徒が教室に入ってきた" }],
  evidenceTruncated: false,
  otherSceneIds: [],
  reviewState: "unreviewed",
  sourceState: "fresh",
  chronicleState: "not-applied",
  existingEvents: [],
  probableDuplicate: "none",
  relatedUse: { likely: true, reasons: [] },
  rejectedBy: null,
  removedVia: null,
  rejectedAt: null,
  reapproval: { available: false, reason: null },
};

function item(over: Record<string, unknown> = {}): SceneProposalItem {
  return { ...BASE, ...over } as unknown as SceneProposalItem;
}

function page(
  items: readonly SceneProposalItem[],
  nextCursor: string | null = null,
): SceneProposalPage {
  return { items, nextCursor, limit: 20 };
}

function renderSection(
  over: { sceneId?: string | null; refreshKey?: unknown } = {},
) {
  const props = {
    projectId: "proj",
    sceneId: "s1" as string | null,
    sceneTitleOf,
    ...over,
  };
  return render(<SceneInterpretationSection {...props} />);
}

async function openSection() {
  fireEvent.click(screen.getByRole("button", { name: /この場面の解釈/ }));
  await waitFor(() => expect(list).toHaveBeenCalled(), slow);
}

beforeEach(async () => {
  vi.resetAllMocks();
  const actual =
    await vi.importActual<typeof import("./sceneSameBatch")>(
      "./sceneSameBatch",
    );
  sameCount.mockImplementation(actual.readSceneSameTargets);
  publishCurrentProjectId("proj");
});

afterEach(async () => {
  cleanup();
  setCurrentWorkspaceIdentity(null);
  useChronicleExtractionStore.getState().clearProjection();
  publishCurrentProjectId(null);
  await i18next.changeLanguage("ja");
});

const ref = {
  projectId: "proj",
  runId: "run1",
  proposalId: "p1",
  revisionId: "r1",
};
const bound = { ...ref, proposalSetId: "set1" };
const imported = {
  kind: "applied",
  ref: bound,
  commitId: "commit1",
  applied: true,
} as const;
const duplicate = {
  kind: "duplicate-review-required",
  ref: bound,
  origin: "review",
  approvalRecorded: false,
  applied: false,
} as const;
const failed = {
  kind: "failed",
  ref: bound,
  stage: "decision",
  code: "NIR IR Revision RAW_ERROR",
  applied: false,
  approvalRecorded: false,
  retry: "record-decision",
  evidenceChanged: false,
  changedSceneIds: [],
} as const;

async function card() {
  return screen.findByTestId("scene-interpretation-card", {}, slow);
}

function deferred<T>() {
  let finish!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

describe("Scene interpretation batch import", () => {
  const button = () =>
    screen.getByRole("button", {
      name: "承認済みをまとめて年表に入れる",
    });
  const p1 = item({ reviewState: "approved" });
  const p2 = item({
    reviewState: "approved",
    proposalId: "p2",
    revisionId: "r2",
  });
  const p1Applied = { ...p1, chronicleState: "applied" } as const;
  const p2Ref = { ...ref, proposalId: "p2", revisionId: "r2" };
  const props = { projectId: "proj", sceneId: "s1", sceneTitleOf };
  const workspacePath = "/workspace-a";
  const toggle = () => screen.getByRole("button", { name: /この場面の解釈/ });
  const stop = () => screen.getByRole("button", { name: "次の件から止める" });
  const progress = () => screen.getByTestId("chronicle-batch-status");
  const key = (sceneId: string) =>
    sceneBatchKey(workspacePath, props.projectId, sceneId);
  const start = (sceneId: string) =>
    runSceneBatch({
      projectId: props.projectId,
      sceneId,
      sceneIdsInReadingOrder: [],
      canApplyItem: () => true,
      isProjectCurrent: () => true,
      release: () => {},
    });
  const applyFailure = {
    ...failed,
    stage: "apply",
    approvalRecorded: true,
    retry: "apply-only",
  } as const;

  beforeEach(() => {
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
    // The "same as before" count has its own tests below; here it stays unavailable so
    // that the batch's scripted list reads keep their order.
    sameCount.mockResolvedValue({ kind: "unavailable" });
    useSceneBatchStore.setState({ batches: new Map() });
    readTarget.mockResolvedValue({
      kind: "target",
      target: { proposal: { existingEvents: [] } },
    });
    readApplyOrder.mockResolvedValue({
      createdAt: "2026-08-26",
      proposalSetId: "set1",
      indexByProposalId: new Map([
        ["p1", 0],
        ["p2", 1],
      ]),
    });
  });

  it.each(["card", "reapprove", "batch"] as const)(
    "refreshes only the affected dialog Run after a scene %s write",
    async (operation) => {
      const label =
        operation === "card"
          ? "承認して年表に入れる"
          : "承認済みをまとめて年表に入れる";
      const row =
        operation === "card"
          ? item()
          : operation === "batch"
            ? p1
            : item({
                rejectedBy: "event-removed",
                reapproval: { available: true, reason: null },
              });
      list.mockResolvedValue(page([row]));
      approve.mockResolvedValue(imported);
      reapprove.mockRejectedValue(new Error("write rejected"));
      apply.mockResolvedValue({
        ...applyFailure,
        applied: "unknown",
        retry: "reload",
      });
      refreshReview.mockResolvedValue("superseded");
      for (const scope of [
        null,
        { projectId: "other", runId: "run1" },
        { projectId: "proj", runId: "other" },
        { projectId: "proj", runId: "run1" },
      ]) {
        if (scope)
          useChronicleExtractionStore.getState().setProjection({
            ...scope,
            workspacePath: null,
            openRevision: null,
            proposalSetId: "set1",
            status: "completed",
            coverage: {},
            taskCounts: {
              queued: 0,
              running: 0,
              completed: 1,
              failed: 0,
              cancelled: 0,
            },
            proposals: [],
          });
        list.mockClear();
        refreshReview.mockClear();
        useSceneBatchStore.setState({ batches: new Map() });
        const view = renderSection();
        await openSection();
        await card();
        fireEvent.click(
          operation === "reapprove"
            ? screen.getByTestId("scene-interpretation-reapprove")
            : screen.getByRole("button", { name: label }),
        );
        await waitFor(
          () =>
            expect(list).toHaveBeenCalledTimes(operation === "batch" ? 3 : 2),
          slow,
        );
        expect(refreshReview).toHaveBeenCalledTimes(
          scope?.projectId === "proj" && scope.runId === "run1" ? 1 : 0,
        );
        view.unmount();
      }
    },
  );

  it("shows each batch outcome on the corresponding scene card and does not resend an unconfirmed import", async () => {
    const outcomes = [
      {
        result: { ...duplicate, origin: "apply", approvalRecorded: true },
        message: "承認済み・取り込み待ちです",
        buttons: ["別の出来事として入れる", "同じものとして入れない", "保留"],
      },
      {
        result: applyFailure,
        message: "年表に入れられませんでした",
        buttons: ["取り込みだけやり直す"],
      },
      {
        result: {
          kind: "approved-not-applied",
          ref: bound,
          reason: "review-only",
          approvalRecorded: true,
          applied: false,
        },
        message: "承認済み・年表への取り込みは設定で止まっています",
        buttons: ["年表に入れる"],
      },
      {
        result: { ...applyFailure, applied: "unknown", retry: "reload" },
        message: "取り込みを確認できません",
        buttons: ["再読み込み"],
      },
      {
        result: { kind: "stale", ref: bound },
        message: "この提案の状態が変わりました",
        buttons: ["再読み込み"],
      },
    ] satisfies {
      result: ChronicleProposalActionResult;
      message: string;
      buttons: string[];
    }[];
    const rows = outcomes.map((_, index) =>
      item({
        reviewState: "approved",
        proposalId: `p${index}`,
        title: `提案 ${index}`,
      }),
    );
    const indices = new Map(
      rows.map(({ proposalId }, index) => [proposalId, index]),
    );
    readApplyOrder.mockResolvedValue({
      createdAt: "2026-12-06",
      proposalSetId: "set1",
      indexByProposalId: indices,
    });
    list.mockResolvedValue(page(rows));
    apply.mockImplementation(async (actionRef: typeof ref) => ({
      ...outcomes[indices.get(actionRef.proposalId) ?? -1]?.result,
      ref: { ...actionRef, proposalSetId: bound.proposalSetId },
    }));
    renderSection();
    await openSection();
    await screen.findAllByTestId("scene-interpretation-card");
    fireEvent.click(button());
    await waitFor(() =>
      expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
        "1 件は確認待ち",
      ),
    );
    const cards = screen.getAllByTestId("scene-interpretation-card");
    outcomes.forEach(({ message, buttons }, index) => {
      expect(cards[index]).toHaveTextContent(message);
      for (const name of buttons)
        expect(
          within(cards[index]!).getByRole("button", { name }),
        ).toBeEnabled();
    });
    fireEvent.click(button());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(9));
    expect(
      apply.mock.calls.filter(([target]) => target.proposalId === "p3"),
    ).toHaveLength(1);
  });

  it.each(["collapsed", "another scene"] as const)(
    "does not resend an unconfirmed import that completes while showing %s",
    async (away) => {
      list.mockImplementation(async ({ sceneId }) =>
        page(sceneId === "s1" ? [p1, p2] : []),
      );
      const unconfirmed = {
        ...applyFailure,
        applied: "unknown",
        retry: "reload",
      } as const;
      const pending = deferred<typeof unconfirmed>();
      apply.mockReturnValueOnce(pending.promise).mockResolvedValue({
        ...applyFailure,
        ref: { ...p2Ref, proposalSetId: bound.proposalSetId },
      });
      const view = render(<SceneInterpretationSection {...props} />);
      await openSection();
      await screen.findAllByTestId("scene-interpretation-card", {}, slow);
      fireEvent.click(button());
      await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(ref));
      if (away === "collapsed") fireEvent.click(toggle());
      else
        view.rerender(<SceneInterpretationSection {...props} sceneId="s2" />);
      await act(async () => pending.finish(unconfirmed));
      expect(screen.queryByText(/1 件は確認待ち/)).toBeNull();
      if (away === "collapsed") fireEvent.click(toggle());
      else view.rerender(<SceneInterpretationSection {...props} />);

      expect(progress()).toHaveTextContent("1 件は確認待ち");
      await waitFor(() =>
        expect(
          screen.getAllByTestId("scene-interpretation-card")[0],
        ).toHaveTextContent("取り込みを確認できません"),
      );
      fireEvent.click(button());
      await waitFor(() =>
        expect(apply.mock.calls).toEqual([[ref], [p2Ref], [p2Ref]]),
      );
    },
  );

  it("shows batch failure details only until the corresponding cards are loaded", async () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      item({
        proposalId: `p${i + 1}`,
        title: `提案 ${i + 1}`,
        reviewState: "approved",
        otherSceneIds: ["s2"],
      }),
    );
    const appliedIds = new Set<string>();
    list.mockImplementation(async ({ cursor }) => {
      const visiblePage =
        cursor === "next" ? rows.slice(20) : rows.slice(0, 20);
      return page(
        visiblePage.map((row) =>
          appliedIds.has(row.proposalId)
            ? { ...row, chronicleState: "applied" }
            : row,
        ),
        cursor === "next" ? null : "next",
      );
    });
    readApplyOrder.mockResolvedValue({
      createdAt: "2026-12-07",
      proposalSetId: "set1",
      indexByProposalId: new Map(
        rows.map(({ proposalId }, i) => [proposalId, i]),
      ),
    });
    const firstApply = deferred<void>();
    apply.mockImplementation(async (target: typeof ref) => {
      const resultRef = { ...target, proposalSetId: bound.proposalSetId };
      if (target.proposalId === "p1") await firstApply.promise;
      if (target.proposalId === "p1" || target.proposalId === "p21") {
        return {
          ...applyFailure,
          ref: resultRef,
          retry: target.proposalId === "p1" ? "reload" : "apply-only",
          evidenceChanged: true,
          changedSceneIds: [target.proposalId === "p1" ? "s1" : "s2"],
        };
      }
      appliedIds.add(target.proposalId);
      return { ...imported, ref: resultRef };
    });
    renderSection();
    await openSection();
    expect(
      await screen.findAllByTestId("scene-interpretation-card"),
    ).toHaveLength(20);
    fireEvent.click(button());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    fireEvent.click(toggle());
    await act(async () => firstApply.finish());
    expect(apply).toHaveBeenCalledTimes(25);
    fireEvent.click(toggle());
    await waitFor(() =>
      expect(progress()).toHaveTextContent(
        "23 件を年表に追加、2 件は取り込みに失敗",
      ),
    );
    expect(apply).toHaveBeenCalledTimes(25);

    const firstReason = "根拠の場面が変わりました（朝の教室）";
    const laterReason = "根拠の場面が変わりました（放課後の屋上）";
    const batchStatus = within(progress().parentElement!.parentElement!);
    const detail = batchStatus.getByRole("listitem");
    expect(detail).toHaveTextContent(laterReason);
    expect(batchStatus.queryByText(new RegExp(firstReason))).toBeNull();
    expect(screen.queryByText("提案 21")).toBeNull();
    expect(
      screen.getAllByTestId("scene-interpretation-card")[0],
    ).toHaveTextContent(firstReason);

    fireEvent.click(screen.getByRole("button", { name: "続きを読み込む" }));
    await screen.findByText("提案 21");
    const cards = screen.getAllByTestId("scene-interpretation-card");
    expect(cards).toHaveLength(25);
    expect(cards[20]).toHaveTextContent(laterReason);
    expect(batchStatus.queryByRole("listitem")).toBeNull();

    fireEvent.click(
      within(cards[0]!).getByRole("button", { name: "再読み込み" }),
    );
    await waitFor(() => expect(cards[0]).not.toHaveTextContent(firstReason));
    expect(batchStatus.queryByRole("listitem")).toBeNull();
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect(
      within(progress().parentElement!.parentElement!).queryByRole("listitem"),
    ).toBeNull();
    const reopenedCards = screen.getAllByTestId("scene-interpretation-card");
    expect(reopenedCards[0]).not.toHaveTextContent(firstReason);

    const laterRef = { ...ref, proposalId: "p21" };
    const retry = () =>
      fireEvent.click(
        within(reopenedCards[20]!).getByRole("button", {
          name: "取り込みだけやり直す",
        }),
      );
    await act(async () => retry());
    expect(apply).toHaveBeenCalledTimes(26);
    expect(apply).toHaveBeenLastCalledWith(laterRef);
    expect(reopenedCards[20]).toHaveTextContent(laterReason);
    expect(screen.getAllByText(laterReason, { exact: false })).toHaveLength(1);

    apply.mockImplementationOnce(async () => {
      appliedIds.add(laterRef.proposalId);
      return { ...imported, ref: { ...bound, ...laterRef } };
    });
    await act(async () => retry());
    expect(apply).toHaveBeenCalledTimes(27);
    expect(reopenedCards[20]).toHaveTextContent("取り込み済み");
    expect(screen.queryByText(laterReason, { exact: false })).toBeNull();
    expect(progress()).toHaveTextContent(
      "23 件を年表に追加、2 件は取り込みに失敗",
    );
  });

  it("scopes completed results to the workspace path even when project and scene IDs match", async () => {
    const fallbackProps = { ...props, projectId: "default-project" };
    publishCurrentProjectId(fallbackProps.projectId);
    list.mockImplementation(async () =>
      page(
        getCurrentWorkspaceIdentity()?.path === workspacePath
          ? [p1]
          : [p1Applied],
      ),
    );
    apply.mockImplementation(async (target: typeof ref) => ({
      ...applyFailure,
      ref: { ...target, proposalSetId: bound.proposalSetId },
      applied: "unknown",
      retry: "reload",
    }));
    render(<SceneInterpretationSection {...fallbackProps} />, {
      reactStrictMode: true,
    });
    await openSection();
    await card();
    fireEvent.click(button());
    await waitFor(() => expect(progress()).toHaveTextContent("1 件は確認待ち"));

    act(() =>
      setCurrentWorkspaceIdentity({ path: "/workspace-b", openRevision: 2 }),
    );
    expect(screen.queryByTestId("chronicle-batch-status")).toBeNull();
    expect(await card()).toHaveTextContent("取り込み済み");
    expect(await card()).not.toHaveTextContent("取り込みを確認できません");

    act(() =>
      setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 3 }),
    );
    expect(progress()).toHaveTextContent("1 件は確認待ち");
    expect(await card()).toHaveTextContent("取り込みを確認できません");
    expect(
      screen.queryByRole("button", { name: "承認済みをまとめて年表に入れる" }),
    ).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("does not start a batch without a workspace path", async () => {
    setCurrentWorkspaceIdentity(null);
    list.mockResolvedValue(page([p1]));
    renderSection();
    await openSection();
    await card();
    expect(button()).toBeDisabled();
    fireEvent.click(button());
    await runSceneBatch({
      projectId: props.projectId,
      sceneId: props.sceneId,
      sceneIdsInReadingOrder: [],
      canApplyItem: () => true,
      isProjectCurrent: () => true,
      release: () => {},
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(useSceneBatchStore.getState().batches.size).toBe(0);
  });

  it("evicts the oldest terminal batch on the 33rd completion and keeps checking batches", async () => {
    const pending = deferred<SceneProposalPage>();
    list.mockReturnValueOnce(pending.promise).mockResolvedValue(page([]));
    const active = start("active");
    for (let index = 1; index <= 32; index++) await start(`s${index}`);
    expect(useSceneBatchStore.getState().batches.size).toBe(33);
    expect(
      useSceneBatchStore.getState().batches.get(key("s1"))?.status.kind,
    ).toBe("done");
    await start("s33");
    const { batches } = useSceneBatchStore.getState();
    expect(batches.size).toBe(33);
    expect(batches.get(key("active"))?.status.kind).toBe("checking");
    expect(batches.has(key("s1"))).toBe(false);
    expect(batches.get(key("s2"))?.status.kind).toBe("done");
    expect(batches.get(key("s33"))?.status.kind).toBe("done");

    pending.finish(page([]));
    await active;
    // The record that just finished is kept (it began first, but it is the
    // newest to be published); the oldest of the others goes instead.
    const finishedBatches = useSceneBatchStore.getState().batches;
    expect(finishedBatches.get(key("active"))?.status.kind).toBe("done");
    expect(finishedBatches.has(key("s2"))).toBe(false);
    expect(finishedBatches.size).toBe(32);
  });

  it.each([1, 33])(
    "keeps all %i confirmation-pending batches across the completion limit",
    async (pendingCount) => {
      list.mockResolvedValue(page([p1]));
      apply.mockResolvedValue({ ...applyFailure, applied: "unknown" });
      for (let index = 1; index <= pendingCount; index++)
        await start(`s${index}`);
      list.mockResolvedValue(page([]));
      for (let index = pendingCount + 1; index <= 33; index++)
        await start(`s${index}`);

      const { batches } = useSceneBatchStore.getState();
      for (let index = 1; index <= pendingCount; index++)
        expect(batches.get(key(`s${index}`))?.status).toMatchObject({
          kind: "done",
          result: { counts: { "confirmation-pending": 1 } },
        });
      expect(batches.size).toBe(Math.max(32, pendingCount));
      if (pendingCount === 1) {
        expect(batches.has(key("s2"))).toBe(false);
        expect(batches.get(key("s3"))?.status.kind).toBe("done");
        expect(batches.get(key("s33"))?.status.kind).toBe("done");
      }
    },
  );

  it("does not mark a run affected when a candidate prevents the write", async () => {
    list.mockResolvedValue(page([p1]));
    readTarget.mockResolvedValue({
      kind: "target",
      target: {
        proposal: {
          status: "approved",
          latestDecision: {
            ...ref,
            decision: "approved",
            actorKind: "human",
            decisionJson: {},
          },
          existingEvents: [{ eventId: "e", reasons: ["same-quote"] }],
        },
      },
    });
    const epoch = getChronicleSceneWriteEpoch();
    await start(props.sceneId);
    expect(
      useSceneBatchStore.getState().batches.get(key(props.sceneId))?.status,
    ).toMatchObject({
      kind: "done",
      result: { counts: { "candidate-events": 1 } },
    });
    expect(apply).not.toHaveBeenCalled();
    expect(getChronicleSceneWriteEpoch()).toBe(epoch);
  });

  it.each([
    // A `stale` result may follow a write that was called (an already-applied
    // answer whose confirming read failed), so it advances the epoch too.
    { outcome: "stale", writes: 0, advance: 1 },
    { outcome: "order-failed", writes: 0, advance: 0 },
    { outcome: "write-failed", writes: 1, advance: 1 },
  ])(
    "advances the scene write epoch for $outcome only if a write may have been called",
    async ({ outcome, writes, advance }) => {
      list.mockResolvedValue(
        page([outcome === "stale" ? { ...p1, proposalId: "unplanned" } : p1]),
      );
      if (outcome === "order-failed")
        readApplyOrder.mockRejectedValue(new Error("order unavailable"));
      apply.mockResolvedValue(applyFailure);
      const epoch = getChronicleSceneWriteEpoch();

      await start(props.sceneId);

      expect(
        useSceneBatchStore.getState().batches.get(key(props.sceneId))?.status,
      ).toMatchObject({
        kind: "done",
        result: { counts: { [outcome === "stale" ? "stale" : "failed"]: 1 } },
      });
      expect(apply).toHaveBeenCalledTimes(writes);
      expect(getChronicleSceneWriteEpoch()).toBe(epoch + advance);
    },
  );

  it("keeps the newest finished record when 32 confirmation-pending records fill the limit", async () => {
    list.mockResolvedValue(page([p1]));
    apply.mockResolvedValue({ ...applyFailure, applied: "unknown" });
    for (let index = 1; index <= 32; index++) await start(`s${index}`);
    list.mockResolvedValue(page([]));
    await start("s33");

    const { batches } = useSceneBatchStore.getState();
    expect(batches.get(key("s33"))?.status.kind).toBe("done");
    expect(batches.size).toBe(33);
  });

  it.each(["applied", "already-applied", "observed"] as const)(
    "drops a previous card failure after %s",
    async (kind) => {
      list.mockResolvedValue(page([p1]));
      apply.mockResolvedValueOnce(applyFailure);
      const view = renderSection();
      await openSection();
      fireEvent.click(
        within(await card()).getByRole("button", { name: "年表に入れる" }),
      );
      expect(
        await within(await card()).findByText(/年表に入れられませんでした/),
      ).toBeVisible();
      if (kind === "observed") {
        list.mockResolvedValue(page([p1Applied]));
        view.rerender(<SceneInterpretationSection {...props} refreshKey={1} />);
        await within(await card()).findByText("取り込み済み");
      } else {
        apply.mockResolvedValueOnce({ ...imported, kind });
        fireEvent.click(button());
      }
      await waitFor(async () =>
        expect(await card()).not.toHaveTextContent(
          "年表に入れられませんでした",
        ),
      );
    },
  );

  it("shows no batch button once the loaded list has no eligible or unread proposals", async () => {
    list.mockResolvedValue(page([p1Applied, item({ proposalId: "waiting" })]));
    renderSection();
    await openSection();
    await screen.findAllByTestId("scene-interpretation-card");
    expect(
      screen.queryByRole("button", {
        name: "承認済みをまとめて年表に入れる",
      }),
    ).toBeNull();
  });

  it("offers the button with only unread candidates and scans all pages once before applying unique targets", async () => {
    const first = page([item({ proposalId: "waiting" })], "next");
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page([p2], "last"))
      .mockResolvedValueOnce(
        page([
          p2,
          p1,
          item({
            ...p1Applied,
            proposalId: "already",
          }),
        ]),
      )
      .mockResolvedValueOnce(first);
    apply.mockResolvedValue(imported);
    renderSection();
    await openSection();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "承認済みをまとめて年表に入れる",
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
        "2 件を年表に追加",
      ),
    );
    expect(apply.mock.calls).toEqual([
      [ref],
      [{ ...ref, proposalId: "p2", revisionId: "r2" }],
    ]);
    expect(list.mock.calls).toEqual([
      [{ projectId: "proj", sceneId: "s1" }],
      [{ projectId: "proj", sceneId: "s1" }],
      [{ projectId: "proj", sceneId: "s1", cursor: "next" }],
      [{ projectId: "proj", sceneId: "s1", cursor: "last" }],
      [{ projectId: "proj", sceneId: "s1" }],
    ]);
  });

  it("keeps shown pages and guides a refresh when a later batch page fails", async () => {
    const first = page([p1], "next");
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("PRIVATE_ERROR"))
      .mockResolvedValueOnce(page([p1]));
    renderSection();
    await openSection();
    await card();
    fireEvent.click(button());
    const notice = await screen.findByText(/対象を確認できませんでした/);
    expect(notice).not.toHaveTextContent("PRIVATE_ERROR");
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    await waitFor(() => expect(notice).not.toBeInTheDocument());
    expect(list).toHaveBeenCalledTimes(4);
  });

  it("lets the author stop during the scan without sending any writes", async () => {
    const checking = deferred<SceneProposalPage>();
    list
      .mockResolvedValueOnce(page([p1]))
      .mockReturnValueOnce(checking.promise);
    renderSection();
    await openSection();
    await card();
    fireEvent.click(button());
    const stopButton = await screen.findByRole("button", {
      name: "次の件から止める",
    });
    expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
      "対象を確認しています",
    );
    fireEvent.click(stopButton);
    await act(async () => checking.finish(page([p1], "next")));
    expect(screen.getByTestId("chronicle-batch-status")).toHaveTextContent(
      "対象の確認を停止しました",
    );
    expect(list).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
  });

  it("continues while collapsed, shows progress on reopening and refreshes displayed pages after a hidden completion", async () => {
    const first = page([p1], "next");
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page([p2]))
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page([p2]))
      .mockResolvedValueOnce(page([p1Applied], "next"))
      .mockResolvedValueOnce(page([{ ...p2, chronicleState: "applied" }]));
    const firstApply = deferred<typeof imported>();
    const secondApply = deferred<typeof imported>();
    apply
      .mockReturnValueOnce(firstApply.promise)
      .mockReturnValueOnce(secondApply.promise);
    renderSection();
    await openSection();
    await card();
    fireEvent.click(screen.getByRole("button", { name: "続きを読み込む" }));
    await waitFor(() =>
      expect(screen.getAllByTestId("scene-interpretation-card")).toHaveLength(
        2,
      ),
    );
    fireEvent.click(button());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    fireEvent.click(toggle());
    expect(tryAcquireChronicleAction("proj")).toBeNull();
    await act(async () => firstApply.finish(imported));
    expect(apply.mock.calls).toEqual([[ref], [p2Ref]]);
    fireEvent.click(toggle());
    expect(progress()).toHaveTextContent("2/2 件目");
    expect(stop()).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(toggle());
    await act(async () => secondApply.finish(imported));
    expect(list).toHaveBeenCalledTimes(4);
    fireEvent.click(toggle());
    expect(progress()).toHaveTextContent("2 件を年表に追加");
    expect(await screen.findAllByText("取り込み済み")).toHaveLength(2);
    expect(screen.getAllByTestId("scene-interpretation-card")).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(6);
  });

  it("continues for the original scene and keeps a different scene's cards and reads separate", async () => {
    const other = {
      ...p1,
      title: "別の場面の提案",
    } as const;
    const removed = item({
      proposalId: "removed",
      rejectedBy: "event-removed",
      reapproval: { available: true, reason: null },
    });
    list.mockImplementation(async ({ sceneId }) =>
      page(sceneId === "s1" ? [p1, p2] : [other, removed]),
    );
    const pending = deferred<typeof applyFailure>();
    apply.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(imported);
    const view = render(<SceneInterpretationSection {...props} />);
    await openSection();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "承認済みをまとめて年表に入れる",
      }),
    );
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(ref));

    const otherScene = <SceneInterpretationSection {...props} sceneId="s2" />;
    view.rerender(otherScene);
    await screen.findByText(other.title);
    expect(screen.queryByText(/件目を取り込んでいます/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "次の件から止める" }),
    ).toBeNull();
    expect(
      screen.getByText("別の場面のまとめて取り込みが進行中です"),
    ).toBeVisible();
    const otherCardButton = screen.getByRole("button", {
      name: "年表に入れる",
    });
    const otherReapprove = screen.getByTestId("scene-interpretation-reapprove");
    for (const action of [otherCardButton, button(), otherReapprove]) {
      expect(action).toBeDisabled();
      fireEvent.click(action);
    }
    expect(apply).toHaveBeenCalledTimes(1);
    expect(reapprove).not.toHaveBeenCalled();

    await act(async () => pending.finish(applyFailure));
    expect(apply.mock.calls).toEqual([[ref], [p2Ref]]);
    expect(list).toHaveBeenCalledTimes(3);
    const [otherCard] = screen.getAllByTestId("scene-interpretation-card");
    expect(otherCard).toHaveTextContent(other.title);
    expect(within(otherCard!).queryByRole("status")).toBeNull();
    for (const action of [otherCardButton, button(), otherReapprove])
      expect(action).toBeEnabled();
    expect(
      screen.queryByText("別の場面のまとめて取り込みが進行中です"),
    ).toBeNull();
    expect(screen.queryByText(/件は取り込みに失敗/)).toBeNull();

    view.rerender(<SceneInterpretationSection {...props} />);
    expect(progress()).toHaveTextContent(
      "1 件を年表に追加、1 件は取り込みに失敗",
    );
    await screen.findAllByText(p1.title!);
    expect(
      await within(
        screen.getAllByTestId("scene-interpretation-card")[0]!,
      ).findByText(/年表に入れられませんでした/),
    ).toBeVisible();
    expect(list).toHaveBeenCalledTimes(4);
    view.rerender(otherScene);
    view.rerender(<SceneInterpretationSection {...props} />);
    expect(screen.queryByTestId("chronicle-batch-status")).toBeNull();
  });

  it("stops after a project switch and imports only the remainder on returning", async () => {
    const remaining = { ...p2, title: "まだ取り込んでいない提案" };
    let currentRows: readonly SceneProposalItem[] = [p1, remaining];
    list.mockImplementation(async ({ projectId }) =>
      page(projectId === props.projectId ? currentRows : []),
    );
    const pending = deferred<typeof imported>();
    apply.mockReturnValueOnce(pending.promise);
    const view = render(<SceneInterpretationSection {...props} />);
    await openSection();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "承認済みをまとめて年表に入れる",
      }),
    );
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(ref));

    publishCurrentProjectId("other");
    view.rerender(
      <SceneInterpretationSection key="other" {...props} projectId="other" />,
    );
    currentRows = [p1Applied, remaining];
    await act(async () => pending.finish(imported));
    expect(apply).toHaveBeenCalledExactlyOnceWith(ref);
    expect(screen.queryByText(/停止で未処理/)).toBeNull();

    publishCurrentProjectId("proj");
    view.rerender(<SceneInterpretationSection {...props} />);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle());
    await screen.findByText(remaining.title);
    expect(progress()).toHaveTextContent(
      "1 件を年表に追加、1 件は停止で未処理",
    );
    const cards = screen.getAllByTestId("scene-interpretation-card");
    expect(cards[0]).toHaveTextContent("取り込み済み");
    expect(cards[1]).toHaveTextContent("承認済み");
    expect(
      within(cards[1]!).getByRole("button", { name: "年表に入れる" }),
    ).toBeEnabled();
    expect(button()).toBeEnabled();

    apply.mockImplementationOnce(async (target: typeof ref) => {
      currentRows = [p1Applied, { ...remaining, chronicleState: "applied" }];
      return {
        ...imported,
        ref: { ...target, proposalSetId: bound.proposalSetId },
      };
    });
    fireEvent.click(button());
    await waitFor(() =>
      expect(screen.getAllByText("取り込み済み")).toHaveLength(2),
    );
    expect(progress()).toHaveTextContent("1 件を年表に追加");
    expect(progress()).not.toHaveTextContent("停止で未処理");
    expect(apply.mock.calls).toEqual([[ref], [p2Ref]]);
    for (const write of [approve, decide, resolveDuplicate, reapprove])
      expect(write).not.toHaveBeenCalled();
  });

  it("stays stopped if project authority changes and returns before the in-flight result", async () => {
    const previousProject = useProjectStore.getState().currentProjectId;
    useProjectStore.setState({ currentProjectId: "proj" });
    const pending = deferred<typeof imported>();
    try {
      list.mockResolvedValue(page([p1, p2]));
      apply.mockReturnValueOnce(pending.promise);
      render(<SceneInterpretationSection {...props} />);
      await openSection();
      fireEvent.click(
        await screen.findByRole("button", {
          name: "承認済みをまとめて年表に入れる",
        }),
      );
      await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(ref));
      await act(async () => {
        useProjectStore.setState({ currentProjectId: "other" });
        useProjectStore.setState({ currentProjectId: "proj" });
        pending.finish(imported);
      });
      expect(apply).toHaveBeenCalledExactlyOnceWith(ref);
      expect(progress()).toHaveTextContent(
        "1 件を年表に追加、1 件は停止で未処理",
      );
    } finally {
      await act(async () => pending.finish(imported));
      useProjectStore.setState({ currentProjectId: previousProject });
    }
  });

  it("stops from the returned scene and keeps the stop request across another scene switch", async () => {
    list.mockResolvedValue(page([p1, p2]));
    const pending = deferred<typeof imported>();
    apply.mockReturnValueOnce(pending.promise);
    const view = render(<SceneInterpretationSection {...props} />);
    await openSection();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "承認済みをまとめて年表に入れる",
      }),
    );
    await waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(ref));

    const otherScene = <SceneInterpretationSection {...props} sceneId="s2" />;
    view.rerender(otherScene);
    view.rerender(<SceneInterpretationSection {...props} />);
    expect(progress()).toHaveTextContent("1/2 件目");
    fireEvent.click(stop());
    view.rerender(otherScene);
    view.rerender(<SceneInterpretationSection {...props} />);
    expect(stop()).toHaveAttribute("aria-disabled", "true");
    expect(progress()).toHaveTextContent("処理中の件が終わると停止します");
    await act(async () => pending.finish(imported));
    expect(apply).toHaveBeenCalledExactlyOnceWith(ref);
    expect(progress()).toHaveTextContent(
      "1 件を年表に追加、1 件は停止で未処理",
    );
  });

  it.each(["scene switch", "collapse", "unmount"] as const)(
    "keeps scanning the original scene through a %s",
    async (transition) => {
      const checking = deferred<SceneProposalPage>();
      const query = { projectId: "proj", sceneId: "s1" };
      list
        .mockResolvedValueOnce(page([p1], "next"))
        .mockReturnValueOnce(checking.promise);
      list.mockImplementation(async (args) =>
        page(args.cursor === "next" ? [p2] : [p1]),
      );
      apply.mockResolvedValue(imported);
      const view = render(<SceneInterpretationSection {...props} />);
      await openSection();
      await card();
      fireEvent.click(button());
      expect(progress()).toHaveTextContent("対象を確認しています");
      if (transition === "scene switch")
        view.rerender(<SceneInterpretationSection {...props} sceneId="s2" />);
      else if (transition === "collapse") fireEvent.click(toggle());
      else view.unmount();

      await act(async () => checking.finish(page([p1], "next")));
      expect(list).toHaveBeenCalledWith({ ...query, cursor: "next" });
      expect(apply.mock.calls).toEqual([[ref], [p2Ref]]);
      if (transition === "scene switch")
        view.rerender(<SceneInterpretationSection {...props} />);
      else {
        if (transition === "unmount")
          render(<SceneInterpretationSection {...props} />);
        fireEvent.click(toggle());
      }
      expect(await screen.findByText(/2 件を年表に追加/)).toBeVisible();
    },
  );
});

describe("Scene interpretation card operations", () => {
  it.each([
    {
      label: "承認して年表に入れる",
      operation: approve,
      args: [],
      result: imported,
    },
    {
      label: "却下",
      operation: decide,
      args: ["rejected"],
      result: {
        kind: "decision-recorded",
        ref: bound,
        decision: "rejected",
        applied: false,
      },
    },
    {
      label: "保留",
      operation: decide,
      args: ["held"],
      result: {
        kind: "decision-recorded",
        ref: bound,
        decision: "held",
        applied: false,
      },
    },
    { label: "年表に入れる", operation: apply, args: [], result: imported },
  ])(
    "routes $label to one operation with the exact clicked card reference",
    async ({ label, operation, args, result }) => {
      const pending = deferred<unknown>();
      list.mockResolvedValue(
        page([
          item({
            reviewState: operation === apply ? "approved" : "unreviewed",
          }),
        ]),
      );
      operation.mockReturnValue(pending.promise);
      renderSection();
      await openSection();
      const button = within(await card()).getByRole("button", { name: label });
      act(() => {
        fireEvent.click(button);
        fireEvent.click(button);
      });
      expect(operation).toHaveBeenCalledExactlyOnceWith(ref, ...args);
      await act(async () => pending.finish(result));
      expect(list).toHaveBeenCalledTimes(2);
      expect(within(await card()).getByRole("status")).toBeVisible();
    },
  );

  it.each([
    ["別の出来事として入れる", "create-as-new"],
    ["同じものとして入れない", "skip-as-same"],
    ["保留", "hold"],
  ])("passes the bound review when choosing %s", async (label, choice) => {
    list.mockResolvedValue(page([item({ probableDuplicate: "probable" })]));
    approve.mockResolvedValue(duplicate);
    resolveDuplicate.mockResolvedValueOnce({
      ...failed,
      retry: "duplicate-choice",
    });
    renderSection();
    await openSection();
    fireEvent.click(
      within(await card()).getByRole("button", {
        name: "承認して年表に入れる",
      }),
    );
    const button = await within(await card()).findByRole("button", {
      name: label,
    });
    fireEvent.click(button);
    expect(approve).toHaveBeenCalledExactlyOnceWith(ref);
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(duplicate, choice);
    expect(
      await within(await card()).findByText(/重複の判断を選び直す/),
    ).toBeVisible();
    expect(
      within(await card()).getByRole("button", { name: label }),
    ).toBeEnabled();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("keeps the card and focus after the action disappears and after a quiet refresh", async () => {
    list.mockResolvedValueOnce(page([item()]));
    list.mockResolvedValue(
      page([item({ reviewState: "approved", chronicleState: "applied" })]),
    );
    approve.mockResolvedValue(imported);
    const view = renderSection();
    await openSection();
    const original = await card();
    const button = within(original).getByRole("button", {
      name: "承認して年表に入れる",
    });
    button.focus();
    fireEvent.click(button);
    expect(
      await within(original).findByText("年表に取り込みました"),
    ).toBeVisible();
    expect(button).not.toBeInTheDocument();
    expect(original).toHaveAttribute("tabindex", "-1");
    expect(original).toHaveFocus();
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={1}
      />,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(await card()).toBe(original);
    expect(original).toHaveFocus();
  });

  it("takes the shared lock for RA7 and card actions before sending either write", async () => {
    list.mockResolvedValue(
      page([
        item(),
        item({
          proposalId: "removed",
          rejectedBy: "event-removed",
          reapproval: { available: true, reason: null },
        }),
      ]),
    );
    const pending = deferred<unknown>();
    reapprove.mockReturnValue(pending.promise);
    renderSection();
    await openSection();
    // 呼出しを待っただけでは描画が済んでいないことがあるので、出るまで待つ。
    const ra7 = await screen.findByTestId(
      "scene-interpretation-reapprove",
      {},
      slow,
    );
    const button = screen.getByRole("button", { name: "承認して年表に入れる" });
    const release = tryAcquireChronicleAction("proj");
    try {
      fireEvent.click(ra7);
      fireEvent.click(button);
      expect(reapprove).not.toHaveBeenCalled();
      expect(approve).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
    act(() => {
      fireEvent.click(ra7);
      fireEvent.click(ra7);
      fireEvent.click(button);
    });
    expect(reapprove).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
    await act(async () =>
      pending.finish({ approved: 1, skipped: [], failed: [], stopped: false }),
    );
  });

  it.each(["sceneId", "projectId"] as const)(
    "ignores writes that finish after %s changes and returns to A",
    async (key) => {
      const pending = deferred<ChronicleProposalActionResult>();
      approve.mockReturnValue(pending.promise);
      list.mockResolvedValue(page([item()]));
      const props = { projectId: "proj", sceneId: "s1", sceneTitleOf };
      const view = render(<SceneInterpretationSection {...props} />);
      await openSection();
      fireEvent.click(
        within(await card()).getByRole("button", {
          name: "承認して年表に入れる",
        }),
      );
      expect(approve).toHaveBeenCalledExactlyOnceWith(ref);
      if (key === "projectId") publishCurrentProjectId("other");
      view.rerender(
        <SceneInterpretationSection {...props} {...{ [key]: "other" }} />,
      );
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      publishCurrentProjectId("proj");
      view.rerender(<SceneInterpretationSection {...props} />);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      await act(async () => pending.finish(imported));
      expect(list).toHaveBeenCalledTimes(3);
      expect(within(await card()).queryByRole("status")).toBeNull();
    },
  );

  it("checks authority before writing and scope again after the post-write read", async () => {
    const pending = deferred<SceneProposalPage>();
    list
      .mockResolvedValueOnce(page([item()]))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(page([item()]));
    approve.mockResolvedValue(imported);
    const view = renderSection();
    await openSection();
    const button = within(await card()).getByRole("button", {
      name: "承認して年表に入れる",
    });
    publishCurrentProjectId("other");
    fireEvent.click(button);
    expect(approve).not.toHaveBeenCalled();
    publishCurrentProjectId("proj");
    fireEvent.click(button);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s2"
        sceneTitleOf={sceneTitleOf}
      />,
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    await act(async () => pending.finish(page([item()])));
    expect(within(await card()).queryByRole("status")).toBeNull();
  });

  it("prevents RA7 from sending the next chunk after unmount", async () => {
    const pending = deferred<unknown>();
    list.mockResolvedValue(
      page([item({ reapproval: { available: true, reason: null } })]),
    );
    reapprove.mockReturnValue(pending.promise);
    const view = renderSection();
    await openSection();
    fireEvent.click(
      await screen.findByTestId("scene-interpretation-reapprove", {}, slow),
    );
    const isCurrent = reapprove.mock.calls[0][2] as () => boolean;
    expect(isCurrent()).toBe(true);
    view.unmount();
    expect(isCurrent()).toBe(false);
    await act(async () =>
      pending.finish({ approved: 0, skipped: [], failed: [], stopped: true }),
    );
    expect(list).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "stale",
      { kind: "stale", ref },
      "この提案の状態が変わりました",
      "This proposal has changed.",
    ],
    ["applied", imported, "年表に取り込みました", "Added to the timeline."],
    [
      "already-applied",
      { ...imported, kind: "already-applied" },
      "すでに年表に入っています",
      "Already in the timeline.",
    ],
    [
      "review-only",
      {
        kind: "approved-not-applied",
        ref: bound,
        reason: "review-only",
        applied: false,
        approvalRecorded: true,
      },
      "承認済み・年表への取り込みは設定で止まっています",
      "Approved. Timeline import is turned off in settings.",
    ],
    [
      "engine-disabled",
      {
        kind: "approved-not-applied",
        ref: bound,
        reason: "engine-disabled",
        applied: false,
        approvalRecorded: true,
      },
      "承認済み・現在は年表への取り込みを利用できません",
      "Approved. Timeline import is currently unavailable.",
    ],
    [
      "rejected",
      {
        kind: "decision-recorded",
        ref: bound,
        decision: "rejected",
        applied: false,
      },
      "却下しました",
      "Rejected.",
    ],
    [
      "held",
      {
        kind: "decision-recorded",
        ref: bound,
        decision: "held",
        applied: false,
      },
      "保留しました",
      "Put on hold.",
    ],
    [
      "duplicate-review-required",
      duplicate,
      "承認する前に選んでください",
      "Choose how to proceed before approving.",
    ],
    [
      "duplicate at apply",
      { ...duplicate, origin: "apply", approvalRecorded: true },
      "承認済み・取り込み待ちです",
      "Approved and waiting to be added to the timeline.",
    ],
    [
      "failure",
      failed,
      "判断を記録できませんでした",
      "Could not record the decision.",
    ],
    [
      "unknown",
      {
        ...failed,
        stage: "apply",
        retry: "reload",
        applied: "unknown",
        approvalRecorded: "unknown",
      },
      "取り込みを確認できません",
      "Could not confirm the import.",
    ],
  ] satisfies [string, ChronicleProposalActionResult, string, string][])(
    "renders %s in ja and en and refreshes",
    async (_kind, result, ja, en) => {
      // Native lists the proposal as approved once the approval is recorded.
      const refreshed =
        result.kind === "approved-not-applied"
          ? item({ reviewState: "approved" })
          : item();
      list
        .mockResolvedValueOnce(page([item()]))
        .mockResolvedValue(page([refreshed]));
      approve.mockResolvedValue(result);
      renderSection();
      await openSection();
      const inside = within(await card());
      fireEvent.click(
        inside.getByRole("button", { name: "承認して年表に入れる" }),
      );
      const status = await inside.findByRole("status");
      expect(status).toHaveTextContent(ja);
      expect(status).not.toHaveTextContent(/\b(?:NIR|IR|Revision|RAW_ERROR)\b/);
      await act(async () => {
        await i18next.changeLanguage("en");
      });
      expect(status).toHaveTextContent(en);
      expect(status).not.toHaveTextContent(/\b(?:NIR|IR|Revision|RAW_ERROR)\b/);
      expect(list).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [
      "s2",
      "根拠の場面が変わりました（放課後の屋上）",
      "Evidence changed in 放課後の屋上.",
    ],
    [
      "missing",
      "根拠の場面が変わりました。",
      "The evidence scenes have changed.",
    ],
  ])(
    "uses the scene title lookup for changed evidence (%s)",
    async (id, ja, en) => {
      list.mockResolvedValue(page([item()]));
      approve.mockResolvedValue({
        ...failed,
        evidenceChanged: true,
        changedSceneIds: [id],
        retry: "reextract-or-reject",
      });
      renderSection();
      await openSection();
      const inside = within(await card());
      fireEvent.click(
        inside.getByRole("button", { name: "承認して年表に入れる" }),
      );
      const status = await inside.findByRole("status");
      expect(status).toHaveTextContent(ja);
      expect(inside.getByRole("button", { name: "却下" })).toBeEnabled();
      await act(async () => {
        await i18next.changeLanguage("en");
      });
      expect(status).toHaveTextContent(en);
    },
  );

  it.each([
    [approve, "承認して年表に入れる", "approve", "もう一度承認する", []],
    [decide, "保留", "record-decision", "同じ判断を記録する", ["held"]],
    [apply, "年表に入れる", "apply-only", "取り込みだけやり直す", []],
  ] as const)(
    "offers the matching write retry for %s",
    async (operation, first, retry, recovery, args) => {
      list.mockResolvedValue(
        page([
          item({
            reviewState: operation === apply ? "approved" : "unreviewed",
          }),
        ]),
      );
      operation
        .mockResolvedValueOnce({ ...failed, retry })
        .mockResolvedValueOnce(imported);
      renderSection();
      await openSection();
      const inside = within(await card());
      fireEvent.click(inside.getByRole("button", { name: first }));
      fireEvent.click(await inside.findByRole("button", { name: recovery }));
      expect(operation.mock.calls).toEqual([
        [ref, ...args],
        [ref, ...args],
      ]);
      await waitFor(() =>
        expect(inside.getByRole("status")).toHaveTextContent(
          "年表に取り込みました",
        ),
      );
    },
  );

  it("recovers an unexpected rejection by reading again before re-enabling writes", async () => {
    list.mockResolvedValue(page([item()]));
    approve.mockRejectedValue(new Error("RAW_ERROR"));
    renderSection();
    await openSection();
    const inside = within(await card());
    fireEvent.click(
      inside.getByRole("button", { name: "承認して年表に入れる" }),
    );
    const reload = await inside.findByRole("button", { name: "再読み込み" });
    expect(inside.getByRole("status")).toHaveTextContent(
      "取り込みを確認できません",
    );
    expect(inside.getByRole("status")).not.toHaveTextContent("RAW_ERROR");
    expect(list).toHaveBeenCalledTimes(2);
    fireEvent.click(reload);
    expect(
      await inside.findByRole("button", { name: "承認して年表に入れる" }),
    ).toBeEnabled();
    expect(list).toHaveBeenCalledTimes(3);
    expect(approve).toHaveBeenCalledTimes(1);
  });
});

it("keeps the section shell's static imports light", () => {
  const source = readFileSync(
    "src/features/editor/sceneMeta/SceneInterpretationSection.tsx",
    "utf8",
  );
  const imports = Array.from(
    source.matchAll(/^import\b[^;]*?from "([^"]+)";/gm),
    (match) => match[1],
  );
  expect(imports).toEqual([
    "react",
    "react-i18next",
    "lucide-react",
    "@/features/layout/CollapsibleSection",
  ]);
  expect(source).toContain('import("./SceneInterpretationPanel")');
});

it("loads the extraction review API only through the post-write loader", () => {
  const panel = readFileSync(
    "src/features/editor/sceneMeta/SceneInterpretationPanel.tsx",
    "utf8",
  );
  const loader = readFileSync(
    "src/features/chronicle/refreshChronicleReviewAfterSceneWrite.ts",
    "utf8",
  );
  expect(panel).not.toContain("chronicleExtractionApi");
  expect(loader).not.toMatch(
    /^import\b[^;]*?from "[^"]*chronicleExtractionApi";/m,
  );
  // Built from parts: the scope test's import walker reads a dynamic import
  // written out in a test file as a real import it cannot resolve.
  expect(loader).toContain(
    ["import(", '"./chronicleExtractionApi"', ")"].join(""),
  );
});

it("refreshes the mounted section on extraction, completed dialog writes, timeline changes, external import and window focus", async () => {
  const extraction = useChronicleExtractionStore.getState();
  const bumpChronicleRevision = useChronicleStore.getState().bumpRevision;
  registerExternalWriteProjectors({
    bumpChronicleRevision,
    reloadForeshadows: async () => {},
    reloadLabels: async () => {},
    reloadPlotThreads: async () => {},
    reloadProjects: async () => {},
  });
  list.mockResolvedValue(page([item()]));
  render(<SceneInterpretationMount projectId="proj" sceneId="s1" />);
  const toggle = () => screen.getByRole("button", { name: /この場面の解釈/ });
  const event = {
    id: 1,
    eventUid: "uid",
    projectId: "proj",
    sessionId: "other-window",
    sequence: 1,
    sceneId: null,
    domain: "narrative",
    opType: "narrative.commit.apply",
    entityType: "narrative_apply_commit",
    entityId: "commit1",
    payload: "{}",
    timestamp: 0,
    prevHash: "",
    hash: "",
  };
  const externalImport = () => processExternalEventsForTest([event], "proj");
  const focusWindow = () => window.dispatchEvent(new Event("focus"));

  try {
    await act(async () => {
      await externalImport();
      focusWindow();
    });
    expect(list).not.toHaveBeenCalled();
    await openSection();
    await card();
    toggle().focus();
    await act(async () =>
      extraction.setProjection({
        projectId: "proj",
        runId: "run1",
        workspacePath: null,
        openRevision: null,
        proposalSetId: "set1",
        status: "completed",
        coverage: {},
        taskCounts: {
          queued: 0,
          running: 0,
          completed: 1,
          failed: 0,
          cancelled: 0,
        },
        proposals: [],
      }),
    );
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => {
      extraction.tryBeginReviewMutation();
    });
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => extraction.endReviewMutation());
    expect(list).toHaveBeenCalledTimes(3);
    await act(async () => bumpChronicleRevision());
    expect(list).toHaveBeenCalledTimes(4);
    await act(externalImport);
    expect(list).toHaveBeenCalledTimes(5);
    await act(async () => {
      focusWindow();
    });
    expect(list).toHaveBeenCalledTimes(6);
    expect(toggle()).toHaveFocus();
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  } finally {
    stopExternalWriteFeed();
    extraction.clearProjection();
  }
});

describe("SceneInterpretationSection", () => {
  it("is closed by default and reads nothing until it is opened (S1)", async () => {
    list.mockResolvedValue(page([item()]));
    renderSection();
    const section = screen.getByTestId("scene-interpretation-section");
    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("scene-interpretation-card")).toBeNull();

    toggle.focus();
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
    );
    expect(screen.getByLabelText("読み込み中…")).toBeTruthy();
    expect(screen.getByTestId("scene-interpretation-section")).toBe(section);
    expect(list).not.toHaveBeenCalled();

    expect(await screen.findByTestId("scene-interpretation-card")).toBeTruthy();
    expect(screen.getByTestId("scene-interpretation-section")).toBe(section);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][0]).toMatchObject({
      projectId: "proj",
      sceneId: "s1",
    });
  });

  it("keeps focus on the expanded heading when opened with focus", async () => {
    list.mockResolvedValue(page([item()]));
    renderSection();
    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);

    await screen.findByTestId("scene-interpretation-card");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
    );
  });

  it("does not take focus when opened without focus", async () => {
    list.mockResolvedValue(page([item()]));
    renderSection();
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole("button", { name: /この場面の解釈/ }));

    await screen.findByTestId("scene-interpretation-card");
    expect(document.activeElement).toBe(document.body);
  });

  it("reuses the loaded proposals when reopened and stays open when the scene changes", async () => {
    list
      .mockResolvedValueOnce(page([item()]))
      .mockResolvedValueOnce(page([item({ title: "屋上で会う" })]));
    const view = renderSection();
    await openSection();
    await screen.findByTestId("scene-interpretation-card");

    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("転校生が来る")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(1);

    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s2"
        sceneTitleOf={sceneTitleOf}
      />,
    );
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("屋上で会う")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({ projectId: "proj", sceneId: "s2" });
  });

  it("renders nothing without a project or a scene", () => {
    const { container } = renderSection({ sceneId: null });
    expect(container.textContent).toBe("");
    expect(list).not.toHaveBeenCalled();
  });

  it("shows the title, the quote with its scene name and three separate worded states (S3)", async () => {
    list.mockResolvedValue(
      page([
        item({
          reviewState: "approved",
          sourceState: "stale",
          chronicleState: "applied",
          evidence: [
            { sceneId: "s1", quote: "新しい生徒が教室に入ってきた" },
            { sceneId: "s1", quote: "先生が名前を黒板に書いた" },
            { sceneId: "s1", quote: "三つ目の引用" },
          ],
          otherSceneIds: ["s2", "unknown-scene"],
        }),
      ]),
    );
    renderSection();
    await openSection();
    const card = await screen.findByTestId("scene-interpretation-card");
    expect(card.textContent).toContain("転校生が来る");
    expect(card.textContent).toContain("新しい生徒が教室に入ってきた");
    expect(card.textContent).toContain("朝の教室");
    // Two quotes are shown; the rest is said, not dropped silently.
    expect(card.textContent).not.toContain("三つ目の引用");
    expect(card.textContent).toContain("ほかにも引用があります");
    expect(card.textContent).toContain("放課後の屋上");
    expect(card.textContent).toContain("（名前のない場面）");
    // The category is part of each state's text.
    expect(card.textContent).toContain("確認 承認済み");
    expect(card.textContent).toContain("参照元 場面が変わりました");
    expect(card.textContent).toContain("年表 取り込み済み");
  });

  it("says when Native keeps a proposal out of Related Scenes, and stays quiet for 'not approved yet' (S4)", async () => {
    list.mockResolvedValue(
      page([
        item({
          proposalId: "p1",
          relatedUse: { likely: false, reasons: ["not-approved"] },
        }),
        item({
          proposalId: "p2",
          relatedUse: {
            likely: false,
            reasons: ["not-approved", "scope-unresolved"],
          },
        }),
        item({
          proposalId: "p3",
          relatedUse: { likely: false, reasons: ["scope-unsupported"] },
        }),
      ]),
    );
    renderSection();
    await openSection();
    const cards = await screen.findAllByTestId("scene-interpretation-card");
    expect(cards[0].textContent).not.toContain(
      "関連する過去シーンには使われません",
    );
    expect(cards[1].textContent).toContain(
      "関連する過去シーンには使われません",
    );
    expect(cards[1].textContent).toContain("範囲（Scope）が設定されていません");
    expect(cards[1].textContent).not.toContain("まだ承認されていません");
    expect(cards[2].textContent).toContain("複数の場面にまたがる");
  });

  it("flags a suspected duplicate and a removal, in words", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", probableDuplicate: "probable" }),
        item({
          proposalId: "p2",
          reviewState: "rejected",
          rejectedBy: "event-removed",
          removedVia: "screen-delete",
          rejectedAt: null,
          reapproval: { available: false, reason: "event-missing" },
        }),
      ]),
    );
    renderSection();
    await openSection();
    const cards = await screen.findAllByTestId("scene-interpretation-card");
    expect(cards[0].textContent).toContain(
      "同じ出来事が年表にあるかもしれません",
    );
    expect(cards[1].textContent).toContain("年表での削除で外れました");
    expect(cards[1].textContent).toContain(
      "取り込んだ出来事が年表にありません",
    );
  });

  it("shows the count only after the section has read, with 以上 when more pages exist", async () => {
    list.mockResolvedValue(page([item(), item({ proposalId: "p2" })], "c1"));
    renderSection();
    expect(screen.queryByTestId("scene-interpretation-count")).toBeNull();
    await openSection();
    expect(
      await screen.findByTestId("scene-interpretation-count"),
    ).toHaveTextContent("2 件以上");
    list.mockResolvedValue(page([item({ proposalId: "p3" })], null));
    fireEvent.click(screen.getByRole("button", { name: "続きを読み込む" }));
    await waitFor(() =>
      expect(
        screen.getByTestId("scene-interpretation-count"),
      ).toHaveTextContent("3 件"),
    );
    expect(
      screen.getByTestId("scene-interpretation-count"),
    ).not.toHaveTextContent("以上");
  });

  it("says so when there is nothing, and offers a retry when the read fails", async () => {
    list.mockResolvedValueOnce(page([]));
    renderSection();
    await openSection();
    expect(
      await screen.findByText("この場面を根拠にする提案はありません"),
    ).toBeTruthy();
    cleanup();

    list.mockReset();
    list.mockRejectedValueOnce(new Error("boom"));
    renderSection();
    await openSection();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "提案を読み込めませんでした",
    );
    list.mockResolvedValueOnce(page([item()]));
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(await screen.findByTestId("scene-interpretation-card")).toBeTruthy();
  });

  it("does not open, notify or move the focus when a signal arrives; only the count changes (S5)", async () => {
    list.mockResolvedValue(page([item()]));
    const view = renderSection({ refreshKey: 1 });
    // Closed and never opened: a signal reads nothing.
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={2}
      />,
    );
    expect(list).not.toHaveBeenCalled();

    await openSection();
    await screen.findByTestId("scene-interpretation-card");
    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    toggle.focus();
    list.mockResolvedValue(page([item(), item({ proposalId: "p2" })]));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={3}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("scene-interpretation-count"),
      ).toHaveTextContent("2 件"),
    );
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(toggle);
    list.mockResolvedValue(page([item()]));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={4}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("scene-interpretation-count"),
      ).toHaveTextContent("1 件"),
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the number to approve again before pressing, then approves exactly those (RA7)", async () => {
    list.mockResolvedValue(
      page([
        item({
          proposalId: "p1",
          revisionId: "r1",
          reapproval: { available: true, reason: null },
        }),
        item({
          proposalId: "p2",
          revisionId: "r2",
          reapproval: { available: true, reason: null },
        }),
        item({
          proposalId: "p3",
          revisionId: "r3",
          reapproval: { available: false, reason: "already-approved" },
        }),
      ]),
    );
    reapprove.mockResolvedValue({
      approved: 2,
      skipped: [],
      failed: [],
      stopped: false,
      unprocessed: 0,
    });
    renderSection();
    await openSection();
    const button = await screen.findByTestId("scene-interpretation-reapprove");
    expect(button).toHaveTextContent("この場面の分を承認し直す（対象 2 件）");
    expect(reapprove).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(reapprove).toHaveBeenCalledTimes(1));
    expect(reapprove.mock.calls[0][0]).toBe("proj");
    expect(reapprove.mock.calls[0][1]).toEqual([
      { proposalId: "p1", revisionId: "r1" },
      { proposalId: "p2", revisionId: "r2" },
    ]);
    expect(
      await screen.findByTestId("scene-interpretation-reapprove-note"),
    ).toHaveTextContent("2 件を承認し直しました");
    // The list is read again after the press.
    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
  });

  it("says that only the loaded part counts while more pages exist", async () => {
    list.mockResolvedValue(
      page([item({ reapproval: { available: true, reason: null } })], "next"),
    );
    renderSection();
    await openSection();
    expect(await screen.findByText(/読み込んだ分だけが対象です/)).toBeTruthy();
  });

  it("reports a failed press without claiming success", async () => {
    list.mockResolvedValue(
      page([item({ reapproval: { available: true, reason: null } })]),
    );
    reapprove.mockResolvedValue({
      approved: 0,
      skipped: [],
      failed: [],
      stopped: true,
      unprocessed: 1,
      error: new Error("ipc"),
    });
    renderSection();
    await openSection();
    fireEvent.click(
      await screen.findByTestId("scene-interpretation-reapprove"),
    );
    expect(
      await screen.findByTestId("scene-interpretation-reapprove-note"),
    ).toHaveTextContent("承認し直せませんでした");
  });

  it("never shows the internal words (S6), in either language", async () => {
    const full = item({
      reviewState: "other",
      sourceState: "unknown",
      probableDuplicate: "probable",
      relatedUse: {
        likely: false,
        reasons: [
          "not-approved",
          "material-unavailable",
          "binding-invalid",
          "secret",
          "contract-unclassified",
          "scope-control-unclassified",
          "material-authority-unavailable",
          "scope-unresolved",
          "scope-unsupported",
          "evidence-mismatch",
          "source-stale",
          "source-unverified",
          "scene-dependent",
        ],
      },
      reapproval: { available: true, reason: null },
    });
    for (const language of ["ja", "en"] as const) {
      await i18next.changeLanguage(language);
      list.mockReset();
      list.mockResolvedValue(page([full], "more"));
      const view = renderSection();
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "ja"
              ? "この場面の解釈"
              : "Interpretations of this scene",
        }),
      );
      await screen.findByTestId("scene-interpretation-card");
      const shown = view.container.textContent ?? "";
      expect(shown).not.toMatch(/\bNIR\b|\bIR\b|Revision/i);
      // No raw key or code reaches the screen.
      expect(shown).not.toMatch(
        /editor\.sceneDetail|scope-unresolved|not-approved/,
      );
      view.unmount();
    }
  });
});

describe("currentSceneCardResult — 承認済み・設定待ちの結果", () => {
  const notApplied = {
    kind: "approved-not-applied",
    ref: bound,
    reason: "review-only",
    applied: false,
    approvalRecorded: true,
  } as const;

  it("承認済み・未取り込みの間だけ残す（承認で版が替わっても残る）", () => {
    const current = item({ reviewState: "approved" });
    expect(currentSceneCardResult(current, notApplied)).toBe(notApplied);
    expect(
      currentSceneCardResult(
        item({ reviewState: "approved", revisionId: "r2" }),
        notApplied,
      ),
    ).toBe(notApplied);
  });

  it.each([
    ["ダイアログで保留された", { reviewState: "held" }],
    [
      "年表に取り込まれた",
      { reviewState: "approved", chronicleState: "applied" },
    ],
  ])("%s提案では外す", (_name, over) => {
    expect(currentSceneCardResult(item(over), notApplied)).toBeNull();
  });
});

describe("SceneInterpretationSection — 年表の候補の行（U4a）", () => {
  const heading = "同じ出来事が年表にあるかもしれません";
  const hint = (eventId: string, reasons: readonly string[]) => ({
    eventId,
    reasons,
  });
  const rowsIn = (scope: HTMLElement) =>
    within(scope).findAllByTestId("scene-interpretation-candidate");
  const titlesOf = (rows: readonly HTMLElement[]) =>
    rows.map((row) => row.querySelector("p")?.textContent);
  const reasonsOf = (row: HTMLElement) =>
    Array.from(row.querySelectorAll("ul > li"), (li) => li.textContent);

  it("shows the candidates in Native's order, each with its title and every reason", async () => {
    list.mockResolvedValue(
      page([
        item({
          existingEvents: [
            hint("e2", ["same-quote"]),
            hint("e1", [
              "same-title",
              "same-imported-title",
              "same-quote",
              "previously-same",
              "previously-different",
            ]),
          ],
        }),
      ]),
    );
    listEvents.mockResolvedValue([
      { id: "e1", title: "転校生の到着" },
      { id: "e2", title: "教室の朝" },
    ]);
    renderSection();
    await openSection();
    const rows = await rowsIn(await card());
    expect(titlesOf(rows)).toEqual(["教室の朝", "転校生の到着"]);
    expect(reasonsOf(rows[0])).toEqual(["同じ引用"]);
    expect(reasonsOf(rows[1])).toEqual([
      "同じ題",
      "取り込んだ時の題と同じ",
      "同じ引用",
      "前に『同じ』と答えた",
      "前に違うと答えた",
    ]);
    expect(listEvents).toHaveBeenCalledTimes(1);
    expect(listEvents).toHaveBeenCalledWith("proj");
  });

  it("uses the English wording when the language is English", async () => {
    await act(async () => {
      await i18next.changeLanguage("en");
    });
    list.mockResolvedValue(
      page([
        item({
          probableDuplicate: "probable",
          existingEvents: [
            hint("e1", [
              "same-title",
              "same-imported-title",
              "same-quote",
              "previously-same",
              "previously-different",
            ]),
          ],
        }),
      ]),
    );
    listEvents.mockResolvedValue([{ id: "e1", title: "The stranger arrives" }]);
    renderSection();
    fireEvent.click(
      screen.getByRole("button", { name: /Interpretations of this scene/i }),
    );
    const view = await card();
    const [row] = await rowsIn(view);
    expect(row.querySelector("p")?.textContent).toBe("The stranger arrives");
    expect(reasonsOf(row)).toEqual([
      "Same title",
      "Same as the title at import",
      "Same quote",
      "You answered “same” before",
      "You answered “different” before",
    ]);
    expect(
      within(view).getAllByText(
        "The Chronicle may already have the same event",
      ),
    ).toHaveLength(1);
  });

  it("says the duplicate sentence once: not again where the card already shows it", async () => {
    list.mockResolvedValue(
      page([
        item({
          probableDuplicate: "probable",
          existingEvents: [hint("e1", ["same-title"])],
        }),
        item({
          proposalId: "p2",
          revisionId: "r2",
          probableDuplicate: "none",
          existingEvents: [hint("e1", ["same-title"])],
        }),
      ]),
    );
    listEvents.mockResolvedValue([{ id: "e1", title: "転校生の到着" }]);
    renderSection();
    await openSection();
    const [withNote, withoutNote] = await screen.findAllByTestId(
      "scene-interpretation-card",
    );
    await rowsIn(withNote);
    await rowsIn(withoutNote);
    expect(within(withNote).getAllByText(heading)).toHaveLength(1);
    expect(within(withoutNote).getAllByText(heading)).toHaveLength(1);
  });

  it("keeps the candidate rows, without the sentence, while a duplicate choice is shown", async () => {
    list.mockResolvedValue(
      page([
        item({
          probableDuplicate: "probable",
          existingEvents: [hint("e1", ["same-title"])],
        }),
      ]),
    );
    listEvents.mockResolvedValue([{ id: "e1", title: "転校生の到着" }]);
    approve.mockResolvedValue(duplicate);
    renderSection();
    await openSection();
    const view = await card();
    fireEvent.click(
      screen.getByRole("button", { name: "承認して年表に入れる" }),
    );
    await within(view).findByRole("status");
    expect(await rowsIn(view)).toHaveLength(1);
    expect(within(view).queryAllByText(heading)).toHaveLength(0);
  });

  it("does not read the chronicle without a candidate, nor show one on an imported card", async () => {
    list.mockResolvedValue(
      page([
        item({ existingEvents: [] }),
        item({
          proposalId: "p2",
          revisionId: "r2",
          chronicleState: "applied",
          existingEvents: [hint("e1", ["same-title"])],
        }),
      ]),
    );
    renderSection();
    await openSection();
    await screen.findAllByTestId("scene-interpretation-card");
    expect(listEvents).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("scene-interpretation-candidates"),
    ).not.toBeInTheDocument();
  });

  it("leaves out a number the chronicle does not have, and reads an empty title as （題なし）", async () => {
    list.mockResolvedValue(
      page([
        item({
          existingEvents: [
            hint("e1", ["same-title"]),
            hint("gone", ["same-quote"]),
            hint("e3", ["same-quote"]),
          ],
        }),
      ]),
    );
    listEvents.mockResolvedValue([
      { id: "e1", title: "" },
      { id: "e3", title: "教室の朝" },
    ]);
    renderSection();
    await openSection();
    const rows = await rowsIn(await card());
    expect(titlesOf(rows)).toEqual(["（題なし）", "教室の朝"]);
  });

  it("keeps the rest of the card when the chronicle cannot be read", async () => {
    list.mockResolvedValue(
      page([item({ existingEvents: [hint("e1", ["same-title"])] })]),
    );
    listEvents.mockRejectedValue(new Error("read failed"));
    renderSection();
    await openSection();
    const view = await card();
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(within(view).getByText("転校生が来る")).toBeInTheDocument();
    expect(within(view).getByText("未確認")).toBeInTheDocument();
    expect(
      within(view).queryByTestId("scene-interpretation-candidates"),
    ).not.toBeInTheDocument();
    expect(within(view).queryByText(heading)).not.toBeInTheDocument();
  });

  it("drops a chronicle read that finishes after the Scene has changed", async () => {
    const stale = deferred<unknown>();
    const fresh = deferred<unknown>();
    list.mockImplementation(async (payload: { sceneId: string }) =>
      page(
        payload.sceneId === "s2"
          ? [
              item({
                proposalId: "p2",
                revisionId: "r2",
                existingEvents: [hint("e1", ["same-title"])],
              }),
            ]
          : [item({ existingEvents: [hint("e1", ["same-title"])] })],
      ),
    );
    listEvents
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const view = renderSection();
    await openSection();
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(1));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s2"
        sceneTitleOf={sceneTitleOf}
      />,
    );
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(2));
    // Both Scenes have the same candidate, so the old title would show if its
    // read got through. The read of the new Scene finishes first.
    await act(async () => {
      fresh.finish([{ id: "e1", title: "新しい題" }]);
    });
    expect(await screen.findByText("新しい題")).toBeInTheDocument();
    await act(async () => {
      stale.finish([{ id: "e1", title: "古い題" }]);
    });
    expect(screen.queryByText("古い題")).not.toBeInTheDocument();
    expect(screen.getByText("新しい題")).toBeInTheDocument();
  });

  it("reads the chronicle again when a reload brings a new candidate", async () => {
    list
      .mockResolvedValueOnce(
        page([item({ existingEvents: [hint("e1", ["same-title"])] })]),
      )
      .mockResolvedValue(
        page([
          item({ existingEvents: [hint("e1", ["same-title"])] }),
          item({
            proposalId: "p2",
            revisionId: "r2",
            existingEvents: [hint("e2", ["same-quote"])],
          }),
        ]),
      );
    listEvents.mockResolvedValue([
      { id: "e1", title: "転校生の到着" },
      { id: "e2", title: "教室の朝" },
    ]);
    const view = renderSection();
    await openSection();
    await screen.findAllByTestId("scene-interpretation-card");
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={1}
      />,
    );
    expect(await screen.findByText("教室の朝")).toBeInTheDocument();
    // The second listEvents call is started by an effect. Read the count with
    // waitFor, so the assertion does not depend on when that effect runs.
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(2));
  });

  it("drops a chronicle read that finishes after a reload changed the candidates", async () => {
    const stale = deferred<unknown>();
    const fresh = deferred<unknown>();
    list
      .mockResolvedValueOnce(
        page([item({ existingEvents: [hint("e1", ["same-title"])] })]),
      )
      .mockResolvedValue(
        page([
          item({ existingEvents: [hint("e1", ["same-title"])] }),
          item({
            proposalId: "p2",
            revisionId: "r2",
            existingEvents: [hint("e2", ["same-quote"])],
          }),
        ]),
      );
    listEvents
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const view = renderSection();
    await openSection();
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(1));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={1}
      />,
    );
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(2));
    // The same Scene, a new set of candidates: the first read finishes last.
    await act(async () => {
      fresh.finish([
        { id: "e1", title: "新しい題" },
        { id: "e2", title: "教室の朝" },
      ]);
    });
    expect(await screen.findByText("新しい題")).toBeInTheDocument();
    await act(async () => {
      stale.finish([{ id: "e1", title: "古い題" }]);
    });
    expect(screen.queryByText("古い題")).not.toBeInTheDocument();
    expect(screen.getByText("新しい題")).toBeInTheDocument();
  });

  it("drops a chronicle read of the previous project, and reads the new project's events", async () => {
    const stale = deferred<unknown>();
    const fresh = deferred<unknown>();
    list.mockResolvedValue(
      page([item({ existingEvents: [hint("e1", ["same-title"])] })]),
    );
    listEvents
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const view = renderSection();
    await openSection();
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(1));
    publishCurrentProjectId("proj2");
    view.rerender(
      <SceneInterpretationSection
        projectId="proj2"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
      />,
    );
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(2));
    expect(listEvents).toHaveBeenLastCalledWith("proj2");
    await act(async () => {
      fresh.finish([{ id: "e1", title: "新しい題" }]);
    });
    expect(await screen.findByText("新しい題")).toBeInTheDocument();
    await act(async () => {
      stale.finish([{ id: "e1", title: "古い題" }]);
    });
    expect(screen.queryByText("古い題")).not.toBeInTheDocument();
    expect(screen.getByText("新しい題")).toBeInTheDocument();
  });

  it("drops a chronicle read of the previous workspace", async () => {
    const stale = deferred<unknown>();
    const fresh = deferred<unknown>();
    setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
    list.mockResolvedValue(
      page([item({ existingEvents: [hint("e1", ["same-title"])] })]),
    );
    listEvents
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    renderSection();
    await openSection();
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(1));
    act(() =>
      setCurrentWorkspaceIdentity({ path: "/workspace-b", openRevision: 2 }),
    );
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(2));
    expect(listEvents).toHaveBeenLastCalledWith("proj");
    await act(async () => {
      fresh.finish([{ id: "e1", title: "新しい題" }]);
    });
    expect(await screen.findByText("新しい題")).toBeInTheDocument();
    await act(async () => {
      stale.finish([{ id: "e1", title: "古い題" }]);
    });
    expect(screen.queryByText("古い題")).not.toBeInTheDocument();
    expect(screen.getByText("新しい題")).toBeInTheDocument();
  });

  it("reads the titles again when the chronicle changes while the section stays open", async () => {
    list.mockResolvedValue(
      page([item({ existingEvents: [hint("e1", ["same-title"])] })]),
    );
    listEvents
      .mockResolvedValueOnce([{ id: "e1", title: "転校生の到着" }])
      .mockResolvedValue([{ id: "e1", title: "転入生の到着" }]);
    renderSection();
    await openSection();
    expect(await screen.findByText("転校生の到着")).toBeInTheDocument();
    // The number stays the same; only the title in the chronicle changes.
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });
    expect(await screen.findByText("転入生の到着")).toBeInTheDocument();
    expect(screen.queryByText("転校生の到着")).not.toBeInTheDocument();
    await waitFor(() => expect(listEvents).toHaveBeenCalledTimes(2));
    expect(listEvents).toHaveBeenLastCalledWith("proj");
  });

  it("does not read the chronicle on its change while no card has a candidate", async () => {
    list.mockResolvedValue(page([item({ existingEvents: [] })]));
    renderSection();
    await openSection();
    await screen.findAllByTestId("scene-interpretation-card");
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });
    expect(listEvents).not.toHaveBeenCalled();
  });

  const first = {
    workspacePath: "/workspace-a",
    projectId: "proj",
    sceneId: "s1",
  };
  const changes: [string, Partial<typeof first>][] = [
    ["Scene", { sceneId: "s2" }],
    ["project", { projectId: "proj2" }],
    ["workspace", { workspacePath: "/workspace-b" }],
  ];
  it.each(changes)(
    "never returns the titles of the previous %s, not even in the render where it changes",
    async (_name, change) => {
      listEvents.mockResolvedValueOnce([{ id: "e1", title: "古い題" }]);
      const items = [item({ existingEvents: [hint("e1", ["same-title"])] })];
      const seen: (ReadonlyMap<string, string> | null)[] = [];
      const view = renderHook(
        (props: typeof first) => {
          const titles = useSceneEventTitles({
            ...props,
            enabled: true,
            items,
          });
          seen.push(titles);
          return titles;
        },
        { initialProps: first },
      );
      await waitFor(() =>
        expect(view.result.current?.get("e1")).toBe("古い題"),
      );
      // The read after the change never finishes: only the old titles could show.
      listEvents.mockReturnValueOnce(deferred<unknown>().promise);
      seen.length = 0;
      view.rerender({ ...first, ...change });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((titles) => titles === null)).toBe(true);
    },
  );
});

describe("SceneInterpretationSection — 重複の選択肢の番号（年表の行が一つの時だけ）", () => {
  const sameAs = "同じものとして入れない";
  const hint = (eventId: string) => ({ eventId, reasons: ["same-title"] });
  const decided = {
    kind: "decision-recorded",
    ref: bound,
    decision: "rejected",
    applied: false,
  } as const;
  const titled = (...ids: string[]) =>
    listEvents.mockResolvedValue(
      ids.map((id) => ({ id, title: `出来事 ${id}` })),
    );

  // The card's own choice. The candidate rows name 「同じ」 and the other choices too,
  // so this takes the button outside the rows.
  async function cardChoice(name: string): Promise<HTMLElement> {
    const scope = within(await card());
    let found: HTMLElement[] = [];
    await waitFor(() => {
      found = scope
        .queryAllByRole("button", { name })
        .filter(
          (button) =>
            button.closest(
              '[data-testid="scene-interpretation-candidates"]',
            ) === null,
        );
      expect(found).toHaveLength(1);
    });
    return found[0];
  }

  // Opens the card, asks for approval, and waits for the card's own choices.
  async function reachDuplicate(existingEvents: ReturnType<typeof hint>[]) {
    list.mockResolvedValue(
      page([item({ probableDuplicate: "probable", existingEvents })]),
    );
    approve.mockResolvedValue(duplicate);
    renderSection();
    await openSection();
    fireEvent.click(
      within(await card()).getByRole("button", {
        name: "承認して年表に入れる",
      }),
    );
    await cardChoice("別の出来事として入れる");
  }

  it("sends the one row's number with the card's 同じ", async () => {
    titled("e1");
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1")]);
    const clicked = await cardChoice(sameAs);
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "skip-as-same",
      ["e1"],
      "e1",
    );
  });

  it("sends no number with two rows, as before", async () => {
    titled("e1", "e2");
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1"), hint("e2")]);
    const clicked = await cardChoice(sameAs);
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "skip-as-same",
    );
  });

  it("sends no number when the chronicle shows no row for it", async () => {
    titled();
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1")]);
    const clicked = await cardChoice(sameAs);
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "skip-as-same",
    );
  });

  it("sends no number with 保留, even with one row", async () => {
    titled("e1");
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1")]);
    const clicked = await cardChoice("保留");
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(duplicate, "hold");
  });

  // 「作る」 records the one row on screen as a different event, as the chronicle's card does.
  it("sends the one row's number with 別の出来事として入れる, as a different event", async () => {
    titled("e1");
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1")]);
    const clicked = await cardChoice("別の出来事として入れる");
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "create-as-new",
      ["e1"],
      undefined,
    );
  });

  it("sends no number with 別の出来事として入れる when no row is on screen", async () => {
    titled();
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1")]);
    const clicked = await cardChoice("別の出来事として入れる");
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "create-as-new",
    );
  });

  it("sends no number with 別の出来事として入れる when two rows are on screen", async () => {
    titled("e1", "e2");
    resolveDuplicate.mockResolvedValue(decided);
    await reachDuplicate([hint("e1"), hint("e2")]);
    const clicked = await cardChoice("別の出来事として入れる");
    await act(async () => {
      fireEvent.click(clicked);
    });
    expect(resolveDuplicate).toHaveBeenCalledExactlyOnceWith(
      duplicate,
      "create-as-new",
    );
  });

  it("keeps the number when the same choice is sent again after a failure", async () => {
    titled("e1");
    resolveDuplicate
      .mockResolvedValueOnce({ ...failed, retry: "duplicate-choice" })
      .mockResolvedValueOnce(decided);
    await reachDuplicate([hint("e1")]);
    const clicked = await cardChoice(sameAs);
    await act(async () => {
      fireEvent.click(clicked);
    });
    await within(await card()).findByText(/重複の判断を選び直す/);
    const again = await cardChoice(sameAs);
    await act(async () => {
      fireEvent.click(again);
    });
    expect(resolveDuplicate).toHaveBeenCalledTimes(2);
    expect(resolveDuplicate).toHaveBeenNthCalledWith(
      2,
      duplicate,
      "skip-as-same",
      ["e1"],
      "e1",
    );
  });
});

describe("SceneInterpretationSection — 年表の候補への答え（U4c）", () => {
  const sameAs = "同じものとして入れない";
  const differentAs = "別の出来事として入れる";
  const holdAs = "保留";
  const hint = (eventId: string) => ({ eventId, reasons: ["same-title"] });
  const twoRows = () =>
    page([item({ existingEvents: [hint("e1"), hint("e2")] })]);
  const readTitles = () =>
    listEvents.mockResolvedValue([
      { id: "e1", title: "転校生の到着" },
      { id: "e2", title: "教室の朝" },
    ]);
  const candidateRows = async () =>
    within(await card()).findAllByTestId("scene-interpretation-candidate");
  const candidateBlock = async () =>
    within(await card()).findByTestId("scene-interpretation-candidates");
  const held = {
    kind: "decision-recorded",
    ref: bound,
    decision: "held",
    applied: false,
  } as const;
  const rejected = {
    kind: "decision-recorded",
    ref: bound,
    decision: "rejected",
    applied: false,
  } as const;

  it.each([
    ["e1", 0],
    ["e2", 1],
  ])(
    "同じ on the row of %s sends that row's own number with every number on screen",
    async (eventId, index) => {
      list.mockResolvedValue(twoRows());
      readTitles();
      resolveCandidates.mockResolvedValue({
        kind: "decision-recorded",
        ref: bound,
        decision: "rejected",
        applied: false,
      });
      renderSection();
      await openSection();
      const rows = await candidateRows();
      fireEvent.click(
        within(rows[index]).getByRole("button", { name: sameAs }),
      );
      expect(resolveCandidates).toHaveBeenCalledExactlyOnceWith(
        ref,
        "skip-as-same",
        ["e1", "e2"],
        eventId,
      );
      expect(approve).not.toHaveBeenCalled();
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    },
  );

  it.each([
    [differentAs, "create-as-new", imported],
    [holdAs, "hold", held],
  ] as const)(
    "%s sends every number on screen and no number of its own",
    async (label, choice, result) => {
      list.mockResolvedValue(twoRows());
      readTitles();
      resolveCandidates.mockResolvedValue(result);
      renderSection();
      await openSection();
      const block = await candidateBlock();
      fireEvent.click(within(block).getByRole("button", { name: label }));
      expect(resolveCandidates).toHaveBeenCalledExactlyOnceWith(ref, choice, [
        "e1",
        "e2",
      ]);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    },
  );

  it.each([
    [differentAs, imported, [ref, "create-as-new", ["e1"]]],
    [sameAs, rejected, [ref, "skip-as-same", ["e1"], "e1"]],
    [holdAs, held, [ref, "hold", ["e1"]]],
  ] as const)(
    "%s sends only the number on screen when another hint has no title",
    async (label, result, args) => {
      list.mockResolvedValue(
        page([item({ existingEvents: [hint("e1"), hint("gone")] })]),
      );
      listEvents.mockResolvedValue([{ id: "e1", title: "転校生の到着" }]);
      resolveCandidates.mockResolvedValue(result);
      renderSection();
      await openSection();
      const block = await candidateBlock();
      fireEvent.click(within(block).getByRole("button", { name: label }));
      expect(resolveCandidates).toHaveBeenCalledExactlyOnceWith(...args);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    },
  );

  it("puts the 「同じ」 of a single row in the group, between 違う and 保留", async () => {
    list.mockResolvedValue(page([item({ existingEvents: [hint("e1")] })]));
    listEvents.mockResolvedValue([{ id: "e1", title: "転校生の到着" }]);
    resolveCandidates.mockResolvedValue(held);
    renderSection();
    await openSection();
    const [row] = await candidateRows();
    expect(within(row).queryByRole("button")).toBeNull();
    const block = await candidateBlock();
    expect(
      within(block)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([differentAs, sameAs, holdAs]);
    expect(within(block).getByRole("button", { name: holdAs })).toHaveAttribute(
      "aria-describedby",
      block.id,
    );
    fireEvent.click(within(block).getByRole("button", { name: sameAs }));
    expect(resolveCandidates).toHaveBeenCalledExactlyOnceWith(
      ref,
      "skip-as-same",
      ["e1"],
      "e1",
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it("names the candidate list in the group's 保留 as its description", async () => {
    list.mockResolvedValue(twoRows());
    readTitles();
    renderSection();
    await openSection();
    const block = await candidateBlock();
    expect(block.id).not.toBe("");
    expect(within(block).getByRole("button", { name: holdAs })).toHaveAttribute(
      "aria-describedby",
      block.id,
    );
  });

  it("offers no answer when no row has a title in the chronicle", async () => {
    list.mockResolvedValue(page([item({ existingEvents: [hint("gone")] })]));
    listEvents.mockResolvedValue([]);
    renderSection();
    await openSection();
    await screen.findAllByTestId("scene-interpretation-card");
    expect(screen.queryByTestId("scene-interpretation-candidates")).toBeNull();
    expect(screen.queryByRole("button", { name: differentAs })).toBeNull();
    expect(screen.queryByRole("button", { name: sameAs })).toBeNull();
  });

  it.each([
    [
      "the event was removed",
      {
        rejectedBy: "event-removed",
        removedVia: "screen-delete",
        rejectedAt: "2026-12-06T10:00:00Z",
      },
    ],
    [
      "reapproval is available",
      { reapproval: { available: true, reason: null } },
    ],
    ["the review is in another state", { reviewState: "other" }],
  ])("offers no answer when %s", async (_name, over) => {
    list.mockResolvedValue(
      page([item({ ...over, existingEvents: [hint("e1")] })]),
    );
    listEvents.mockResolvedValue([{ id: "e1", title: "転校生の到着" }]);
    renderSection();
    await openSection();
    const view = await card();
    expect(await within(view).findByText("転校生の到着")).toBeVisible();
    expect(
      within(view).queryByRole("button", { name: differentAs }),
    ).toBeNull();
    expect(within(view).queryByRole("button", { name: sameAs })).toBeNull();
  });

  it("takes one answer at a time: a second press while the first is open sends nothing", async () => {
    list.mockResolvedValue(twoRows());
    readTitles();
    const pending = deferred<unknown>();
    resolveCandidates.mockReturnValue(pending.promise);
    renderSection();
    await openSection();
    const [row] = await candidateRows();
    const button = within(row).getByRole("button", { name: sameAs });
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(resolveCandidates).toHaveBeenCalledExactlyOnceWith(
      ref,
      "skip-as-same",
      ["e1", "e2"],
      "e1",
    );
    await act(async () => pending.finish(held));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it("re-reads the list after a stale answer, and offers no answer until the card is reloaded", async () => {
    list.mockResolvedValue(twoRows());
    readTitles();
    resolveCandidates.mockResolvedValue({ kind: "stale", ref });
    renderSection();
    await openSection();
    const [row] = await candidateRows();
    fireEvent.click(within(row).getByRole("button", { name: sameAs }));
    expect(
      await within(await card()).findByText(
        "この提案の状態が変わりました。一覧を読み直してください",
      ),
    ).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
    expect(
      within(await card()).queryByRole("button", { name: differentAs }),
    ).toBeNull();
    expect(
      within(await card()).getByRole("button", { name: "再読み込み" }),
    ).toBeVisible();
  });

  it("keeps the rows answerable after a failed answer, and says to choose again", async () => {
    list.mockResolvedValue(twoRows());
    readTitles();
    resolveCandidates.mockResolvedValue({
      ...failed,
      retry: "duplicate-choice",
    });
    renderSection();
    await openSection();
    const [row] = await candidateRows();
    fireEvent.click(within(row).getByRole("button", { name: sameAs }));
    expect(
      await within(await card()).findByText(/重複の判断を選び直す/),
    ).toBeVisible();
    const [again] = await candidateRows();
    expect(within(again).getByRole("button", { name: sameAs })).toBeEnabled();
  });

  it("shows no candidate answer while the card asks its own duplicate choices", async () => {
    list.mockResolvedValue(
      page([
        item({ probableDuplicate: "probable", existingEvents: [hint("e1")] }),
      ]),
    );
    readTitles();
    approve.mockResolvedValue(duplicate);
    renderSection();
    await openSection();
    const view = await card();
    fireEvent.click(
      within(view).getByRole("button", { name: "承認して年表に入れる" }),
    );
    await within(view).findByRole("status");
    await within(view).findAllByTestId("scene-interpretation-candidate");
    // Neither the rows nor the group answers while the card asks its own choices.
    const block = within(view).getByTestId("scene-interpretation-candidates");
    expect(within(block).queryByRole("button")).toBeNull();
    // The card's own three choices are the only ones on screen.
    expect(
      within(view).getAllByRole("button", { name: differentAs }),
    ).toHaveLength(1);
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  it("moves focus from a row's answer to the section's heading", async () => {
    list.mockResolvedValue(twoRows());
    readTitles();
    resolveCandidates.mockResolvedValue(held);
    renderSection();
    await openSection();
    const [row] = await candidateRows();
    const button = within(row).getByRole("button", { name: sameAs });
    button.focus();
    fireEvent.click(button);
    expect(
      screen.getByRole("button", { name: /この場面の解釈/ }),
    ).toHaveFocus();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });
});

describe("SceneInterpretationSection — 前と同じ扱いにする（U4d、場面の節）", () => {
  // The count needs the workspace key, as the batch does.
  beforeEach(() => {
    setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
  });
  const sameOf = (eventId: string) => ({
    eventId,
    reasons: ["previously-same"],
  });
  const sameBatchButton = () => screen.findByTestId("scene-same-batch");
  const readTitles = () =>
    listEvents.mockResolvedValue([
      { id: "e1", title: "転校生の到着" },
      { id: "e2", title: "教室の朝" },
    ]);
  const targetOf = (proposalId: string, existingEvents: unknown[]) => ({
    kind: "target",
    target: {
      proposal: {
        proposalId,
        revisionId: "r1",
        application: null,
        latestDecision: null,
        existingEvents,
      },
    },
  });
  const written = {
    kind: "decision-recorded",
    ref: bound,
    decision: "rejected",
    applied: false,
  } as const;

  it("shows the count only after the whole list and the targets are read, and writes nothing by itself", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", existingEvents: [sameOf("e1")] }),
        item({ proposalId: "p2", existingEvents: [sameOf("e2")] }),
        item({ proposalId: "p3", existingEvents: [] }),
      ]),
    );
    readTitles();
    readTarget.mockImplementation(async (r: { proposalId: string }) =>
      targetOf(r.proposalId, [sameOf(r.proposalId === "p1" ? "e1" : "e2")]),
    );
    renderSection();
    await openSection();
    expect(await sameBatchButton()).toHaveTextContent(
      "前と同じ扱いにする（2件）",
    );
    expect(readTarget).toHaveBeenCalledTimes(2);
    expect(resolveCandidates).not.toHaveBeenCalled();
  });

  it("writes each counted proposal with its row numbers and its same event, then reads the list once more", async () => {
    list.mockResolvedValue(
      page([item({ proposalId: "p1", existingEvents: [sameOf("e1")] })]),
    );
    readTitles();
    readTarget.mockResolvedValue(targetOf("p1", [sameOf("e1")]));
    resolveCandidates.mockResolvedValue(written);
    renderSection();
    await openSection();
    fireEvent.click(await sameBatchButton());
    await waitFor(() =>
      expect(resolveCandidates).toHaveBeenCalledExactlyOnceWith(
        ref,
        "skip-as-same",
        ["e1"],
        "e1",
      ),
    );
    expect(
      await screen.findByTestId("chronicle-same-batch-result"),
    ).toHaveTextContent(
      "1 件を、前と同じ扱いにして年表に入れずに片づけました。",
    );
  });

  it("shows no button, not even a count, while a later page of the list cannot be read", async () => {
    list.mockImplementation(async (query: { cursor?: string }) => {
      if (query.cursor === "next") throw new Error("offline");
      return page(
        [item({ proposalId: "p1", existingEvents: [sameOf("e1")] })],
        "next",
      );
    });
    readTitles();
    renderSection();
    await openSection();
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: "next" }),
      ),
    );
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(screen.queryByTestId("scene-same-batch")).toBeNull();
    expect(readTarget).not.toHaveBeenCalled();
  });

  it("counts again from the chronicle when the list cannot be read after a write", async () => {
    // The chronicle keeps what was written; the list read right after the press fails once.
    const decided = new Set<string>();
    let failNextList = false;
    list.mockImplementation(async () => {
      if (failNextList) {
        failNextList = false;
        throw new Error("offline");
      }
      return page([
        item({ proposalId: "p1", existingEvents: [sameOf("e1")] }),
        item({ proposalId: "p2", existingEvents: [sameOf("e2")] }),
      ]);
    });
    readTitles();
    readTarget.mockImplementation(async (r: { proposalId: string }) => {
      const eventId = r.proposalId === "p1" ? "e1" : "e2";
      return {
        kind: "target",
        target: {
          proposal: {
            proposalId: r.proposalId,
            revisionId: "r1",
            application: null,
            latestDecision: decided.has(r.proposalId)
              ? {
                  proposalId: r.proposalId,
                  revisionId: "r1",
                  decisionJson: { probableDuplicateChoice: "skip-as-same" },
                }
              : null,
            existingEvents: [sameOf(eventId)],
          },
        },
      };
    });
    resolveCandidates.mockImplementation(async (r: { proposalId: string }) => {
      decided.add(r.proposalId);
      failNextList = true;
      return written;
    });
    renderSection();
    await openSection();
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（2件）" }),
    );

    expect(
      await screen.findByTestId("chronicle-same-batch-result"),
    ).toHaveTextContent("一覧を読み直せませんでした");
    expect(
      await screen.findByRole("button", { name: "前と同じ扱いにする（0件）" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "前と同じ扱いにする（2件）" }),
    ).toBeNull();
  });

  it("disables the press while its writes run", async () => {
    list.mockResolvedValue(
      page([item({ proposalId: "p1", existingEvents: [sameOf("e1")] })]),
    );
    readTitles();
    readTarget.mockResolvedValue(targetOf("p1", [sameOf("e1")]));
    let finish: (value: unknown) => void = () => {};
    resolveCandidates.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderSection();
    await openSection();
    fireEvent.click(await sameBatchButton());
    await waitFor(() => expect(resolveCandidates).toHaveBeenCalledTimes(1));
    expect(await sameBatchButton()).toBeDisabled();
    finish(written);
    expect(
      await screen.findByTestId("chronicle-same-batch-result"),
    ).toBeVisible();
  });

  it("shows no count and no button while a target is still being read", async () => {
    list.mockResolvedValue(
      page([item({ proposalId: "p1", existingEvents: [sameOf("e1")] })]),
    );
    readTitles();
    let release: (value: unknown) => void = () => {};
    readTarget.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    renderSection();
    await openSection();
    await waitFor(() => expect(readTarget).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("scene-same-batch")).toBeNull();
    release(targetOf("p1", [sameOf("e1")]));
    expect(await sameBatchButton()).toHaveTextContent(
      "前と同じ扱いにする（1件）",
    );
  });

  it("shows no count and no button while a later page of the list is still being read", async () => {
    let releasePage: (value: unknown) => void = () => {};
    list.mockImplementation(async (query: { cursor?: string }) => {
      if (query.cursor === "next")
        return new Promise((resolve) => {
          releasePage = resolve;
        });
      return page(
        [item({ proposalId: "p1", existingEvents: [sameOf("e1")] })],
        "next",
      );
    });
    readTitles();
    readTarget.mockImplementation(async (r: { proposalId: string }) =>
      targetOf(r.proposalId, [sameOf(r.proposalId === "p1" ? "e1" : "e2")]),
    );
    renderSection();
    await openSection();
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: "next" }),
      ),
    );
    expect(screen.queryByTestId("scene-same-batch")).toBeNull();
    expect(readTarget).not.toHaveBeenCalled();
    releasePage(
      page([item({ proposalId: "p2", existingEvents: [sameOf("e2")] })]),
    );
    expect(await sameBatchButton()).toHaveTextContent(
      "前と同じ扱いにする（2件）",
    );
  });

  it("shows no stale count while the list is read again after a press whose list read failed", async () => {
    const decided = new Set<string>();
    let failNextList = false;
    let holding = false;
    let held = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    list.mockImplementation(async () => {
      if (failNextList) {
        failNextList = false;
        // From here on the count's target reads wait until the test releases them.
        holding = true;
        throw new Error("offline");
      }
      return page([
        item({ proposalId: "p1", existingEvents: [sameOf("e1")] }),
        item({ proposalId: "p2", existingEvents: [sameOf("e2")] }),
      ]);
    });
    readTitles();
    readTarget.mockImplementation(async (r: { proposalId: string }) => {
      if (holding) {
        held += 1;
        await gate;
      }
      return {
        kind: "target",
        target: {
          proposal: {
            proposalId: r.proposalId,
            revisionId: "r1",
            application: null,
            latestDecision: decided.has(r.proposalId)
              ? {
                  proposalId: r.proposalId,
                  revisionId: "r1",
                  decisionJson: { probableDuplicateChoice: "skip-as-same" },
                }
              : null,
            existingEvents: [sameOf(r.proposalId === "p1" ? "e1" : "e2")],
          },
        },
      };
    });
    resolveCandidates.mockImplementation(async (r: { proposalId: string }) => {
      decided.add(r.proposalId);
      failNextList = true;
      return written;
    });
    renderSection();
    await openSection();
    fireEvent.click(
      await screen.findByRole("button", { name: "前と同じ扱いにする（2件）" }),
    );
    await waitFor(() => expect(held).toBeGreaterThan(0));
    expect(screen.queryByTestId("scene-same-batch")).toBeNull();
    release();
    expect(
      await screen.findByRole("button", { name: "前と同じ扱いにする（0件）" }),
    ).toBeDisabled();
  });

  it("reads each page once and each candidate once to count, at most candidates plus pages", async () => {
    // A scene of three pages: four proposals have one "same" candidate, one has none. The real
    // scene's distribution is not read here; this pins the read count for this shape.
    const candidates = 4;
    const pages = 3;
    list.mockImplementation(async (query: { cursor?: string }) => {
      if (query.cursor === "c2")
        return page(
          [
            item({ proposalId: "p3", existingEvents: [sameOf("e2")] }),
            item({ proposalId: "p4", existingEvents: [] }),
          ],
          "c3",
        );
      if (query.cursor === "c3")
        return page([
          item({ proposalId: "p5", existingEvents: [sameOf("e1")] }),
        ]);
      return page(
        [
          item({ proposalId: "p1", existingEvents: [sameOf("e1")] }),
          item({ proposalId: "p2", existingEvents: [sameOf("e2")] }),
        ],
        "c2",
      );
    });
    readTitles();
    readTarget.mockImplementation(async (r: { proposalId: string }) =>
      targetOf(r.proposalId, [
        sameOf(r.proposalId === "p1" || r.proposalId === "p5" ? "e1" : "e2"),
      ]),
    );
    renderSection();
    await openSection();
    expect(await sameBatchButton()).toHaveTextContent(
      "前と同じ扱いにする（4件）",
    );
    // The section's own first page is one list read; the count reads the other pages and one
    // target per candidate. Together that is at most candidates + pages.
    const countReads =
      list.mock.calls.length - 1 + readTarget.mock.calls.length;
    expect(countReads).toBeLessThanOrEqual(candidates + pages);
    expect(countReads).toBe(candidates + pages);
  });
});
