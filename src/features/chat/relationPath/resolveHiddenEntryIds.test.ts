import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { usePhaseStore } from "@/features/codex/phaseStore";
import {
  beginPhaseExclusion,
  clearPhaseUnverified,
  markPhaseUnverified,
} from "@/features/codex/phaseExclusion";
import {
  beginEntryExclusion,
  markEntryUnverified,
  clearEntryUnverified,
} from "@/features/codex/entryExclusion";
import * as index from "../context/sources/codexContextIndex";
import {
  resolveConnectionHiddenEntryIds,
  resolveConnectionsTemporalInput,
  resolveHiddenEntryIds,
  resolveRelationPathTemporalInput,
} from "./resolveHiddenEntryIds";

const db = vi.hoisted(() => ({
  entries: vi.fn(),
  phases: vi.fn(),
  chat: {
    chatScope: "project",
    activeSceneId: "scene-1" as string | null,
    scopeAnchorId: null as string | null,
    threadFocusOverride: null as null | { threadId: string; title: string },
  },
}));
vi.mock("@/features/codex/api", () => ({
  listCodexEntriesForContextByIds: db.entries,
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: db.phases,
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: { getState: () => db.chat },
}));

afterEach(() => {
  vi.restoreAllMocks();
  clearEntryUnverified("candidate");
  clearPhaseUnverified("phase");
});

beforeEach(() => {
  db.entries.mockClear();
  db.phases.mockClear();
  db.chat.chatScope = "project";
  db.chat.activeSceneId = "3";
  db.chat.threadFocusOverride = null;
  db.chat.scopeAnchorId = null;
  db.entries.mockImplementation(async (_projectId: string, ids: string[]) =>
    [
      { id: "shown", contextMode: "hidden" },
      { id: "candidate", contextMode: "mentioned" },
    ].filter(({ id }) => ids.includes(id)),
  );
  db.phases.mockResolvedValue([]);
  usePhaseStore.setState({
    resolutionMode: "reading",
    projectResolutionModeMissing: false,
    sceneTimeIndex: {
      ...usePhaseStore.getState().sceneTimeIndex,
      readingOrder: new Map([
        ["1", 0],
        ["2", 1],
        ["3", 2],
      ]),
    },
  });
});

it("項目の設定で除外の id を返す", async () => {
  expect(
    await resolveHiddenEntryIds("project", ["shown", "candidate"]),
  ).toEqual(new Set(["shown"]));
});

it("時期で除外が解除される項目は、解除の前の場面では除外", async () => {
  db.entries.mockResolvedValue([{ id: "candidate", contextMode: "hidden" }]);
  db.phases.mockResolvedValue([
    {
      id: "phase",
      entryId: "candidate",
      anchorNodeId: "2",
      contextModeOverride: "mentioned",
      summaryOverride: null,
      contentOverride: null,
    },
  ]);
  db.chat.activeSceneId = "1";
  expect(await resolveHiddenEntryIds("project", ["candidate"])).toEqual(
    new Set(["candidate"]),
  );
  db.chat.activeSceneId = "2";
  expect(await resolveHiddenEntryIds("project", ["candidate"])).toEqual(
    new Set(),
  );
});

it("connections は codex で最新、scene では scene、scene 無しでは base を使う", () => {
  db.chat.chatScope = "codex";
  db.chat.activeSceneId = "3";
  expect(resolveConnectionsTemporalInput().anchor).toEqual({ kind: "latest" });
  db.chat.chatScope = "project";
  expect(resolveConnectionsTemporalInput().anchor).toEqual({
    kind: "scene",
    sceneId: "3",
  });
  db.chat.activeSceneId = null;
  expect(resolveConnectionsTemporalInput().anchor).toEqual({ kind: "base" });
});

it("connections の時期で解いた除外を返す", async () => {
  db.entries.mockResolvedValue([{ id: "candidate", contextMode: "hidden" }]);
  db.phases.mockResolvedValue([
    {
      id: "phase",
      entryId: "candidate",
      anchorNodeId: "2",
      contextModeOverride: "mentioned",
      summaryOverride: null,
      contentOverride: null,
    },
  ]);
  db.chat.activeSceneId = "1";
  db.chat.chatScope = "project";
  expect(
    await resolveConnectionHiddenEntryIds("project", ["candidate"]),
  ).toEqual(new Set(["candidate"]));
  db.chat.activeSceneId = "2";
  expect(
    await resolveConnectionHiddenEntryIds("project", ["candidate"]),
  ).toEqual(new Set());
});

