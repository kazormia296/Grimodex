// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import i18next from "@/lib/i18n";

const {
  mockBlock,
  mockFindBeatById,
  toastError,
  settingsState,
  englishPrompts,
} = vi.hoisted(() => ({
  mockBlock: vi.fn(() => false),
  mockFindBeatById: vi.fn(() => null),
  toastError: vi.fn(),
  settingsState: { projectLanguage: "ja" },
  englishPrompts: { unloaded: false },
}));

vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: mockBlock,
}));
vi.mock("sonner", () => ({
  toast: { error: toastError, success: vi.fn() },
}));
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      englishPrompts.unloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
  };
});
vi.mock("./insertBeatStream", () => ({
  findBeatById: mockFindBeatById,
  appendBeatChunk: vi.fn(),
  ensureGeneratedBlock: vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({
  getNode: async () => ({ nodeType: "scene" }),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ nodes: [], projectId: "p1" }) },
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: { getState: () => settingsState },
}));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    getState: () => ({
      activeWorkspaceName: "",
      activeWorkspacePath: "/workspace/test.gdx",
      workspaceSwitchInProgress: false,
    }),
  },
}));
vi.mock("@/features/project/api", () => ({ getProject: vi.fn() }));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: { getState: () => ({}) },
}));
vi.mock("@/features/editor/inlineAi/inlineAiStreaming", () => ({
  sendInlineAiStream: vi.fn(),
}));
vi.mock("@/features/attribution/generationLogApi", () => ({
  insertGenerationLog: vi.fn(),
  serializePromptMessages: (msgs?: { role: string; content: string }[]) =>
    (msgs ?? []).map((m) => `[${m.role}]\n${m.content}`).join("\n\n"),
}));
vi.mock("./beatPromptBuilder", () => ({ buildBeatMessages: vi.fn() }));

import { generateBeatOnce } from "./generateBeatOnce";

const fakeEditor = {
  isEditable: true,
  state: { doc: { nodeAt: () => null } },
} as unknown as Parameters<typeof generateBeatOnce>[0];

describe("generateBeatOnce — bodyWrite gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBlock.mockReturnValue(false);
    mockFindBeatById.mockReturnValue(null);
  });

  it("bodyWrite=off なら editor に触れず即 return", async () => {
    mockBlock.mockReturnValue(true);
    await generateBeatOnce(fakeEditor, "b1", "s1");
    expect(mockFindBeatById).not.toHaveBeenCalled();
  });

  it("許可時は beat 探索へ進む (gate を通過する)", async () => {
    mockBlock.mockReturnValue(false);
    await generateBeatOnce(fakeEditor, "b1", "s1");
    expect(mockFindBeatById).toHaveBeenCalledWith(fakeEditor, "b1");
  });
});

describe("generateBeatOnce — 英語の指示文", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBlock.mockReturnValue(false);
    mockFindBeatById.mockReturnValue(null);
  });

  it("英語の作品で指示文が未読込なら、本文へ置く前の段で止めて知らせる", async () => {
    settingsState.projectLanguage = "en";
    englishPrompts.unloaded = true;
    try {
      await generateBeatOnce(fakeEditor, "b1", "s1");
    } finally {
      englishPrompts.unloaded = false;
      settingsState.projectLanguage = "ja";
    }
    expect(mockFindBeatById).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(
      i18next.t("chat.englishPromptsUnavailable"),
    );
  });
});
