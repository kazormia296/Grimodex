import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import i18next from "@/lib/i18n";

// update_foreshadow の返事を、実物の agent-write（foreshadow.ts）を通して見る。
// 差し替えるのは Tauri の invoke・読み直し（getForeshadow）・store と、道具の周辺の重い依存だけ。
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  placement: vi.fn(),
  getForeshadow: vi.fn(),
  items: [] as Array<Record<string, unknown>>,
  load: vi.fn(),
  projectId: "p1",
}));

vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));

vi.mock("@/features/ai-policy/policyGuard", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/ai-policy/policyGuard")
  >()),
  blockIfPolicyOff: () => false,
  aiPolicyStopText: () => null,
  cachedAiPolicyWriteFailure: () => null,
}));

vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "sess-1",
}));

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => h.projectId,
}));

vi.mock("@/features/foreshadow/api", () => ({
  getForeshadow: h.getForeshadow,
  readOpenForeshadowWire: vi.fn(),
  readForeshadowListWithLabelsWire: vi.fn(),
}));

vi.mock("@/features/foreshadow/foreshadowStore", () => ({
  reloadForeshadowsAfterCommit: vi.fn().mockResolvedValue(undefined),
  foreshadowReplayVersions: () => undefined,
  useForeshadowStore: {
    getState: () => ({ load: h.load, items: h.items }),
  },
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ projectId: h.projectId }) },
}));

vi.mock("@/db/client", async () => {
  const { createCoreReadDb } =
    await import("@/../electron/shared/readDomain/core/readDb");
  return { db: createCoreReadDb(h.placement) };
});
vi.mock("@/features/tree/api", () => ({ loadSceneContent: vi.fn() }));
vi.mock("@/features/codex/prosemirrorTextExtractor", () => ({
  extractPlainText: vi.fn(),
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () => [],
  listDetailOverridesByPhaseIds: async () => [],
}));
vi.mock("../contextBuilder", () => ({
  ensureTokenizer: async () => {},
  countTokens: (s: string) => (s ? s.length : 0),
}));
vi.mock("./settingProposalTools", () => ({
  proposeSettingChangeTool: vi.fn(),
}));
vi.mock("@/features/agent-writes/codex", () => ({
  agentCreateCodexEntry: vi.fn(),
  agentUpdateCodexEntry: vi.fn(),
}));
vi.mock("@/features/agent-writes/snippet", () => ({
  agentCreateSnippet: vi.fn(),
}));
vi.mock("@/features/agent-writes/prose", () => ({
  agentProposeSceneBody: vi.fn(),
}));
vi.mock("@/features/agent-writes/event", () => ({
  agentCreateEvent: vi.fn(),
  agentUpdateEvent: vi.fn(),
  agentDeleteEvent: vi.fn(),
  agentSetEventParticipants: vi.fn(),
  agentLinkSceneEvent: vi.fn(),
  agentUnlinkSceneEvent: vi.fn(),
  agentAddEventRelation: vi.fn(),
  agentRemoveEventRelation: vi.fn(),
}));

import { executeTool } from "./toolExecutors";

const WORKSPACE_PATH = "/workspace/foreshadow-update-reply";
const mainGrant = {
  capability: "main-capability",
  chatMessageId: "assistant-1",
  executionId: "execution-1",
  mainOwnedProvenanceId: "provenance-1",
};

const storedRow = {
  id: "f1",
  projectId: "p1",
  title: "刻印の謎",
  intent: null,
  notes: null,
  payoffConfirmed: false,
  abandoned: false,
  secret: false,
  loadBearing: null,
  version: 1,
};

const writeResult = {
  entityId: "f1",
  version: 2,
  changeEventUid: "uid-2",
  undoJournalId: "j2",
};

beforeEach(() => {
  h.invoke
    .mockReset()
    .mockImplementation(async (command: string, { payload }) => {
      if (command !== "agent_foreshadow_update")
        throw new Error(`unexpected invoke: ${command}`);
      if (payload.foreshadowId !== "f1")
        throw new Error("foreshadow not found in project");
      if (payload.baseVersion !== storedRow.version)
        throw new Error("FORESHADOW_VERSION_MISMATCH: 1");
      h.items[0] = {
        ...storedRow,
        payoffConfirmed: payload.payoffConfirmed,
        version: 2,
      };
      return writeResult;
    });
  h.getForeshadow
    .mockReset()
    .mockImplementation(
      async (id: string) => h.items.find((item) => item.id === id) ?? null,
    );
  h.load.mockReset().mockResolvedValue(undefined);
  h.placement
    .mockReset()
    .mockResolvedValue({ rows: [["f1", 0, "p1", null, "note", "suppress"]] });
  h.items = [{ ...storedRow }];
  h.projectId = "p1";
  setCurrentWorkspaceIdentity({ path: WORKSPACE_PATH, openRevision: 1 });
});

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
});

