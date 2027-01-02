// @vitest-environment happy-dom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { registerChatContextPreparation } from "@/application/chat/chatContextPreparation";
import { turnErrorText } from "@/application/chat/chatStoreSupport";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import { beginEntryExclusion } from "@/features/codex/entryExclusion";
import { beginPhaseExclusion } from "@/features/codex/phaseExclusion";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { ChatAbGuard } from "./abDispatchers";
import type { AbDispatcher } from "./abHarness";
import { loadAgentRunInterruptionGate } from "@/application/chat/agentRunInterruptionEntry";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  chatInputDraftKey,
  readChatInputDraft,
  writeChatInputDraft,
} from "@/features/chat/chatInputDraftStorage";
import { useChatStore } from "@/features/chat/chatStore";
import type { ChatSummary } from "@/features/chat/chatTypes";
import { codexPhaseRead } from "@/features/chat/context/sources/codexPhaseRead.testSupport";
import { ChatInput } from "@/features/chat/components/ChatInput";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { AbChatDialog } from "./AbChatDialog";

const mocks = vi.hoisted(() => ({
  append: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  choose: vi.fn(),
  dispatch: vi.fn<AbDispatcher>(async () => ({ ok: true, text: "比較の返答" })),
  guardRef: undefined as { current: ChatAbGuard | null } | undefined,
  entries: vi.fn(),
  snapshot: vi.fn(),
  full: vi.fn(),
  phases: vi.fn(),
  overrides: vi.fn(),
  workspace: vi.fn(() => "/workspace-ab"),
  pins: vi.fn(),
  details: vi.fn(),
  relations: vi.fn(),
  cacheHit: vi.fn(),
  summaries: vi.fn<() => Promise<ChatSummary[]>>(async () => []),
}));

vi.mock("@/features/ai-audit/api", async (original) => ({
  ...(await original()),
  snapshotAiAuditWorkspacePath: mocks.workspace,
  beginAiAuditExecutionInWorkspace: mocks.cacheHit,
  cacheHitAiAuditExecution: async () => {},
}));

// DB・検索の読み口だけを置き換え、copy の Phase 解決、想起の選別、描画は実物を通す。
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original()),
  getSessionForProject: async () => ({ id: "chat-a" }),
  listPinnedCodexEntries: mocks.pins,
  listPinnedSnippetEntries: async () => [],
  listPinnedStickyEntries: async () => [],
  listSummaries: mocks.summaries,
}));
vi.mock("@/features/project/contextAtoms", async (original) => ({
  ...(await original()),
  fetchProjectContext: async () => ({ title: "試作", language: "ja" }),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original()),
  getNode: async () => ({ id: "scene", title: "場面" }),
  loadSceneContent: async () => "",
  // 想起した場面の抜粋は、保存された場面の本文と照合してから入る（semanticRecallMentions）。
  loadSceneContents: async () =>
    new Map([
      [
        "past",
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "想起した場面" }],
            },
          ],
        }),
      ],
    ]),
}));
vi.mock("@/features/codex/typeApi", async (original) => ({
  ...(await original()),
  listCodexTypes: async () => [],
}));
vi.mock("@/features/codex/api", async (original) => ({
  ...(await original()),
  listCodexContextMetadata: mocks.entries,
  listCodexContextSnapshot: mocks.snapshot,
  listCodexEntriesForContextByIds: mocks.full,
}));
vi.mock("@/features/codex/phaseApi", async (original) => ({
  ...(await original()),
  listPhasesByEntryIds: mocks.phases,
  listDetailOverridesByPhaseIds: mocks.overrides,
}));
vi.mock("@/features/codex/detailApi", async (original) => ({
  ...(await original()),
  listRawDetailValuesByEntryIds: async () => [],
  listContextDetailsByEntryIds: mocks.details,
}));
vi.mock("@/features/codex/codexRelationApi", async (original) => ({
  ...(await original()),
  listCodexRelations: mocks.relations,
}));
vi.mock("@/features/labels/labelApi", async (original) => ({
  ...(await original()),
  listNodeLabels: async () => [],
}));
vi.mock("@/features/foreshadow/api", async (original) => ({
  ...(await original()),
  getSceneForeshadowContext: async () => ({ setups: [], payoffs: [] }),
  listOpenForeshadowsForContext: async () => [],
}));
vi.mock("@/features/semantic-search/api", async (original) => ({
  ...(await original()),
  semanticSearch: async () => [
    {
      sceneId: "past",
      indexKey: {
        sceneId: "past",
        modelId: "m",
        embeddingDim: 2,
        chunkerVersion: "v1",
        contentHash: "a".repeat(64),
      },
      sceneTitle: "過去",
      chunkText: "想起した場面",
      charStart: 0,
      charEnd: 6,
      score: 1,
    },
  ],
  chatMessageSearch: async () => [
    {
      messageId: "m",
      sessionId: "past",
      contentHash: "b".repeat(64),
      role: "user",
      text: "想起した会話",
      score: 1,
    },
  ],
  verifySemanticRecall: async () => {
    if (!getCurrentWorkspaceIdentity()) throw new Error("作業場が未設定です");
    return { sceneIds: ["past"], messageIds: ["m"], repairSceneIds: [] };
  },
}));
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original()),
  ensureTokenizer: async () => {},
}));

vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("sonner", () => ({
  toast: { error: mocks.error, success: mocks.success },
}));
vi.mock("./abDispatchers", () => ({
  createChatAbDispatcher: (_project: string, ref: typeof mocks.guardRef) => {
    mocks.guardRef = ref;
    return mocks.dispatch;
  },
}));
vi.mock("./api", () => ({
  createAbRun: async () => ({ id: "比較履歴" }),
  setAbRunChosen: mocks.choose,
}));
// モデル一覧の読み口だけを置き換え、通信を行わせず、手入力の欄へ進む経路を通す。
vi.mock("@/features/chat/api", async (original) => ({
  ...(await original()),
  listAiModels: async () => [],
}));
vi.mock("@/lib/agentRunResumeApi", () => ({
  invokeAgentRunInterruptedStatus: async () => "none",
}));

// 比較と採用は lazy の読み込みを挟む。遅い runner では既定の待ち（1 秒）を超える。
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
afterAll(() => {
  configure({ asyncUtilTimeout: 1_000 });
  vi.resetConfig();
});

const projectId = "project-ab";
const workspacePath = "/workspace-ab";
const target = (sessionId: string) => ({
  workspacePath,
  projectId,
  sessionId,
  scopeSlot: "project:::",
});

