import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { changeEvents } from "@/db/schema";
import { executeTool } from "@/features/chat/agent/toolExecutors";
import { countTokens } from "@/features/chat/contextBuilder";
import {
  getExternalWriteCursorForTest,
  pollExternalWritesForTest,
  processExternalEventsForTest,
  setProseProposalHandler,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import {
  drainProposedProse,
  resetAutoAcceptProseConsumerForTest,
  setupAutoAcceptProseConsumer,
} from "./autoAcceptFeed";
import { isAutoApplyUnapplied, setAutoApplyUnapplied } from "./autoAcceptGate";
import {
  _resetProseAdmissionForTests,
  captureProseOwner,
  getProseAdmission as admission,
} from "./proseAdmission";
import {
  type PendingProseProposal,
  type ProseWait,
  useProseStagingStore as store,
} from "./proseStagingStore";

const h = vi.hoisted(() => ({
  open: true,
  invoke: vi.fn(),
  blocked: vi.fn(),
  events: vi.fn(),
  enabled: vi.fn(),
  deferred: vi.fn(),
  apply: vi.fn(),
  all: vi.fn(),
  byId: vi.fn(),
}));
vi.mock("./proseAdmission", async (original) => ({
  ...(await original<typeof import("./proseAdmission")>()),
  get PROSE_ADMISSION_ENABLED() {
    return h.open;
  },
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: h.invoke,
}));
vi.mock("@/features/ai-policy/policyGuard", async (original) => ({
  ...(await original<typeof import("@/features/ai-policy/policyGuard")>()),
  blockIfPolicyOff: h.blocked,
}));
vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));
vi.mock("@/db/client", () => {
  const query = {
    from: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    then: (resolve: (rows: Change[]) => void) => h.events().then(resolve),
  };
  return { db: { select: () => query } };
});
vi.mock("./prose", async (original) => ({
  ...(await original<typeof import("./prose")>()),
  loadProposedProseById: h.byId,
  loadAllProposedProse: h.all,
  loadLatestProposedProse: async (scene: string) =>
    proposed()
      .reverse()
      .find((row) => row.sceneId === scene) ?? null,
}));
vi.mock("./autoAcceptGate", async (original) => ({
  ...(await original<typeof import("./autoAcceptGate")>()),
  isAutoAcceptEnabled: h.enabled,
}));
vi.mock("./proseDeferral", () => ({ isProseDeferred: h.deferred }));
vi.mock("./autoApplyProse", () => ({ autoApplyProseProposal: h.apply }));

type Change = typeof changeEvents.$inferSelect;
type Row = PendingProseProposal & { status: string };
const projectId = "project";
const rows = new Map<string, Row>();
let revision = 0;
let sceneId: string;
let stagingId: string;
let reply: () => Promise<void>;

function gate<T>(value: T) {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    async hold() {
      enter();
      await ready;
      return value;
    },
  };
}

function publish() {
  useProjectStore.setState({
    currentProjectId: projectId,
    projectPublication: { projectId, revision: ++revision },
  });
}

function add(overrides: Partial<PendingProseProposal> = {}) {
  const row: Row = {
    sceneId,
    stagingId,
    mode: "append",
    text: "text",
    sourceSurface: "mcp",
    sourceSessionId: "external",
    status: "proposed",
    ...overrides,
  };
  rows.set(row.stagingId, row);
  return row;
}
const proposed = () =>
  [...rows.values()].filter((r) => r.status === "proposed");
function event(row: Row, sequence = 1): Change {
  return {
    id: sequence,
    eventUid: row.stagingId,
    projectId,
    sessionId: row.sourceSessionId ?? "",
    sequence,
    domain: "prose",
    opType: "prose.propose",
    entityType: "prose_staging",
    entityId: row.stagingId,
    sceneId: row.sceneId,
    payload: "{}",
    timestamp: sequence,
    prevHash: "0",
    hash: "1",
  };
}
const notify = (...events: Change[]) =>
  processExternalEventsForTest(events, projectId);
