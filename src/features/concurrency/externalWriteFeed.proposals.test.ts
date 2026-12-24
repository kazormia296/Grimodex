import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import type { changeEvents } from "@/db/schema";
import {
  loadLatestProposedProse,
  loadProposedProseById,
} from "@/features/agent-writes/prose";
import {
  type PendingProseProposal,
  useProseStagingStore,
} from "@/features/agent-writes/proseStagingStore";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import {
  getExternalWriteCursorForTest,
  pollExternalWritesForTest,
  processExternalEventsForTest,
  setProseProposalHandler,
  stopExternalWriteFeed,
} from "./externalWriteFeed";

type ChangeEvent = typeof changeEvents.$inferSelect;
const dbRows = vi.hoisted(() => [] as ChangeEvent[]);
vi.mock("@/db/client", () => {
  const query = {
    from: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    then: (resolve: (rows: ChangeEvent[]) => void) => resolve(dbRows),
  };
  return { db: { select: () => query } };
});
vi.mock("@/features/agent-writes/prose", () => ({
  loadProposedProseById: vi.fn(),
  loadLatestProposedProse: vi.fn(),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ reloadTreeOrThrow: vi.fn() }) },
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: { getState: () => ({ loadEntries: vi.fn() }) },
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: { getState: () => ({ loadEntries: vi.fn() }) },
}));
vi.mock("@/features/editor/editorSessionStore", () => ({
  useEditorSessionStore: { getState: () => ({ dirtyDocumentIds: new Set() }) },
}));

const projectId = "project";
const read = vi.mocked(loadProposedProseById);
type Handler = NonNullable<Parameters<typeof setProseProposalHandler>[0]>;
const handler = vi.fn<Handler>();
let sceneNumber = 0;

function proposals() {
  const sceneId = `scene-${++sceneNumber}`;
  const first: PendingProseProposal = {
    stagingId: `${sceneId}-a`,
    sceneId,
    mode: "append",
    text: "A",
  };
  const second = { ...first, stagingId: `${sceneId}-b`, text: "B" };
  const events: ChangeEvent[] = [first, second].map(({ stagingId }, index) => ({
    id: index + 1,
    eventUid: `event-${stagingId}`,
    projectId,
    sessionId: "external",
    sequence: index + 1,
    domain: "prose",
    opType: "prose.propose",
    entityType: "prose_staging",
    entityId: stagingId,
    sceneId,
    payload: "{}",
    timestamp: index + 1,
    prevHash: "0",
    hash: "1",
  }));
  read.mockImplementation(
    async (id) => [first, second].find((row) => row.stagingId === id) ?? null,
  );
  vi.mocked(loadLatestProposedProse).mockResolvedValue(second);
  return { first, second, events };
}

beforeEach(() => {
  registerExternalWriteProjectors({
    reloadForeshadows: async () => {},
    bumpChronicleRevision: () => {},
    reloadPlotThreads: async () => {},
    reloadLabels: async () => {},
    reloadProjects: async () => {},
  });
  handler.mockResolvedValue(true);
  setProseProposalHandler(handler);
});

afterEach(() => {
  stopExternalWriteFeed();
  setProseProposalHandler(null);
  vi.restoreAllMocks();
  useProseStagingStore.getState().clear();
  dbRows.length = 0;
  vi.resetAllMocks();
});

it("同じ場面の複数の通知を、通知の順に一行ずつ渡す", async () => {
  const { first, second, events } = proposals();
  await processExternalEventsForTest(events, projectId);

  const scope = { projectId, sceneId: first.sceneId };
  expect.soft(read.mock.calls).toEqual([
    [first.stagingId, scope],
    [second.stagingId, scope],
  ]);
  expect(handler.mock.calls.map(([row]) => row)).toEqual([first, second]);
});

it("通知の ID の行を渡し、場面の最新行は読まない", async () => {
  const { first, events } = proposals();
  await processExternalEventsForTest([events[0]], projectId);

  expect.soft(loadLatestProposedProse).not.toHaveBeenCalled();
  expect(handler.mock.calls.map(([row]) => row.stagingId)).toEqual([
    first.stagingId,
  ]);
});

it.each(["未登録", "false", "例外"])(
  "handler が%sなら確認待ちに渡す",
  async (mode) => {
    const { first, events } = proposals();
    if (mode === "未登録") setProseProposalHandler(null);
    if (mode === "false") handler.mockResolvedValue(false);
    if (mode === "例外") {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      handler.mockRejectedValue(new Error("handler"));
    }
    await processExternalEventsForTest([events[0]], projectId);

    expect(handler).toHaveBeenCalledTimes(mode === "未登録" ? 0 : 1);
    expect(useProseStagingStore.getState().queue[first.sceneId]).toEqual([
      first,
    ]);
  },
);

it("handler が受け持てば確認待ちに渡さない", async () => {
  const { first, events } = proposals();
  await processExternalEventsForTest([events[0]], projectId);

  expect(handler).toHaveBeenCalledTimes(1);
  expect(useProseStagingStore.getState().queue[first.sceneId]).toBeUndefined();
});

it.each([
  ["別の作品", { projectId: "other" }],
  ["別の entityType", { entityType: "scene" }],
  ["場面なし", { sceneId: null }],
  ["ID なし", { entityId: null }],
  ["別の opType", { opType: "prose.accept" }],
] as const)("%sの通知は読まない", async (_, change) => {
  const { events } = proposals();
  await processExternalEventsForTest([{ ...events[0], ...change }], projectId);

  expect(read).not.toHaveBeenCalled();
  expect(loadLatestProposedProse).not.toHaveBeenCalled();
  expect(handler).not.toHaveBeenCalled();
  expect(useProseStagingStore.getState().pending).toBeNull();
});

it.each(["行なし", "読取の失敗"])(
  "行が無い時と読取の失敗の時も、次の通知へ進む（%s）",
  async (mode) => {
    const { second, events } = proposals();
    if (mode === "行なし") read.mockResolvedValueOnce(null);
    else read.mockRejectedValueOnce(new Error("read"));
    await processExternalEventsForTest(events, projectId);

    expect(read).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls.map(([row]) => row)).toEqual([second]);
  },
);

it.each(["行の読取", "handler の応答"])(
  "%sの間に監視を止めたら、その後の受け渡しをしない",
  async (phase) => {
    const { first, events } = proposals();
    const enqueue = vi.spyOn(useProseStagingStore.getState(), "enqueueArrival");
    if (phase === "行の読取") {
      read.mockImplementationOnce(async () => {
        stopExternalWriteFeed();
        return first;
      });
    } else {
      handler.mockImplementationOnce(async () => {
        stopExternalWriteFeed();
        return false;
      });
    }
    await processExternalEventsForTest(events, projectId);

    expect(read.mock.calls).toEqual([
      [first.stagingId, { projectId, sceneId: first.sceneId }],
    ]);
    expect(handler.mock.calls.map(([row]) => row)).toEqual(
      phase === "行の読取" ? [] : [first],
    );
    expect(enqueue).not.toHaveBeenCalled();
  },
);

it("自分の session の通知は扱わない", async () => {
  const { events } = proposals();
  await processExternalEventsForTest([], projectId);
  dbRows.push({ ...events[0], sessionId: getRecorderSessionId() });
  await pollExternalWritesForTest();

  expect(getExternalWriteCursorForTest()).toBe(events[0].sequence);
  expect(read).not.toHaveBeenCalled();
  expect(loadLatestProposedProse).not.toHaveBeenCalled();
  expect(handler).not.toHaveBeenCalled();
});