it("thread の指定がある時は codex でも最新の時期にしない", () => {
  db.chat.chatScope = "codex";
  db.chat.threadFocusOverride = { threadId: "thread-1", title: "thread" };
  expect(resolveRelationPathTemporalInput().anchor).toEqual({
    kind: "scene",
    sceneId: "3",
  });
});

it("codex の会話は最新の時期で解く", () => {
  db.chat.chatScope = "codex";
  db.chat.scopeAnchorId = "candidate";
  expect(resolveRelationPathTemporalInput()).toEqual({
    anchor: { kind: "latest" },
    temporalResolution: {
      sceneTimeIndex: usePhaseStore.getState().sceneTimeIndex,
      resolutionMode: readAiPhaseModeValue(usePhaseStore.getState()),
    },
  });
});

it("読めない時は例外を投げ、空の集合を返さない", async () => {
  const failure = new Error("read failed");
  db.entries.mockRejectedValueOnce(failure);
  await expect(resolveHiddenEntryIds("project", ["shown"])).rejects.toBe(
    failure,
  );
});

it("保存中の除外がある時は例外を投げる（項目と時期の両方）", async () => {
  const finishEntry = beginEntryExclusion("candidate");
  db.entries.mockResolvedValue([{ id: "candidate", contextMode: "mentioned" }]);
  await expect(
    resolveHiddenEntryIds("project", ["candidate"]),
  ).rejects.toThrow();
  finishEntry();

  db.phases.mockResolvedValue([{ id: "phase", entryId: "candidate" }]);
  const finishPhase = beginPhaseExclusion("phase");
  await expect(
    resolveHiddenEntryIds("project", ["candidate"]),
  ).rejects.toThrow();
  finishPhase();
});

it("未確認の除外がある時は例外を投げる", async () => {
  markEntryUnverified("candidate");
  await expect(
    resolveHiddenEntryIds("project", ["candidate"]),
  ).rejects.toThrow();
  clearEntryUnverified("candidate");
  db.phases.mockResolvedValue([{ id: "phase", entryId: "candidate" }]);
  markPhaseUnverified("phase");
  await expect(
    resolveHiddenEntryIds("project", ["candidate"]),
  ).rejects.toThrow();
});

it("読みの間に除外が変わったら例外を投げる", async () => {
  db.entries.mockImplementationOnce(async () => {
    const finish = beginEntryExclusion("candidate");
    finish();
    return [{ id: "candidate", contextMode: "mentioned" }];
  });
  await expect(
    resolveHiddenEntryIds("project", ["candidate"]),
  ).rejects.toThrow();
});

it("DB にない id は除外にする", async () => {
  db.entries.mockResolvedValue([]);
  expect(await resolveHiddenEntryIds("project", ["missing"])).toEqual(
    new Set(["missing"]),
  );
});

it("suppress は除外にしない", async () => {
  db.entries.mockResolvedValue([{ id: "candidate", contextMode: "suppress" }]);
  expect(await resolveHiddenEntryIds("project", ["candidate"])).toEqual(
    new Set(),
  );
});

it("時期の解き方が決まらない時は全部除外", async () => {
  const resolve = vi.spyOn(index, "resolveCodexContextRows").mockReturnValue({
    resolvedById: new Map(),
    phasesByEntry: new Map(),
  } as ReturnType<typeof index.resolveCodexContextRows>);
  expect(await resolveHiddenEntryIds("project", ["candidate"])).toEqual(
    new Set(["candidate"]),
  );
  expect(resolve).toHaveBeenCalled();
});

it("phases の読みが失敗したら例外", async () => {
  const failure = new Error("phase read failed");
  db.phases.mockRejectedValueOnce(failure);
  await expect(resolveHiddenEntryIds("project", ["candidate"])).rejects.toBe(
    failure,
  );
});

it("作品の切り替えが読みの間に起きたら例外を投げる", async () => {
  db.phases.mockImplementationOnce(async () => {
    usePhaseStore.setState(({ projectEpoch }) => ({
      projectEpoch: projectEpoch + 1,
    }));
    return [];
  });
  await expect(
    resolveHiddenEntryIds("project", ["candidate"]),
  ).rejects.toThrow();
});

it("渡した id の外は読まない", async () => {
  await resolveHiddenEntryIds("project", ["candidate"]);
  expect(db.entries).toHaveBeenCalledWith("project", ["candidate"]);
  expect(db.phases).toHaveBeenCalledWith(["candidate"]);
});