const drain = () => drainProposedProse(projectId);
const create = () =>
  executeTool("propose_scene_body", "call", { sceneId, text: "text" });
const owner = () => captureProseOwner()!;
const marks = () => admission().decisionMarks(owner(), sceneId, stagingId);
const calls = () => h.apply.mock.calls.map(([row]) => row.stagingId);
function waits() {
  const result: ProseWait[] = [];
  admission().select((wait) => {
    result.push(wait);
    return false;
  });
  return result;
}
function checkWaits(...ids: string[]) {
  expect.soft(waits().map((w) => w.stagingId)).toEqual(ids);
  expect.soft(store.getState().pending).toBeNull();
  expect.soft(store.getState().queue).toEqual({});
}
function manual(...ids: string[]) {
  checkWaits(...ids);
  for (const wait of waits()) {
    expect(
      admission().decide(wait, {
        enabled: true,
        appliable: true,
        sourceAllowsAuto: true,
        stale: false,
        deferred: false,
      }),
    ).toBe("read");
  }
}

beforeEach(() => {
  _resetProseAdmissionForTests();
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  publish();
  sceneId = `scene-${revision}`;
  stagingId = `row-${revision}`;
  h.open = true;
  reply = async () => {};
  h.invoke.mockImplementation(async (command, { payload }) => {
    expect(command).toBe("agent_propose_scene_body");
    add({
      sceneId: payload.sceneId,
      text: payload.proposedContent,
      mode: payload.mode,
      sourceSurface: payload.sourceSurface,
      sourceSessionId: payload.sessionId,
    });
    await reply();
    return { sceneId: payload.sceneId, stagingId, status: "proposed" };
  });
  h.byId.mockImplementation(
    async (id, scope) =>
      proposed().find(
        (row) =>
          scope.projectId === projectId &&
          row.sceneId === scope.sceneId &&
          row.stagingId === id,
      ) ?? null,
  );
  h.all.mockImplementation(async () => proposed());
  h.enabled.mockResolvedValue(true);
  h.deferred.mockResolvedValue(false);
  h.apply.mockImplementation(async (row: Row) => {
    row.status = "accepted";
    return { applied: true };
  });
  setupAutoAcceptProseConsumer();
});

