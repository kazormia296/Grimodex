import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { buildSessionTitlePromptJa } from "./ja/chatApi";
import { buildSessionTitlePromptEn } from "./en/chatApi";
import { buildCandidateJudgmentPromptJa } from "./ja/cj";

const { title, judge } = vi.hoisted(() => ({
  title: vi.fn(async () => ({ blocks: [{ type: "text", content: "題" }] })),
  judge: vi.fn(async (_messages: unknown) => ({
    text: JSON.stringify({
      judgments: [{ surface: "太郎", suggestedType: "character" }],
    }),
  })),
}));
vi.mock("@/features/chat/lazyTransportApi", () => ({
  loadSingleShotTransport: async () => ({ invokeSingleShotChat: title }),
}));
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: judge,
}));
vi.mock("@/features/chat/contextBuilder", () => ({}));
vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => ({}),
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: {
    getState: () => ({ settings: titleRoute.effectiveSettings }),
  },
}));
const titleRoute = resolveChatTurnRoute({
  surface: "chat",
  activeSettings: { ...DEFAULT_AI_SETTINGS, model: "model" },
  taskEffort: "low",
});
vi.mock("@/features/ai-policy/policyGuard", () => ({
  isAiFeatureBlockedByPolicy: () => false,
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/license/gate", () => ({
  isWriteRestrictedByLicense: () => false,
  blockIfUnlicensed: () => false,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/workspace/store", () => ({}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ projectId: "p" }) },
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/codex/context/codexHiddenAnyPhase", () => ({
  listCodexIdsClosedForAiWithoutScene: async () => new Set(),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});
afterEach(() => {
  vi.doUnmock("./ja/lazyCatalog");
});

it.each(["ja", "en"])(
  "%s からの初回送信と切替直後に、その言語のタイトル指示文を送る",
  async (first) => {
    const { generateSessionTitle } =
      await import("@/features/chat/chatContentGeneration");
    const prompts = await import("./index");
    expect(() => prompts.getPromptCatalog("ja")).toThrow();
    const languages = first === "ja" ? ["ja", "en", "ja"] : ["en", "ja"];
    for (const lang of languages) {
      await expect(
        generateSessionTitle("質問", "返答", titleRoute, lang),
      ).resolves.toBe("題");
      const build =
        lang === "ja" ? buildSessionTitlePromptJa : buildSessionTitlePromptEn;
      expect(title).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [{ role: "user", content: build("質問", "返答") }],
        }),
        expect.anything(),
      );
    }
    expect(title).toHaveBeenCalledTimes(languages.length);
  },
);

const candidate = { surface: "太郎", lemma: "太郎", count: 2, context: "登場" };
it("候補判定の初回に日本語の指示文を送る", async () => {
  const { judgeCandidates } =
    await import("@/features/codex/candidateJudgment");
  await judgeCandidates(
    [{ ...candidate, firstSceneId: "s", forAi: candidate }],
    [],
  );
  expect(judge.mock.calls[0]?.[0]).toEqual([
    {
      role: "user",
      content: buildCandidateJudgmentPromptJa({
        candidates: [candidate],
        existingEntries: [],
      }),
    },
  ]);
});

it("日本語の読込に失敗したら、他言語や空の指示文を送らず、題は null・候補判定は例外", async () => {
  vi.doMock("./ja/lazyCatalog", () => {
    throw new Error("chunk load failed");
  });
  const { generateSessionTitle } =
    await import("@/features/chat/chatContentGeneration");
  const { judgeCandidates } =
    await import("@/features/codex/candidateJudgment");
  await expect(
    generateSessionTitle("質問", "返答", titleRoute),
  ).resolves.toBeNull();
  await expect(
    judgeCandidates(
      [{ ...candidate, firstSceneId: "s", forAi: candidate }],
      [],
    ),
  ).rejects.toThrow();
  expect(title).not.toHaveBeenCalled();
  expect(judge).not.toHaveBeenCalled();
});
