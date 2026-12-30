import { beforeEach, describe, expect, it, vi } from "vitest";

const loadAgentToolsSnapshot = vi.hoisted(() => vi.fn());
const prepareChatContext = vi.hoisted(() => vi.fn());

vi.mock("@/features/chat/agent/toolCatalog", () => ({
  loadAgentToolsSnapshot,
}));
vi.mock("./chatContextPreparation", () => ({
  isChatContextPreparationAuthorityCurrent: () => true,
  prepareChatContext,
}));

import { createChatContextStoreActions } from "./chatContextStoreActions";

const prepared = {
  totalTokens: 1,
  layers: [],
  contextPlan: null,
  prompt: "prompt",
  detectedEntries: [],
  alwaysEntries: [],
  scopeAnchor: null,
  projectOutline: undefined,
  chapterOutlines: [],
  recalledMessages: [],
  stableContextIds: [],
  privacy: "private",
  authority: {},
};

function createActions() {
  const state = {
    messages: [],
    sessions: [],
    agentMode: true,
    ragEnabled: false,
    sessionAgentToolsSnapshot: null,
  };
  return createChatContextStoreActions({
    set: vi.fn(),
    get: () => state,
    recallPromoteTracker: {} as never,
    scheduleInputPinnedRefresh: vi.fn(),
  } as never);
}

describe("chatContextStoreActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareChatContext.mockResolvedValue(prepared);
  });

  it("does not reject a non-strict live refresh when loading agent tools fails", async () => {
    loadAgentToolsSnapshot.mockRejectedValue(new Error("tools unavailable"));

    await expect(
      createActions().refreshContextLayers({ purpose: "live" }),
    ).resolves.toBeNull();
  });

  it("continues a live refresh when loading agent tools succeeds", async () => {
    loadAgentToolsSnapshot.mockResolvedValue([]);

    await expect(
      createActions().refreshContextLayers({ purpose: "live" }),
    ).resolves.toMatchObject({
      prompt: "prompt",
    });
  });
});