function saveDraft(sessionId: string, text: string) {
  const binding = target(sessionId);
  const key = chatInputDraftKey(binding);
  writeChatInputDraft(key, binding, 0, {
    doc: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
    commandId: null,
  });
  return key;
}

beforeEach(async ({ onTestFinished }) => {
  vi.clearAllMocks();
  mocks.append.mockReset();
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(projectId);
  const previousWorkspace = getCurrentWorkspaceIdentity();
  onTestFinished(() => setCurrentWorkspaceIdentity(previousWorkspace));
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspacePath: workspacePath,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
  });
  useChatStore.setState({
    activeProjectId: projectId,
    activeSessionId: "chat-a",
    chatScope: "project",
    isLoadingMessages: false,
    isLoadingSessions: false,
    isStreaming: false,
    buildPromptForCopy: async (text) => text,
    appendAdoptedAbTurn: mocks.append,
  });
  useSettingsStore.setState({ cache: { "abTest.defaultModelB": "model-b" } });
  await loadAgentRunInterruptionGate();
  const { useAgentRunInterruptionStore } =
    await import("@/application/chat/agentRunInterruptionStore");
  await waitFor(() => {
    const { selection, byConversation } =
      useAgentRunInterruptionStore.getState();
    expect(selection?.request.chatSessionId).toBe("chat-a");
    expect(byConversation.get(selection?.key ?? "")).toBe("none");
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  publishCurrentProjectId(null);
});