afterEach(() => {
  stopExternalWriteFeed();
  setProseProposalHandler(null);
  resetAutoAcceptProseConsumerForTest();
  for (const id of rows.keys()) setAutoApplyUnapplied(id, false);
  rows.clear();
  store.setState(store.getInitialState(), true);
  useTreeStore.setState({ nodes: [] });
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("作成の応答を行の待ちへ一度だけ渡す", async () => {
  const result = await create();
  const content = { stagingId, sceneId, status: "proposed" };
  expect(result).toEqual({
    toolCallId: "call",
    name: "propose_scene_body",
    content,
    summary:
      "Proposed body prose for scene (append); awaiting user accept/reject",
    tokensUsed: countTokens(JSON.stringify(content)),
  });
  expect(h.invoke).toHaveBeenCalledOnce();
  expect(admission().unresolvedCreations()).toBe(0);
  manual(stagingId);
});

it("作成の応答は受付の処理と独立に返す", async () => {
  vi.spyOn(admission(), "completeCreation").mockImplementationOnce(() => {
    throw new Error("admission");
  });
  const result = await create();
  expect(result.error).toBeUndefined();
  expect(result.content).toEqual({ stagingId, sceneId, status: "proposed" });
  expect(h.invoke).toHaveBeenCalledOnce();
  checkWaits();
});

it.each(["一括", "通知"])(
  "応答の無い作成の行を、後の%sで行の待ちに合流する",
  async (kind) => {
    reply = async () => {
      throw new Error("reply");
    };
    expect((await create()).error).toBe("reply");
    expect(h.invoke).toHaveBeenCalledOnce();
    const row = rows.get(stagingId)!;
    expect(row.sourceSessionId).toBeTruthy();
    expect(admission().unresolvedCreations()).toBe(0);
    expect(
      admission().sourceAllowsAuto(owner(), sceneId, {
        ...row,
        sourceSurface: "mcp",
      }),
    ).toBe(false);
    await (kind === "一括" ? drain() : notify(event(row)));
    expect.soft(calls()).toEqual([]);
    expect.soft(row.status).toBe("proposed");
    manual(stagingId);
  },
);

it.each(["一括", "通知"])(
  "作成の応答より先に%sが行を読んでも、同じ待ちに合流する",
  async (kind) => {
    const response = gate(undefined);
    reply = response.hold;
    const tool = create();
    await response.entered;
    expect(admission().unresolvedCreations()).toBe(1);
    await (kind === "一括" ? drain() : notify(event(rows.get(stagingId)!)));
    const first = waits();
    response.release();
    expect((await tool).error).toBeUndefined();
    expect.soft(calls()).toEqual([]);
    expect.soft(waits()).toEqual(first);
    expect(admission().unresolvedCreations()).toBe(0);
    manual(stagingId);
  },
);

it.each(["方針", "ファイル連携"])(
  "作成の送信前の拒否では待ちも未決も作らない（%s）",
  async (kind) => {
    if (kind === "方針") h.blocked.mockReturnValue(true);
    else
      useTreeStore.setState({
        nodes: [makeNodeData({ id: sceneId, sourceUri: "file:///scene" })],
      });
    expect((await create()).error).toBeDefined();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(admission().unresolvedCreations()).toBe(0);
    checkWaits();
  },
);

it("別の場面の外部ツールの行は、自動の条件を満たせば一度適用する", async () => {
  reply = async () => {
    throw new Error("reply");
  };
  await create();
  const row = add({
    sceneId: `${sceneId}-other`,
    stagingId: `${stagingId}-other`,
    sourceSessionId: rows.get(stagingId)!.sourceSessionId,
  });
  await notify(event(row));
  expect(calls()).toEqual([row.stagingId]);
  checkWaits();
});

it("通知の行と、先に受けた別の行を、それぞれの待ちに置く", async () => {
  await create();
  const next = add({ stagingId: `${stagingId}-next`, mode: "insert" });
  await notify(event(next));
  expect(calls()).toEqual([]);
  manual(stagingId, next.stagingId);
});

it.each(["未登録", "false", "例外"])(
  "担当が%sなら通知の行を待ちに置く",
  async (kind) => {
    const handler = vi.fn(async () => {
      if (kind === "例外") throw new Error("handler");
      return false;
    });
    setProseProposalHandler(kind === "未登録" ? null : handler);
    await notify(event(add()));
    expect(handler).toHaveBeenCalledTimes(kind === "未登録" ? 0 : 1);
    manual(stagingId);
  },
);

it.each([
  ["空", "", "external", "external"],
  ["未知", "unknown", "external", "external"],
  ["mcp で session なし", "mcp", null, ""],
  ["mcp で通知の session と不一致", "mcp", "external", "other"],
  ["in-app-agent で session が一致", "in-app-agent", "local", "local"],
  ["mcp で session が一致", "mcp", "external", "external"],
] as const)(
  "出所の条件で行の扱いを分ける（%s）",
  async (kind, sourceSurface, sourceSessionId, sessionId) => {
    const row = add({ sourceSurface, sourceSessionId });
    await notify({ ...event(row), sessionId });
    if (kind === "mcp で session が一致") {
      expect(calls()).toEqual([stagingId]);
      checkWaits();
    } else {
      expect.soft(h.deferred).not.toHaveBeenCalled();
      expect.soft(calls()).toEqual([]);
      manual(stagingId);
    }
  },
);

it("設定の確認中に入力があった行を待ちに置く", async () => {
  const setting = gate(true);
  h.enabled.mockImplementationOnce(setting.hold);
  const delivery = notify(event(add()));
  await setting.entered;
  admission().setSceneInputActive(owner(), sceneId, true);
  admission().setSceneInputActive(owner(), sceneId, false);
  setting.release();
  await delivery;
  expect.soft(calls()).toEqual([]);
  expect.soft(marks().inputSinceAdmission).toBe(true);
  manual(stagingId);
});

it.each(["例外", "anchor-not-found", "stale-base-version"])(
  "未適用の印を同じ公開回の間は保つ（%s）",
  async (reason) => {
    const row = add();
    if (reason === "例外") h.apply.mockRejectedValueOnce(new Error("apply"));
    else h.apply.mockResolvedValueOnce({ applied: false, reason });
    await drain();
    expect.soft(marks().unapplied).toBe(true);
    await drain();
    await notify(event(row));
    expect.soft(calls()).toEqual([stagingId]);
    expect.soft(marks().unapplied).toBe(true);
    expect.soft(isAutoApplyUnapplied(stagingId)).toBe(false);
    manual(stagingId);
  },
);

it("公開し直した後の一括では、印のない行として扱う", async () => {
  add();
  h.apply.mockRejectedValueOnce(new Error("apply"));
  await drain();
  expect.soft(marks().unapplied).toBe(true);
  publish();
  await drain();
  expect(calls()).toEqual([stagingId, stagingId]);
  expect(marks().unapplied).toBe(false);
  checkWaits();
});

it("公開し直した後の試行は前の試行の決着と独立に扱う", async () => {
  const row = add();
  const old = gate({ applied: false, reason: "authority-changed" });
  const current = gate({ applied: true });
  h.apply.mockImplementationOnce(old.hold).mockImplementationOnce(current.hold);
  const first = drain();
  await old.entered;
  publish();
  const second = drain();
  await Promise.race([current.entered, second]);
  old.release();
  await first;
  expect(calls()).toHaveLength(2);
  await notify(event(row));
  expect.soft(calls()).toHaveLength(2);
  current.release();
  await second;
  expect(calls()).toHaveLength(2);
  checkWaits();
});

it.each(["一括", "通知"])(
  "同じ行を一括と通知が同時に受けても、適用は一度（%sが先）",
  async (kind) => {
    const row = add();
    const first = gate(false);
    const second = gate(false);
    const applying = gate({ applied: true });
    h.deferred
      .mockImplementationOnce(first.hold)
      .mockImplementationOnce(second.hold);
    h.apply.mockImplementationOnce(applying.hold);
    const live = () => notify(event(row));
    const a = kind === "一括" ? drain() : live();
    await first.entered;
    const b = kind === "一括" ? live() : drain();
    await second.entered;
    first.release();
    await applying.entered;
    second.release();
    await b;
    applying.release();
    await a;
    expect(calls()).toEqual([stagingId]);
    checkWaits();
  },
);

it("一括の先頭を処理中に通知で適用した次の行は、一度だけ扱う", async () => {
  add();
  const next = add({ stagingId: `${stagingId}-next` });
  const first = gate({ applied: true });
  h.apply.mockImplementationOnce(first.hold);
  const backlog = drain();
  await first.entered;
  await notify(event(next));
  expect(calls()).toEqual([stagingId, next.stagingId]);
  first.release();
  await backlog;
  expect(calls()).toEqual([stagingId, next.stagingId]);
  checkWaits();
});

it.each(["確認", "取引"])(
  "延期の印がある行には未適用の印を付けない（%s）",
  async (kind) => {
    const row = add();
    h.deferred.mockResolvedValue(true);
    if (kind === "取引") {
      h.deferred.mockResolvedValueOnce(false);
      h.apply.mockResolvedValueOnce({ applied: false, reason: "deferred" });
    }
    await notify(event(row));
    const first = waits();
    await drain();
    expect(calls()).toHaveLength(kind === "確認" ? 0 : 1);
    expect(marks().unapplied).toBe(false);
    expect(waits()).toEqual(first);
    checkWaits(stagingId);
  },
);

it("延期の確認が例外なら判定前で待つ", async () => {
  const decide = vi.spyOn(admission(), "decide");
  const claim = vi.spyOn(admission(), "claimAuto");
  h.deferred.mockRejectedValueOnce(new Error("read"));
  await notify(event(add()));
  expect(decide).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
  expect(calls()).toEqual([]);
  expect(marks().unapplied).toBe(false);
  checkWaits(stagingId);
});

it.each(["authority-changed", "already-finalized"])(
  "試行の解放と確定を区別する（%s）",
  async (reason) => {
    const settle = vi.spyOn(admission(), "settleAuto");
    h.apply.mockResolvedValueOnce({ applied: false, reason });
    await notify(event(add()));
    const released = reason === "authority-changed";
    expect(settle.mock.calls.map(([, outcome]) => outcome)).toEqual([
      released ? "released" : "finished",
    ]);
    checkWaits(...(released ? [stagingId] : []));
    expect(marks().unapplied).toBe(false);
  },
);

it.each(["未公開", "別作品"])(
  "受付の所属が%sなら行を受け取らない",
  async (kind) => {
    if (kind === "未公開") setCurrentWorkspaceIdentity(null);
    else
      useProjectStore.setState({
        currentProjectId: "other",
        projectPublication: { projectId: "other", revision: ++revision },
      });
    const admit = vi.spyOn(admission(), "admit");
    await notify(event(add()));
    await drain();
    expect(admit).not.toHaveBeenCalled();
    expect(h.enabled).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
    checkWaits();
  },
);

it.each(["通知", "一括"])(
  "受付の所属は最初の読取の前に決まる（%s）",
  async (kind) => {
    const change = event(add());
    const fetch = gate<Change[]>([]);
    const setting = gate(true);
    await notify();
    h.events.mockImplementationOnce(fetch.hold).mockResolvedValue([change]);
    h.enabled.mockImplementationOnce(
      kind === "一括" ? setting.hold : async () => true,
    );
    const delivery = kind === "通知" ? pollExternalWritesForTest() : drain();
    const first = kind === "通知" ? fetch : setting;
    await first.entered;
    publish();
    first.release();
    await delivery;
    if (kind === "通知") {
      expect(h.events).toHaveBeenCalledTimes(3);
      expect(getExternalWriteCursorForTest()).toBe(change.sequence);
    }
    expect(calls()).toEqual([]);
    checkWaits();
  },
);

it("切替点が閉じている間は、受付を使わない", async () => {
  h.open = false;
  const begin = vi.spyOn(admission(), "beginCreation");
  const read = vi.spyOn(admission(), "beginRead");
  const admit = vi.spyOn(admission(), "admit");
  await create();
  const next = add({ stagingId: `${stagingId}-next`, mode: "insert" });
  await notify(event(next));
  await drain();
  expect(begin).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  expect(waits()).toEqual([]);
  expect(calls()).toEqual([stagingId]);
  expect(store.getState().pending).toBeNull();
  expect(store.getState().queue[sceneId].map((row) => row.stagingId)).toEqual([
    stagingId,
    next.stagingId,
  ]);
});

it("同じ場面の続く通知を、行ごとに扱う", async () => {
  const first = event(add());
  const next = add({ stagingId: `${stagingId}-next`, mode: "insert" });
  await notify(first, event(next, 2));
  expect(calls()).toEqual([stagingId]);
  manual(next.stagingId);
});

it("手動に決まった行は、設定が変わっても同じ公開回では手動のまま", async () => {
  h.enabled.mockResolvedValueOnce(false);
  await notify(event(add()));
  await drain();
  expect.soft(calls()).toEqual([]);
  manual(stagingId);
});