describe("update_foreshadow の返事", () => {
  function update(id: string, baseVersion: number) {
    return executeTool(
      "update_foreshadow",
      "call",
      { id, baseVersion, payoffConfirmed: true },
      mainGrant,
    );
  }

  it("除外は版にかかわらず未発見と同じ返答で書き込まない", async () => {
    h.placement.mockImplementation(async (_sql, [projectId, id]) => ({
      rows: id === "f1" ? [[id, 0, projectId, null, "note", "hidden"]] : [],
    }));
    const missing = await update("missing", 1);
    expect(missing).toStrictEqual({
      toolCallId: "call",
      name: "update_foreshadow",
      content: null,
      error: "foreshadow not found in project",
      summary: "foreshadow not found in project",
      tokensUsed: 0,
    });
    for (const version of [1, 0]) {
      expect.soft(await update("f1", version)).toStrictEqual(missing);
    }
    expect.soft(h.items).toStrictEqual([storedRow]);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.getForeshadow).not.toHaveBeenCalled();
  });

  it("事前確認後に書込みで断られた時も未発見と同じ返事になる", async () => {
    h.placement.mockResolvedValueOnce({ rows: [] });
    const missing = await update("missing", 1);
    h.invoke.mockRejectedValueOnce(
      new Error("foreshadow not found in project"),
    );
    expect(await update("f1", 1)).toStrictEqual(missing);
    expect(h.invoke).toHaveBeenCalledOnce();
    expect(h.getForeshadow).not.toHaveBeenCalled();
  });

  it("再送も除外を確かめ、見えなくなったら再び書込みを呼ばない", async () => {
    const first = await update("f1", 1);
    expect(await update("f1", 1)).toStrictEqual(first);
    expect(h.invoke.mock.calls[1]![1].payload.requestId).toBe(
      h.invoke.mock.calls[0]![1].payload.requestId,
    );
    h.placement.mockResolvedValue({
      rows: [["f1", 0, "p1", null, "note", "hidden"]],
    });
    expect((await update("f1", 1)).error).toBe(
      "foreshadow not found in project",
    );
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it("更新前の読みの失敗では ID と原因に依存しない文で止まる", async () => {
    const message = i18next.t("aiVisibility.unconfirmed");
    expect(message).toBeTruthy();
    for (const id of ["f1", "another"]) {
      h.placement.mockRejectedValueOnce(new Error(`private: ${id}`));
      expect.soft(await update(id, 1)).toMatchObject({
        content: null,
        error: message,
        summary: message,
      });
    }
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.getForeshadow).not.toHaveBeenCalled();
  });

  it("確定後の可視性の読みの失敗では入力の欄だけを返す", async () => {
    h.placement
      .mockResolvedValueOnce({ rows: [["f1", null, null, null, null, null]] })
      .mockRejectedValueOnce(new Error("private"));
    const result = await update("f1", 1);
    expect(result.error).toBeUndefined();
    expect(result.content).toStrictEqual({ id: "f1", payoffConfirmed: true });
    expect(h.invoke).toHaveBeenCalledOnce();
  });

  it("手動のみのノートの伏線は更新でき、読み直した題は返さない", async () => {
    const result = await update("f1", 1);
    expect(h.invoke).toHaveBeenCalledOnce();
    expect(h.items[0]).toMatchObject({ payoffConfirmed: true, version: 2 });
    expect(result.content).toStrictEqual({
      id: "f1",
      payoffConfirmed: true,
      abandoned: false,
    });
    expect(result.summary).toBe("Updated foreshadow 'f1'");
  });

  it("更新後の読み直し中に除外されたら、確定 ID と入力した欄だけを返す", async () => {
    h.load.mockImplementationOnce(async () => {
      h.placement.mockResolvedValue({
        rows: [["f1", 0, "p1", null, "note", "hidden"]],
      });
    });
    const result = await update("f1", 1);
    expect(result.content).toStrictEqual({ id: "f1", payoffConfirmed: true });
    expect(result.summary).toBe("Updated foreshadow 'f1'");
  });

  const ownerChanges: Array<[string, () => void]> = [
    ["作品", () => void (h.projectId = "p2")],
    [
      "作業場の開き直し",
      () =>
        setCurrentWorkspaceIdentity({ path: WORKSPACE_PATH, openRevision: 2 }),
    ],
  ];

  it.each(ownerChanges)(
    "更新前の照合の間に変わったら書き込まない：%s",
    async (_name, change) => {
      const placement = await h.placement();
      h.placement.mockClear().mockImplementationOnce(async () => {
        change();
        return placement;
      });
      const result = await update("f1", 1);
      expect(h.placement).toHaveBeenCalledOnce();
      expect(result.error).toBe("foreshadow not found in project");
      expect(result.content).toBeNull();
      expect(h.invoke).not.toHaveBeenCalled();
      expect(h.items).toStrictEqual([storedRow]);
    },
  );

  it.each(ownerChanges)(
    "更新後の照合の間に変わったら、確定 ID と入力した欄だけを返す：%s",
    async (_name, change) => {
      const placement = await h.placement();
      h.placement
        .mockClear()
        .mockResolvedValueOnce(placement)
        .mockImplementationOnce(async () => {
          change();
          return placement;
        });
      const result = await update("f1", 1);
      expect(h.placement).toHaveBeenCalledTimes(2);
      expect(h.invoke).toHaveBeenCalledOnce();
      expect(result.content).toStrictEqual({ id: "f1", payoffConfirmed: true });
    },
  );

  it("題の入力が無く読みが失敗しても、返事は入力と確定した ID だけで成功の形になる", async () => {
    h.getForeshadow.mockRejectedValueOnce(new Error("read failed"));

    const result = await executeTool(
      "update_foreshadow",
      "call-foreshadow-reply",
      { id: "f1", baseVersion: 1, payoffConfirmed: false },
      mainGrant,
    );

    expect(h.invoke.mock.calls.map(([command]) => command)).toEqual([
      "agent_foreshadow_update",
    ]);
    expect(h.getForeshadow).toHaveBeenCalledExactlyOnceWith("f1");
    expect(result).toStrictEqual({
      toolCallId: "call-foreshadow-reply",
      name: "update_foreshadow",
      content: { id: "f1", payoffConfirmed: false },
      summary: "Updated foreshadow 'f1'",
      tokensUsed: JSON.stringify({ id: "f1", payoffConfirmed: false }).length,
    });
  });
});
