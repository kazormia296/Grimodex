import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

// update_foreshadow の返事を、実物の agent-write（foreshadow.ts）を通して見る。
// 差し替えるのは Tauri の invoke・読み直し（getForeshadow）・store と、道具の周辺の重い依存だけ。
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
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

vi.mock("@/db/client", () => ({ db: {} }));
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
  h.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "agent_foreshadow_update") return writeResult;
    throw new Error(`unexpected invoke: ${command}`);
  });
  h.getForeshadow
    .mockReset()
    .mockImplementation(
      async (id: string) => h.items.find((item) => item.id === id) ?? null,
    );
  h.load.mockReset().mockResolvedValue(undefined);
  h.items = [{ ...storedRow }];
  h.projectId = "p1";
  setCurrentWorkspaceIdentity({ path: WORKSPACE_PATH, openRevision: 1 });
});

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
});

describe("update_foreshadow の返事", () => {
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
