import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifiedRecall } from "@/features/chat/verifiedRecall";
import * as search from "@/features/semantic-search/api";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { ChatContextPreparationInput } from "./chatContextPreparation";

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

const context = {
  activeProjectId: "project",
  activeSceneId: "scene",
  chatScope: "scene" as const,
  scopeAnchorId: null,
  inputPinnedEntryIds: [],
  excludedAutoEntryIds: [],
  sessionStableCodexIds: [],
  sessionStableContextInitialized: false,
  includeBodies: true,
  includeMapBoard: false,
  mapBoardId: null,
};

function createActions(messages: ChatMessage[] = []) {
  const state = {
    ...context,
    messages,
    sessions: [],
    agentMode: true,
    ragEnabled: false,
    sessionAgentToolsSnapshot: null,
  };
  const actions = createChatContextStoreActions({
    set: vi.fn(),
    get: () => state,
    recallPromoteTracker: {} as never,
    scheduleInputPinnedRefresh: vi.fn(),
  } as never);
  Object.assign(state, actions);
  return actions;
}

describe("chatContextStoreActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prepareChatContext.mockResolvedValue(prepared);
  });

  afterEach(() => {
    setCurrentWorkspaceIdentity(null);
    vi.restoreAllMocks();
  });

  describe.each(["preview", "copy", "live", "send"] as const)(
    "%s",
    (purpose) => {
      it.each([true, false])(
        "準備開始時の作業場が一致する時だけ照合した想起を含む（一致: %s）",
        async (same) => {
          const actions = createActions();
          const workspaceIdentity = {
            workspaceKey: "/workspace",
            workspaceOpenRevision: 1,
          };
          setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
          const reopen = () =>
            setCurrentWorkspaceIdentity({
              path: "/workspace",
              openRevision: 2,
            });
          if (!same && purpose === "send") reopen();
          loadAgentToolsSnapshot.mockImplementation(async () => {
            if (!same) reopen();
            return [];
          });
          const verify = vi
            .spyOn(search, "verifySemanticRecall")
            .mockResolvedValue({
              sceneIds: [],
              messageIds: ["message"],
              repairSceneIds: [],
            });
          prepareChatContext.mockImplementationOnce(
            async (input: ChatContextPreparationInput) => {
              const recall = await verifiedRecall(
                input.projectId,
                input.workspaceIdentity,
                [],
                [
                  {
                    messageId: "message",
                    sessionId: "previous",
                    contentHash: "a".repeat(64),
                    role: "user",
                    label: "話者",
                    text: "過去の発言",
                    score: 1,
                  },
                ],
              );
              return {
                ...prepared,
                prompt: recall.chatRecall?.[0]?.text ?? "想起なし",
              };
            },
          );
          const prompt =
            purpose === "copy"
              ? await actions.buildPromptForCopy("続き")
              : purpose === "preview"
                ? (await actions.buildPreviewPrompt()).prompt
                : (
                    await actions.refreshContextLayers({
                      outgoingUserMessage: "続き",
                      ...(purpose === "send" && {
                        purpose,
                        preparationSeed: {
                          ...context,
                          projectId: "project",
                          effectiveSceneId: "scene",
                          threadFocus: null,
                          workspaceIdentity,
                        },
                      }),
                    })
                  )?.prompt;
          expect(prompt).toContain(same ? "過去の発言" : "想起なし");
          expect(prepareChatContext.mock.calls[0][0]).toMatchObject({
            purpose,
            workspaceIdentity,
          });
          expect(verify).toHaveBeenCalledTimes(same ? 1 : 0);
        },
      );
    },
  );

  it.each(["preview", "copy", "live"] as const)(
    "%s の材料も、送信と同じく要約の印を最新の 1 つにする",
    async (purpose) => {
      loadAgentToolsSnapshot.mockResolvedValue([]);
      const marker = (id: string): ChatMessage => ({
        id: `summary-${id}`,
        sessionId: "session",
        role: "assistant",
        content: `<!-- gen=${id} source_msg_count=1 last_msg_id=a generated_at=b -->\n\n要約 ${id}`,
        metadata: JSON.stringify({ summary_id: id }),
        createdAt: `2026-01-0${id}T00:00:00.000Z`,
      });
      const actions = createActions([marker("1"), marker("2")]);
      if (purpose === "copy") await actions.buildPromptForCopy("続き");
      else if (purpose === "preview") await actions.buildPreviewPrompt();
      else await actions.refreshContextLayers({});
      const input = prepareChatContext.mock
        .calls[0]![0] as ChatContextPreparationInput;
      expect(
        input.messages.map(({ id }) => id).filter((id) => id.startsWith("sum")),
      ).toEqual(["summary-2"]);
    },
  );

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