async function openComparison() {
  render(<ChatInput onSend={async () => false} />);
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const { editor } = input;
  const open = screen.getByRole("button", { name: "A/B" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  const run = await screen.findByRole("button", { name: "比較を実行" });
  return { run, editor, input };
}

describe("チャット比較の実行直前の照合", () => {
  const build = vi.fn(useChatStore.getInitialState().buildPromptForCopy);
  const entry = {
    id: "person",
    projectId,
    type: "character",
    name: "人物甲",
    summary: "基本の情報",
    content: "",
    contextMode: "mentioned",
  };
  const phase = {
    id: "phase",
    entryId: entry.id,
    anchorNodeId: "scene",
    label: "変化",
    summaryOverride: "段階の情報",
    contentOverride: null,
    contextModeOverride: "mentioned",
  };

  beforeEach(() => {
    build.mockReset();
    mocks.entries.mockReset().mockResolvedValue([entry]);
    mocks.snapshot.mockReset().mockImplementation(async () => {
      const entries = await mocks.entries();
      const phases = await mocks.phases(
        entries.map((row: { id: string }) => row.id),
      );
      return { entries, phases };
    });
    mocks.full
      .mockReset()
      .mockImplementation(async (_project, ids) =>
        (await mocks.entries()).filter((row: { id: string }) =>
          ids.includes(row.id),
        ),
      );
    mocks.phases.mockReset().mockResolvedValue([]);
    mocks.overrides.mockResolvedValue([]);
    mocks.pins.mockResolvedValue([]);
    mocks.details.mockResolvedValue([]);
    mocks.relations.mockResolvedValue([]);
    useAiSettingsStore.setState({ settings: { ...DEFAULT_AI_SETTINGS } });
    useSettingsStore.setState({
      cache: {
        "abTest.defaultModelB": "model-b",
        "ai.hybridRecall": "false",
        "aiPrompt.chronicle.enabled": "false",
      },
    });
    usePhaseStore.setState({
      sceneTimeIndex: {
        ...usePhaseStore.getState().sceneTimeIndex,
        readingOrder: new Map([["scene", 0]]),
      },
    });
    useChatStore.setState({
      chatScope: "scene",
      activeSceneId: "scene",
      buildPromptForCopy: build,
    });
    saveDraft("chat-a", "人物甲の案");
    const restore = registerChatContextPreparation(
      chatContextPreparationComposition,
    );
    return () => {
      restore();
      useAiSettingsStore.setState({ settings: null });
      usePhaseStore.setState(usePhaseStore.getInitialState());
      useChatStore.setState({ activeSceneId: "" });
    };
  });

  // 既定の文は「組み立て」の文。AI に見せてよいかの照合で止めた時だけ text を渡す。
  // 注：DB だけが変わり、公開の設定の印（ストア）が変わらない停止は、チャットでは
  // 文の変化と区別できず今の文のまま。
  async function expectBlocked(
    run: HTMLElement,
    text = i18next.t("abTest.buildPromptFailed"),
  ) {
    fireEvent.click(run);
    await waitFor(() =>
      expect(
        mocks.dispatch.mock.calls.length + mocks.error.mock.calls.length,
      ).toBeGreaterThan(0),
    );
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.cacheHit).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(text);
  }

  function nextPrompt() {
    let resolve!: (text: string) => void;
    let reject!: (error: Error) => void;
    build.mockReturnValueOnce(
      new Promise((done, fail) => {
        resolve = done;
        reject = fail;
      }),
    );
    return { resolve, reject };
  }

  describe("比較の公開設定", () => {
    beforeEach(() => {
      useCodexStore.setState({
        completionTargets: [{ ...entry, aliases: null, excludedAliases: null }],
      });
      usePhaseStore.setState({
        phasesByEntry: {
          [entry.id]: [{ ...phase, version: 0, createdAt: "", updatedAt: "" }],
        },
      });
      return () => useCodexStore.setState({ completionTargets: [] });
    });

    it.each(["項目", "Phase"])(
      "実行時の保存状態を全枠で扱う（%s）",
      async (kind) => {
        const { run } = await openComparison();
        const end =
          kind === "項目"
            ? beginEntryExclusion(entry.id)
            : beginPhaseExclusion(phase.id);
        try {
          await expectBlocked(run, i18next.t("aiVisibility.unconfirmed"));
        } finally {
          end();
        }
      },
    );

    it("文脈の組み立て中に保存した設定を全枠で扱う", async () => {
      const { run } = await openComparison();
      const original = await build.mock.results[0].value;
      build.mockImplementationOnce(async () => {
        const end = beginEntryExclusion(entry.id);
        useCodexStore.setState(({ completionTargets }) => ({
          completionTargets: completionTargets.map((row) => ({
            ...row,
            contextMode: "hidden",
          })),
        }));
        end();
        return original;
      });
      await expectBlocked(run, i18next.t("aiVisibility.unconfirmed"));
    });

    it("開いた後に公開の設定が変わり、組み直した文も違う時は新しい文で出す", async () => {
      const { run } = await openComparison();
      expect(await build.mock.results[0].value).toContain(entry.summary);
      useCodexStore.setState(({ completionTargets }) => ({
        completionTargets: completionTargets.map((row) => ({
          ...row,
          contextMode: "hidden",
        })),
      }));
      mocks.entries.mockResolvedValue([{ ...entry, contextMode: "hidden" }]);
      await expectBlocked(run, i18next.t("aiVisibility.unconfirmed"));
    });

    it("mount 時に保留だった設定は、後で確定しても公開の設定の変化とは数えない", async () => {
      const end = beginEntryExclusion(entry.id);
      const { run } = await openComparison();
      end();
      const original = await build.mock.results[0].value;
      build.mockImplementationOnce(async () => {
        useAiSettingsStore.setState({ settings: null });
        return original;
      });
      await expectBlocked(run);
    });

    it("送信の途中で押下の時の公開の設定が外れた時は、新しい文で出す", async () => {
      const { run } = await openComparison();
      let end = () => {};
      mocks.workspace.mockImplementationOnce(() => {
        end = beginEntryExclusion(entry.id);
        return workspacePath;
      });
      try {
        await expectBlocked(run, i18next.t("aiVisibility.unconfirmed"));
      } finally {
        end();
      }
    });

    it("開いた後に公開の設定だけが変わり、会話を替えた時は今の文で出す", async () => {
      const { run } = await openComparison();
      useCodexStore.setState(({ completionTargets }) => ({
        completionTargets: completionTargets.map((row) => ({
          ...row,
          contextMode: "hidden",
        })),
      }));
      act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
      await expectBlocked(run);
    });

    it("設定が同じなら各枠は一度ずつ送る", async () => {
      const { run } = await openComparison();
      build.mockClear();
      fireEvent.click(run);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      expect(
        mocks.dispatch.mock.calls.map((args) => args[2].slotIndex),
      ).toEqual([0, 1]);
      expect(build).toHaveBeenCalledOnce();
      expect(mocks.error).not.toHaveBeenCalled();
    });

    it("前の会話の題名と番号の行を、両方の AI に 1 回だけ送る", async () => {
      const link = i18next.t("chat.linkedSessionReference", {
        title: "灰色の塔の結末",
        sessionId: "chat-before",
      });
      const before = useChatStore.getState();
      onTestFinished(() =>
        useChatStore.setState({
          messages: before.messages,
          agentMode: before.agentMode,
          ragEnabled: before.ragEnabled,
        }),
      );
      useChatStore.setState({
        agentMode: false,
        ragEnabled: false,
        messages: (
          [
            ["system", link],
            ["user", "前の依頼"],
            ["assistant", "前の返答"],
          ] as const
        ).map(([role, content]) => ({
          id: role,
          sessionId: "chat-a",
          role,
          content,
          createdAt: "2026-01-01T00:00:00.000Z",
        })),
      });
      const { run } = await openComparison();
      fireEvent.click(run);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      expect(build).toHaveBeenCalledTimes(2);
      const built = await Promise.all(
        build.mock.results.map(({ value }) => value),
      );
      // 送る文は、同じ入力の複写（ふつうの送信と同じ中身）と同じ。
      const [draft, options] = build.mock.calls[0];
      const copy = await useChatStore
        .getState()
        .buildPromptForCopy(draft, options);
      expect(built).toEqual([copy, copy]);
      expect(mocks.dispatch.mock.calls.map(([messages]) => messages)).toEqual([
        [{ role: "user", content: copy }],
        [{ role: "user", content: copy }],
      ]);
      expect(copy.split(`[system]\n${link}\n`)).toHaveLength(2);
      expect(copy.split("灰色の塔の結末")).toHaveLength(2);
      expect(copy).toContain("前の返答");
    });

    it("各枠で実行後の保存状態と文脈を照合する", async () => {
      const { run } = await openComparison();
      fireEvent.click(run);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      const guard = mocks.guardRef?.current;
      const end = beginEntryExclusion(entry.id);
      try {
        expect(guard?.canSend()).toBe(false);
        expect(await guard?.recheck()).toBe("visibility");
      } finally {
        end();
      }
      expect(guard?.canSend()).toBe(true);
      expect(await guard?.recheck()).toBe("ok");
      // DB だけが変わった時は、公開の設定の印が変わらないので文の変化として返す。
      mocks.entries.mockResolvedValue([{ ...entry, contextMode: "hidden" }]);
      expect(await guard?.recheck()).toBe("changed");
    });

    it("組み直せなかった照合は文の変化として返す", async () => {
      const { run } = await openComparison();
      fireEvent.click(run);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      build.mockRejectedValueOnce(new Error("失敗"));
      expect(await mocks.guardRef?.current?.recheck()).toBe("changed");
    });

    it("組み直せなかった照合は、開いた後に公開の設定が変わっていても文の変化として返す", async () => {
      const { run } = await openComparison();
      const original = await build.mock.results[0].value;
      useCodexStore.setState(({ completionTargets }) => ({
        completionTargets: completionTargets.map((row) => ({
          ...row,
          contextMode: "hidden",
        })),
      }));
      build.mockResolvedValueOnce(original);
      fireEvent.click(run);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      build.mockRejectedValueOnce(new Error("失敗"));
      expect(await mocks.guardRef?.current?.recheck()).toBe("changed");
    });

    it("押下の時に組み直せなかった時は、開いた後に公開の設定が変わっていても組み立て失敗の文で出す", async () => {
      const { run } = await openComparison();
      useCodexStore.setState(({ completionTargets }) => ({
        completionTargets: completionTargets.map((row) => ({
          ...row,
          contextMode: "hidden",
        })),
      }));
      build.mockRejectedValueOnce(new Error("失敗"));
      await expectBlocked(run);
    });

    it("開いた後に公開の設定が変わり、照合で文が違う時は新しい文として返す", async () => {
      const { run } = await openComparison();
      const original = await build.mock.results[0].value;
      useCodexStore.setState(({ completionTargets }) => ({
        completionTargets: completionTargets.map((row) => ({
          ...row,
          contextMode: "hidden",
        })),
      }));
      build.mockResolvedValueOnce(original);
      fireEvent.click(run);
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      mocks.entries.mockResolvedValue([{ ...entry, contextMode: "hidden" }]);
      expect(await mocks.guardRef?.current?.recheck()).toBe("visibility");
    });

    it("文が同じで会話だけ替わった時は、開いた後に公開の設定が変わっていても組み立て失敗の文で出す", async () => {
      const { run } = await openComparison();
      const original = await build.mock.results[0].value;
      useCodexStore.setState(({ completionTargets }) => ({
        completionTargets: completionTargets.map((row) => ({
          ...row,
          contextMode: "hidden",
        })),
      }));
      const pending = nextPrompt();
      fireEvent.click(run);
      expect(build).toHaveBeenCalledTimes(2);
      act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
      await act(async () => pending.resolve(original));
      await waitFor(() =>
        expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("abTest.buildPromptFailed"),
        ),
      );
      expect(mocks.dispatch).not.toHaveBeenCalled();
    });
  });

  it.each(["provider", "endpoint", "同じ設定"])(
    "組み直しを待って設定を照合する（%s）",
    async (kind) => {
      const endpoint = { id: "a", label: "A", baseUrl: "https://a.example/v1" };
      const settings = {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible" as const,
        activeOpenaiCompatibleEndpointId: endpoint.id,
        openaiCompatibleEndpoints: [endpoint],
      };
      useAiSettingsStore.setState({ settings });
      const { run } = await openComparison();
      const original = await build.mock.results[0].value;
      const pending = nextPrompt();
      mocks.workspace.mockClear();
      fireEvent.click(run);
      expect(run).toBeDisabled();
      expect(build).toHaveBeenCalledTimes(2);
      await act(async () => {
        useAiSettingsStore.setState({
          settings: {
            ...settings,
            ...(kind === "provider" ? { provider: "openrouter" as const } : {}),
            ...(kind === "endpoint"
              ? {
                  openaiCompatibleEndpoints: [
                    { ...endpoint, baseUrl: "https://b.example/v1" },
                  ],
                }
              : {}),
          },
        });
        pending.resolve(original);
      });
      await waitFor(() => expect(run).toBeEnabled());
      if (kind === "同じ設定") {
        expect(mocks.dispatch).toHaveBeenCalledTimes(2);
        expect(mocks.error).not.toHaveBeenCalled();
      } else {
        expect(mocks.dispatch).not.toHaveBeenCalled();
        expect(mocks.workspace).not.toHaveBeenCalled();
        expect(mocks.cacheHit).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("abTest.buildPromptFailed"),
        );
      }
    },
  );

  it("既定の提供元が互換なら、枠で選んだ接続先を比較の送信に運ぶ", async () => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible" as const,
        activeOpenaiCompatibleEndpointId: "a",
        openaiCompatibleEndpoints: [
          { id: "a", label: "A", baseUrl: "https://a.example/v1" },
          { id: "b", label: "B", baseUrl: "https://b.example/v1" },
        ],
      },
    });
    const { run } = await openComparison();
    // 変種枠の接続先を B に替える。接続先を替えるとモデルは空に戻るので入れ直す。
    fireEvent.change(
      screen.getByRole("combobox", {
        name: new RegExp(i18next.t("abTest.endpoint")),
      }),
      { target: { value: "b" } },
    );
    fireEvent.change(
      await screen.findByPlaceholderText(
        i18next.t("abTest.modelManualPlaceholder"),
      ),
      { target: { value: "local-b" } },
    );
    fireEvent.click(run);

    await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
    const configs = mocks.dispatch.mock.calls.map(([, config]) => config);
    expect(configs).toContainEqual({});
    expect(configs).toContainEqual({ model: "local-b", endpointId: "b" });
  });

  it("既定の提供元が互換で、接続先だけを替えてモデルが空の変種枠が有るとき、実行ボタンは押せない", async () => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible" as const,
        activeOpenaiCompatibleEndpointId: "a",
        openaiCompatibleEndpoints: [
          { id: "a", label: "A", baseUrl: "https://a.example/v1" },
          { id: "b", label: "B", baseUrl: "https://b.example/v1" },
        ],
      },
    });
    const { run } = await openComparison();
    // 既定のモデルを持つ変種枠（差分あり）を残したまま、枠を 1 つ足す。
    fireEvent.click(
      screen.getByRole("button", { name: i18next.t("abTest.addSlot") }),
    );
    const card = screen
      .getByText(i18next.t("abTest.slotLabel", { n: 3 }))
      .closest<HTMLElement>(".rounded-lg");
    if (!card) throw new Error("足した枠のカードが見つからない");
    const added = within(card);
    expect(run).toBeEnabled();
    // 足した枠の接続先だけを B に替える。接続先を替えるとモデルは空に戻る。
    fireEvent.change(
      added.getByRole("combobox", {
        name: new RegExp(i18next.t("abTest.endpoint")),
      }),
      { target: { value: "b" } },
    );
    expect(run).toBeDisabled();
    // モデルを入れると、同じ枠で実行できる。
    fireEvent.change(
      await added.findByPlaceholderText(
        i18next.t("abTest.modelManualPlaceholder"),
      ),
      { target: { value: "local-b" } },
    );
    expect(run).toBeEnabled();
  });

  it.each(["開いたまま", "閉じる", "会話を変更", "例外", "閉じて例外"])(
    "run の読みと表示を照合する（%s）",
    async (step) => {
      const { run } = await openComparison();
      mocks.workspace.mockClear().mockImplementationOnce(() => {
        if (step === "閉じて例外") cleanup();
        if (step.endsWith("例外")) throw new Error("workspace");
        if (step === "会話を変更")
          useChatStore.setState({ activeSessionId: "chat-b" });
        else useAiSettingsStore.setState({ settings: null });
        if (step === "閉じる") cleanup();
        return workspacePath;
      });
      await act(async () => fireEvent.click(run));
      await waitFor(() => expect(mocks.workspace).toHaveBeenCalled());
      await act(async () => {});
      expect(mocks.dispatch).not.toHaveBeenCalled();
      if (step === "閉じる" || step === "閉じて例外")
        expect(mocks.error).not.toHaveBeenCalled();
      else {
        expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("abTest.buildPromptFailed"),
        );
        expect(run).toBeEnabled();
      }
    },
  );

  it.each(["押下順", "逆順", "逆順・例外"])(
    "比較の起動と実行を照合する（%s）",
    async (order) => {
      const first = nextPrompt();
      const second = nextPrompt();
      const check = nextPrompt();
      render(<ChatInput onSend={async () => false} />);
      const open = screen.getByRole("button", { name: "A/B" });
      await waitFor(() => expect(open).toBeEnabled());
      fireEvent.click(open);
      fireEvent.click(open);
      expect(build).toHaveBeenCalledTimes(2);
      if (order === "押下順") {
        await act(async () => first.resolve("一"));
        expect(screen.queryByRole("dialog")).toBeNull();
      }
      await act(async () => second.resolve("二"));
      const run = await screen.findByRole("button", { name: "比較を実行" });
      fireEvent.click(run);
      if (order === "逆順") await act(async () => first.resolve("一"));
      if (order === "逆順・例外")
        await act(async () => first.reject(new Error("一")));
      if (order === "押下順") fireEvent.click(open);
      expect(build).toHaveBeenCalledTimes(3);
      await act(async () => check.resolve("二"));
      await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
      for (const [messages] of mocks.dispatch.mock.calls)
        expect(messages).toEqual([{ role: "user", content: "二" }]);
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );

  it.each(["成功", "例外"])(
    "起動待ちでアンマウントする（%s）",
    async (result) => {
      const pending = nextPrompt();
      const { unmount } = render(<ChatInput onSend={async () => false} />);
      const open = screen.getByRole("button", { name: "A/B" });
      await waitFor(() => expect(open).toBeEnabled());
      fireEvent.click(open);
      expect(build).toHaveBeenCalledOnce();
      unmount();
      await act(async () => {
        if (result === "成功") pending.resolve("案");
        else pending.reject(new Error("一"));
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );

  it("同じ入力の copy はリクエストごとの ID や時刻を文に含めない", async () => {
    const first = await build("人物甲の案");
    expect(first).toContain(entry.summary);
    expect(first).toContain("想起した場面");
    expect(first).toContain("想起した会話");
    expect(await build("人物甲の案")).toBe(first);
  });

  it.each(["初回", "成功後に構成を変更"])(
    "開いた後に DB の指定が変わった場合（%s）は実行しない",
    async (when) => {
      const { run } = await openComparison();
      expect(await build.mock.results[0].value).toContain(entry.summary);
      if (when !== "初回") {
        fireEvent.click(run);
        await screen.findAllByRole("button", { name: "この枠を採用" });
        expect(mocks.dispatch).toHaveBeenCalledTimes(2);
        mocks.dispatch.mockClear();
      }
      mocks.entries.mockResolvedValue([{ ...entry, contextMode: "hidden" }]);
      if (when !== "初回") {
        fireEvent.change(
          screen.getByLabelText(i18next.t("abTest.promptVariantLabel")),
          {
            target: { value: "短く" },
          },
        );
      }
      await expectBlocked(run);
      expect(await build.mock.results.at(-1)!.value).not.toContain(
        entry.summary,
      );
    },
  );

  it.each(["hidden", "mentioned"])(
    "Phase の指定の変更も照合に反映する（base: %s）",
    async (contextMode) => {
      mocks.entries.mockResolvedValue([{ ...entry, contextMode }]);
      mocks.phases.mockResolvedValue([phase]);
      const { run } = await openComparison();
      expect(await build.mock.results[0].value).toContain(
        phase.summaryOverride,
      );
      mocks.phases.mockResolvedValue([
        { ...phase, contextModeOverride: "hidden" },
      ]);
      await expectBlocked(run);
      const rebuilt = await build.mock.results[1].value;
      expect(rebuilt).not.toContain(phase.summaryOverride);
      expect(rebuilt.includes(entry.summary)).toBe(contextMode === "mentioned");
    },
  );

  describe.each(["scene", "project"] as const)("%s の読み直し", (chatScope) => {
    const draft = "案を出す";
    const body = "人物の本文";
    const parent = {
      ...entry,
      contextMode: "always",
      content: JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: body }] },
        ],
      }),
    };
    const child = {
      ...entry,
      id: "child",
      parentId: parent.id,
      name: "人物乙",
      summary: "子の情報",
    };
    const detail = {
      entryId: parent.id,
      definitionId: "color",
      fieldName: "色",
      fieldType: "text",
      value: "藍色",
    };
    const pin = { id: parent.id, pinSource: "manual", withChildren: true };
    const parts = [
      parent.name,
      parent.summary,
      body,
      detail.value,
      child.name,
      child.summary,
    ];

    beforeEach(() => {
      useChatStore.setState({ chatScope });
      saveDraft("chat-a", draft);
      mocks.entries.mockResolvedValue([parent, child]);
      mocks.details.mockResolvedValue([detail]);
    });

    it.each(["索引と本文", "本文", "同じ指定", "項目", "取得"])(
      "比較で Phase の適用を照合する（%s）",
      async (step) => {
        const sample = codexPhaseRead(projectId, "scene");
        const { entry: row, phase: current, last, override } = sample;
        const rows = [row, { ...child, contextMode: "hidden" }];
        mocks.entries.mockResolvedValue(rows);
        mocks.snapshot.mockResolvedValue({ entries: rows, phases: [current] });
        mocks.full.mockResolvedValue([row]);
        mocks.phases.mockResolvedValue([current]);
        mocks.details.mockResolvedValue([sample.detail]);
        mocks.overrides.mockResolvedValue([override]);
        mocks.pins.mockResolvedValue([{ ...pin, id: row.id }]);
        const { run } = await openComparison();
        const prompt = await build.mock.results[0].value;
        for (const text of [
          current.summaryOverride,
          sample.body,
          override.value,
        ])
          expect(prompt).toContain(text);
        expect(prompt).not.toContain(child.summary);
        if (step === "同じ指定") {
          fireEvent.click(run);
          await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
          for (const [messages] of mocks.dispatch.mock.calls)
            expect(messages).toEqual([{ role: "user", content: prompt }]);
          expect(mocks.error).not.toHaveBeenCalled();
        } else {
          if (step === "本文") mocks.phases.mockResolvedValueOnce([]);
          if (step === "取得")
            mocks.snapshot.mockRejectedValueOnce(new Error("snapshot"));
          else if (step === "項目")
            mocks.snapshot.mockResolvedValueOnce({
              entries: [{ ...row, contextMode: "hidden" }, rows[1]],
              phases: [{ ...current, contextModeOverride: null }],
            });
          else
            mocks.snapshot.mockResolvedValueOnce({
              entries: rows,
              phases: [last],
            });
          const log = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            await expectBlocked(run);
            expect(await build.mock.results[1].value).toBe(`[user]\n${draft}`);
          } finally {
            log.mockRestore();
          }
        }
        expect(mocks.full.mock.calls).toEqual(
          Array(2).fill([projectId, [row.id]]),
        );
        expect(mocks.entries).toHaveBeenCalledTimes(2);
        expect(mocks.phases).toHaveBeenCalledTimes(4);
        expect(mocks.snapshot.mock.calls).toEqual([[projectId], [projectId]]);
      },
    );

    it("名前の組み立てで索引の Phase を照合する", async () => {
      useAiSettingsStore.setState({
        settings: {
          ...DEFAULT_AI_SETTINGS,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
      const sample = codexPhaseRead(projectId, "scene", "mentioned");
      const target = { ...sample.entry, parentId: parent.id };
      mocks.entries.mockResolvedValue([parent, target]);
      mocks.full.mockResolvedValue([parent]);
      mocks.overrides.mockImplementation(async (ids) =>
        ids.includes(sample.phase.id) ? [sample.override] : [],
      );
      mocks.phases.mockImplementation(async (ids) =>
        ids.includes(target.id) ? [sample.phase] : [],
      );
      const prompt = await build(draft);
      expect(prompt).toContain(target.name);
      expect(prompt).not.toContain(sample.phase.summaryOverride);
      mocks.phases
        .mockResolvedValueOnce([sample.phase])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([sample.last]);
      await expectSendFailure();
      expect(mocks.full.mock.calls).toEqual(
        Array(2).fill([projectId, [parent.id]]),
      );
    });

    it("子・関係・詳細参照と mention・pin の指定を照合する", async () => {
      mocks.entries.mockResolvedValue([parent]);
      const original = await build(draft);
      expect(original).toContain(parent.summary);
      mocks.entries.mockResolvedValue([
        parent,
        { ...child, contextMode: "hidden" },
      ]);
      mocks.pins.mockResolvedValue([{ ...pin, id: child.id }]);
      mocks.relations.mockResolvedValue([
        { fromCodexId: parent.id, toCodexId: child.id, label: "仲間" },
      ]);
      mocks.details.mockResolvedValue([
        detail,
        {
          ...detail,
          definitionId: "ref",
          fieldType: "codex_reference",
          value: child.id,
        },
      ]);
      expect(await build(draft, { mentionedCodexIds: [child.id] })).toBe(
        original,
      );
    });

    async function expectSendFailure() {
      const result = useChatStore.getState().refreshContextLayers({
        purpose: "send",
        outgoingUserMessage: draft,
        strict: true,
      });
      await expect(result).rejects.toMatchObject({
        name: "ContextPlanningError",
        diagnostics: [{ severity: "fatal", cause: expect.any(Error) }],
      });
      await expect(result.catch(turnErrorText)).resolves.toBe(
        i18next.t("common.error"),
      );
      expect(useChatStore.getState().lastSystemPrompt).toBe("");
    }

    describe.each(["子", "子の Phase", "詳細参照"])("%s の照合", (kind) => {
      const target = {
        ...child,
        parentId: kind === "詳細参照" ? null : parent.id,
        contextMode: kind === "子の Phase" ? "hidden" : child.contextMode,
      };
      const current = { ...phase, entryId: target.id };
      beforeEach(() => {
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "anthropic",
            model: "claude-sonnet-4-6",
          },
        });
        mocks.entries.mockResolvedValue([parent, target]);
        mocks.full.mockResolvedValue([parent]);
        if (kind === "子の Phase")
          mocks.phases.mockImplementation(async (ids) =>
            ids.includes(target.id) ? [current] : [],
          );
        if (kind === "詳細参照")
          mocks.details.mockResolvedValue([
            { ...detail, fieldType: "codex_reference", value: target.id },
          ]);
      });

      function setReadPair() {
        if (kind === "子の Phase") {
          mocks.phases
            .mockResolvedValueOnce([current])
            .mockImplementation(async (ids) =>
              ids.includes(target.id)
                ? [{ ...current, contextModeOverride: "hidden" }]
                : [],
            );
        } else {
          mocks.entries
            .mockResolvedValueOnce([parent, target])
            .mockResolvedValue([parent, { ...target, contextMode: "hidden" }]);
        }
      }

      it("送信用の組み立てと本文の対象を確認する", async () => {
        const original = await build(draft);
        expect(original).toContain(target.name);
        expect(original).not.toContain(target.summary);
        expect(await build(draft)).toBe(original);
        setReadPair();
        await expectSendFailure();
        expect(mocks.entries).toHaveBeenCalledTimes(6);
        expect(mocks.full.mock.calls).toEqual(
          Array(3).fill([projectId, [parent.id]]),
        );
      });

      it("比較の実行時に全枠で照合する", async () => {
        const { run } = await openComparison();
        expect(await build.mock.results[0].value).toContain(target.name);
        setReadPair();
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await expectBlocked(run);
          expect(await build.mock.results[1].value).toBe(`[user]\n${draft}`);
          expect(mocks.full.mock.calls).toEqual(
            Array(2).fill([projectId, [parent.id]]),
          );
        } finally {
          log.mockRestore();
        }
      });
    });

    it("照合後も最初の名前と順序で組み立てる", async () => {
      const original = await build(draft);
      mocks.full.mockResolvedValue([parent]);
      mocks.entries.mockResolvedValueOnce([parent, child]).mockResolvedValue([
        { ...child, name: "人物丙" },
        { ...entry, id: "third", contextMode: "hidden" },
      ]);
      expect(await build(draft)).toBe(original);
    });

    it.each(["索引", "Phase", "本文", "作品"])(
      "読み直しの結果を確認する（%s）",
      async (step) => {
        const error = new Error("fetch timeout 429");
        mocks.full.mockResolvedValue([parent]);
        if (step === "本文") mocks.full.mockRejectedValueOnce(error);
        if (step === "索引")
          mocks.entries
            .mockResolvedValueOnce([parent, child])
            .mockRejectedValueOnce(error);
        if (step === "Phase")
          mocks.phases
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(error);
        if (step === "作品")
          mocks.entries
            .mockResolvedValueOnce([parent, child])
            .mockResolvedValueOnce([{ ...child, projectId: "other" }]);
        await expectSendFailure();
      },
    );

    describe.each(["Base", "Phase"])("%s の指定", (kind) => {
      const base = { ...parent, contextMode: "hidden" };
      const current = {
        ...phase,
        summaryOverride: null,
        contextModeOverride: "always",
      };
      beforeEach(() => {
        if (kind === "Phase") {
          mocks.entries.mockResolvedValue([base, child]);
          mocks.phases.mockResolvedValue([current]);
        }
      });

      function setReadPair() {
        if (kind === "Phase") {
          mocks.phases
            .mockResolvedValueOnce([current])
            .mockResolvedValueOnce([
              { ...current, contextModeOverride: "hidden" },
            ]);
        } else {
          mocks.entries
            .mockResolvedValueOnce([parent, child])
            .mockResolvedValueOnce([base, child]);
        }
      }

      it("送信用の組み立てで読み直した指定を照合する", async () => {
        mocks.pins.mockResolvedValue([pin]);
        const original = await build(draft);
        for (const text of parts) expect(original).toContain(text);
        setReadPair();
        await expectSendFailure();
      });

      it.each(["自動", "pin"])(
        "比較の実行時に全枠で照合する（%s）",
        async (selection) => {
          if (selection === "pin") mocks.pins.mockResolvedValue([pin]);
          const { run } = await openComparison();
          const original = await build.mock.results[0].value;
          for (const text of selection === "pin"
            ? parts
            : [parent.name, parent.summary, detail.value]) {
            expect(original).toContain(text);
          }
          setReadPair();
          const log = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            await expectBlocked(run);
            expect(await build.mock.results[1].value).toBe(`[user]\n${draft}`);
          } finally {
            log.mockRestore();
          }
        },
      );
    });
  });

  it("下書き・両メンション・命令を開いた時のまま照合し、同じ文を全枠へ送る", async () => {
    const binding = target("chat-a");
    writeChatInputDraft(chatInputDraftKey(binding), binding, 0, {
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "案を出す" },
              {
                type: "mention",
                attrs: { id: entry.id, label: "甲", kind: "codex" },
              },
              {
                type: "mention",
                attrs: { id: "other", label: "乙", kind: "scene" },
              },
            ],
          },
        ],
      },
      commandId: "brainstorm",
    });
    const { run, editor } = await openComparison();
    const original = await build.mock.results[0].value;
    expect(original).toContain(entry.summary);
    expect(build.mock.calls[0][1]).toEqual({
      mentionedSceneIds: ["other"],
      mentionedCodexIds: [entry.id],
      commandInstruction: expect.any(String),
    });
    act(() => {
      editor.commands.setContent("後の下書き");
    });
    fireEvent.click(run);
    await screen.findAllByRole("button", { name: "この枠を採用" });
    expect(build.mock.calls[1]).toEqual(build.mock.calls[0]);
    expect(await build.mock.results[1].value).toBe(original);
    expect(mocks.dispatch.mock.calls.map(([messages]) => messages)).toEqual([
      [{ role: "user", content: original }],
      [{ role: "user", content: original }],
    ]);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("開いた後に文脈の取得に失敗した場合は実行しない", async () => {
    const { run } = await openComparison();
    expect(await build.mock.results[0].value).toContain(entry.summary);
    mocks.entries.mockRejectedValueOnce(new Error("読取失敗"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expectBlocked(run);
      expect(log).toHaveBeenCalledWith(
        "[buildPromptForCopy] context fetch failed:",
        expect.any(Error),
      );
    } finally {
      log.mockRestore();
    }
  });

  describe.each([
    ["畳んだ返答がある", 1],
    ["畳んだ返答がない", 0],
  ])("項目の会話で文脈を組めない時（%s）", (_, isSummarized) => {
    beforeEach(() => {
      const before = useChatStore.getState();
      useChatStore.setState({
        chatScope: "codex",
        scopeAnchorId: entry.id,
        activeSceneId: "",
        agentMode: false,
        ragEnabled: false,
        messages: (
          [
            ["user", "前の依頼"],
            ["assistant", "前の返答"],
          ] as const
        ).map(([role, content]) => ({
          id: role,
          sessionId: "chat-a",
          role,
          content,
          createdAt: "2026-01-01T00:00:00.000Z",
          isSummarized: role === "assistant" ? isSummarized : 0,
        })),
      });
      mocks.summaries.mockResolvedValue([
        {
          id: "first",
          sessionId: "chat-a",
          summary: "前の返答の要約",
          sourceMessageIds: ["assistant"],
          sourceMsgCount: 1,
          generation: 1,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      ]);
      mocks.entries.mockRejectedValue(new Error("読取失敗"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      return () => {
        const logged = [...log.mock.calls];
        log.mockRestore();
        mocks.summaries.mockResolvedValue([]);
        useChatStore.setState({
          scopeAnchorId: before.scopeAnchorId,
          agentMode: before.agentMode,
          ragEnabled: before.ragEnabled,
          messages: before.messages,
        });
        // 項目の読取りで止まり、別の理由で失敗していない。
        expect(logged).toContainEqual([
          "[buildPromptForCopy] context fetch failed:",
          expect.objectContaining({
            name: "ContextPlanningError",
            message: "読取失敗",
          }),
        ]);
      };
    });

    it("複写は、返答が欠けた文を成功にしない", async () => {
      const write = vi
        .spyOn(navigator.clipboard, "writeText")
        .mockResolvedValue();
      onTestFinished(() => write.mockRestore());
      render(<ChatInput onSend={async () => false} />);
      const send = screen.getByTestId("chat-send");
      await waitFor(() => expect(send).toBeEnabled());
      fireEvent.contextMenu(send);
      if (isSummarized) {
        await waitFor(() =>
          expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
            i18next.t("chat.copyFailed"),
          ),
        );
        expect(write).not.toHaveBeenCalled();
        expect(mocks.success).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
        expect(write).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("前の返答"),
        );
        expect(mocks.error).not.toHaveBeenCalled();
      }
    });

    it("A/B は、返答が欠けた文を送らない", async () => {
      render(<ChatInput onSend={async () => false} />);
      const open = screen.getByRole("button", { name: "A/B" });
      await waitFor(() => expect(open).toBeEnabled());
      fireEvent.click(open);
      if (isSummarized) {
        await waitFor(() =>
          expect(mocks.error).toHaveBeenCalledExactlyOnceWith(
            i18next.t("abTest.buildPromptFailed"),
          ),
        );
        expect(screen.queryByRole("button", { name: "比較を実行" })).toBeNull();
        expect(mocks.dispatch).not.toHaveBeenCalled();
      } else {
        fireEvent.click(
          await screen.findByRole("button", { name: "比較を実行" }),
        );
        await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
        expect(JSON.stringify(mocks.dispatch.mock.calls)).toContain("前の返答");
      }
    });
  });

  it("呼び直しが失敗した場合は実行せず、再度確認できる", async () => {
    const { run } = await openComparison();
    build.mockRejectedValueOnce(new Error("失敗"));
    await expectBlocked(run);
    fireEvent.click(run);
    await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledTimes(2));
  });

  it("会話を替えた後は実行しない", async () => {
    const { run } = await openComparison();
    act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
    await expectBlocked(run);
  });

  it.each(["連打", "閉じる", "アンマウント", "会話を変更"])(
    "確認待ちの間に%s",
    async (change) => {
      const { run } = await openComparison();
      const original = await build.mock.results[0].value;
      let finish!: (prompt: string) => void;
      build.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      act(() => {
        fireEvent.click(run);
        if (change === "連打") fireEvent.click(run);
      });
      expect(build).toHaveBeenCalledTimes(2);
      expect(mocks.dispatch).not.toHaveBeenCalled();
      if (change === "閉じる") {
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      } else if (change === "アンマウント") {
        cleanup();
      } else if (change === "会話を変更") {
        act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
      }
      await act(async () => finish(original));
      if (change === "連打") {
        await screen.findAllByRole("button", { name: "この枠を採用" });
        expect(mocks.dispatch).toHaveBeenCalledTimes(2);
      } else {
        expect(mocks.dispatch).not.toHaveBeenCalled();
        if (change === "会話を変更")
          expect(mocks.error).toHaveBeenCalledWith(
            i18next.t("abTest.buildPromptFailed"),
          );
      }
    },
  );
});

