// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  processExternalEventsForTest,
  setProseProposalHandler,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import {
  drainProposedProse,
  resetAutoAcceptProseConsumerForTest,
  setupAutoAcceptProseConsumer,
} from "./autoAcceptFeed";
import { isAutoApplyUnapplied, setAutoApplyUnapplied } from "./autoAcceptGate";
import { useProseStagingStore as store } from "./proseStagingStore";

const h = vi.hoisted(() => ({
  enabled: true,
  apply: vi.fn(),
  deferred: vi.fn(),
  backlog: vi.fn(),
}));
vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ getBoolean: () => h.enabled }) },
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ aiPolicy: "" }),
}));
vi.mock("@/features/ai-policy/parse", async (original) => ({
  ...(await original<typeof import("@/features/ai-policy/parse")>()),
  isBodyWriteDisabled: () => false,
}));
vi.mock("./autoApplyProse", () => ({ autoApplyProseProposal: h.apply }));
vi.mock("./proseDeferral", () => ({ isProseDeferred: h.deferred }));
vi.mock("./prose", () => ({
  loadProposedProseById: async (id: string) => row(id),
  loadAllProposedProse: h.backlog,
}));

const row = (stagingId: string, sceneId = "a") => ({
  sceneId,
  stagingId,
  mode: "append",
  text: stagingId,
});
const state = store.getState;
const queue = (scene = "a") =>
  (state().queue?.[scene] ?? []).map((p) => p.stagingId);
const deliver = (...ids: string[]) =>
  processExternalEventsForTest(
    ids.map((entityId, id) => ({
      id,
      eventUid: entityId,
      projectId: "project",
      sceneId: "a",
      domain: "prose",
      opType: "prose.propose",
      entityType: "prose_staging",
      entityId,
      payload: "{}",
      sessionId: "external",
      sequence: id,
      timestamp: id,
      prevHash: "0",
      hash: "1",
    })),
    "project",
  );

beforeEach(() => {
  h.enabled = true;
  h.deferred.mockReset().mockResolvedValue(false);
  h.apply
    .mockReset()
    .mockResolvedValue({ applied: false, reason: "stale-base-version" });
  h.backlog.mockReset();
  setupAutoAcceptProseConsumer();
});

afterEach(() => {
  stopExternalWriteFeed();
  setProseProposalHandler(null);
  resetAutoAcceptProseConsumerForTest();
  store.setState(store.getInitialState(), true);
  for (const id of ["one", "two", "three"]) setAutoApplyUnapplied(id, false);
});

it("自動適用の結果が不明なら未適用の印だけを残す", async () => {
  h.apply.mockRejectedValueOnce(new Error("apply"));
  await deliver("one");
  expect(isAutoApplyUnapplied("one")).toBe(true);
  expect(state().pending).toBeNull();
  expect(queue()).toEqual([]);
});

it("延期の確認ができなければ適用も表示もしない", async () => {
  h.deferred.mockRejectedValueOnce(new Error("read"));
  await deliver("one");
  expect(h.deferred).toHaveBeenCalledOnce();
  expect(h.apply).not.toHaveBeenCalled();
  expect(state().pending).toBeNull();
  expect(queue()).toEqual([]);
});

it("自動適用がオフなら確認の列に届いた順で入る", async () => {
  h.enabled = false;
  await deliver("one", "two");
  expect(h.apply).not.toHaveBeenCalled();
  expect(state().pending).toBeNull();
  expect(queue()).toEqual(["one", "two"]);
});

it("作品を開いた時の未適用の提案は場面ごとに古い順で待つ", async () => {
  h.backlog.mockResolvedValue([row("one"), row("two", "b"), row("three")]);
  await drainProposedProse("project");
  expect(h.apply).toHaveBeenCalledTimes(3);
  expect(state().pending).toBeNull();
  expect(queue()).toEqual(["one", "three"]);
  expect(queue("b")).toEqual(["two"]);
});
