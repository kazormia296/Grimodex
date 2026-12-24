import { beforeEach, expect, it, vi } from "vitest";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { usePhaseStore } from "@/features/codex/phaseStore";
import * as index from "../context/sources/codexContextIndex";
import {
  resolveHiddenEntryIds,
  resolveRelationPathTemporalInput,
} from "./resolveHiddenEntryIds";

const db = vi.hoisted(() => ({
  entries: vi.fn(),
  phases: vi.fn(),
  chat: { chatScope: "project", activeSceneId: "scene-1" },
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

beforeEach(() => {
  db.entries.mockClear();
  db.phases.mockClear();
  db.chat.chatScope = "project";
  db.chat.activeSceneId = "3";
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

it("時期の設定で除外になる id を返す", async () => {
  const resolve = vi.spyOn(index, "resolveCodexContextRows").mockReturnValue({
    resolvedById: new Map([
      ["candidate", { contextMode: "hidden", appliedPhaseIds: ["phase"] }],
    ]),
    phasesByEntry: new Map(),
  } as ReturnType<typeof index.resolveCodexContextRows>);
  db.phases.mockResolvedValue([
    {
      id: "phase",
      entryId: "candidate",
      anchorNodeId: "2",
      contextModeOverride: "hidden",
      summaryOverride: null,
      contentOverride: null,
    },
  ]);
  expect(await resolveHiddenEntryIds("project", ["candidate"])).toEqual(
    new Set(["candidate"]),
  );
  expect(resolve).toHaveBeenCalledWith(
    expect.any(Array),
    expect.any(Array),
    { kind: "scene", sceneId: "3" },
    expect.objectContaining({ resolutionMode: "reading" }),
  );
});

it("codex の会話は最新の時期で解く", () => {
  db.chat.chatScope = "codex";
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

it("渡した id の外は読まない", async () => {
  await resolveHiddenEntryIds("project", ["candidate"]);
  expect(db.entries).toHaveBeenCalledWith("project", ["candidate"]);
  expect(db.phases).toHaveBeenCalledWith(["candidate"]);
});