async function compare() {
  const key = saveDraft("chat-a", "比較する下書き");
  const { run, editor, input } = await openComparison();
  fireEvent.click(run);
  const [adopt] = await screen.findAllByRole("button", {
    name: "この枠を採用",
  });
  // 採用の対象の控えは、結果を描画した後の effect で入る。ボタンが見えた直後は
  // まだのことがあり、その間の click は何も知らせずに捨てられる（負荷の高い CI で
  // append が 0 回になった）。React の保留中の仕事を流してから返す。
  await act(async () => {});
  return { adopt, editor, input, key };
}

it.each(["同じ会話で書き直す", "別の会話を開く", "下書きをそのままにする"])(
  "採用の保存が終わったときに下書きを照合する（%s）",
  async (change) => {
    const { adopt, editor, input, key } = await compare();
    let finishSave!: (ok: boolean) => void;
    mocks.append.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finishSave = resolve;
      }),
    );
    fireEvent.click(adopt);
    await waitFor(() => expect(mocks.append).toHaveBeenCalledOnce());

    let expectedKey = key;
    if (change === "同じ会話で書き直す") {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => {
        editor.commands.setContent("新しい下書き");
        fireEvent.blur(input);
      });
    } else if (change === "別の会話を開く") {
      expectedKey = saveDraft("chat-b", "別の会話の下書き");
      act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
    }
    const expected =
      change === "下書きをそのままにする"
        ? { draft: null, text: "" }
        : { draft: readChatInputDraft(expectedKey), text: editor.getText() };
    if (change !== "下書きをそのままにする") {
      expect(expected.draft).not.toBeNull();
      expect(expected.text).toBe(
        change === "別の会話を開く" ? "別の会話の下書き" : "新しい下書き",
      );
    }

    await act(async () => finishSave(true));
    // 保存の後の処理は複数の非同期の段を挟むので、成功の通知まで待つ。
    await waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
    expect(editor.getText()).toBe(expected.text);
    expect(readChatInputDraft(expectedKey)).toEqual(expected.draft);
  },
);

it("比較の会話を切り替えた場合は理由を表示し、採用を進めない", async () => {
  const { adopt } = await compare();
  mocks.append.mockResolvedValue(false);
  act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
  await act(async () => fireEvent.click(adopt));
  // 理由の通知は訳の lazy な読み込みの後に出る。出てから「何も呼ばれない」を確かめる。
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith(
      "比較を始めた会話が変わったため、採用できません。もとの会話を開いてください。",
    ),
  );
  expect(mocks.choose).not.toHaveBeenCalled();
  expect(mocks.append).not.toHaveBeenCalled();
});

// 現れた採用ボタンを、React の保留中の effect が流れる前の microtask で押す。
// act や findBy は effect を流してしまい、この窓が見えなくなる。
function clickAsSoonAsAdoptAppears() {
  return new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      const adopt = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "この枠を採用" && !button.disabled,
      );
      if (!adopt) return;
      observer.disconnect();
      fireEvent.click(adopt);
      resolve();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

it("結果が出た直後に押した採用も、捨てずに保存まで進める", async () => {
  saveDraft("chat-a", "比較する下書き");
  render(<ChatInput onSend={async () => false} />);
  const open = screen.getByRole("button", { name: "A/B" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  const run = await screen.findByRole("button", { name: "比較を実行" });
  mocks.append.mockResolvedValue(true);
  const clicked = clickAsSoonAsAdoptAppears();
  fireEvent.click(run);
  await clicked;
  await waitFor(() => expect(mocks.append).toHaveBeenCalledOnce());
});

async function adoptWithPendingDecision(slotIndex: number) {
  let decide!: (ok: boolean) => void;
  const onAdopt = vi.fn();
  const view = render(
    <AbChatDialog
      open
      onOpenChange={() => {}}
      projectId={projectId}
      basePrompt="比較する本文"
      rebuildPrompt={async () => "比較する本文"}
      isConversationCurrent={() => true}
      beforeAdopt={(targetIsCurrent) => ({
        isCurrent: targetIsCurrent,
        decision: new Promise<boolean>((resolve) => {
          decide = resolve;
        }),
      })}
      onAdopt={onAdopt}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "比較を実行" }));
  const adopt = await screen.findAllByRole("button", {
    name: "この枠を採用",
  });
  await act(async () => {
    fireEvent.click(adopt[slotIndex]);
  });
  return { decide, onAdopt, view };
}

it.each([
  ["そのまま", 1],
  ["比較を閉じる", 0],
  ["その枠を消す", 0],
] as const)(
  "判定を待つ間の変化（%s）に合わせて、採用の有無を決める",
  async (change, adoptions) => {
    const { decide, onAdopt, view } = await adoptWithPendingDecision(1);
    if (change === "比較を閉じる") view.unmount();
    if (change === "その枠を消す") {
      fireEvent.click(
        screen.getByRole("button", { name: i18next.t("abTest.removeSlot") }),
      );
    }
    await act(async () => decide(true));
    expect(mocks.choose).toHaveBeenCalledTimes(adoptions);
    expect(onAdopt).toHaveBeenCalledTimes(adoptions);
  },
);
