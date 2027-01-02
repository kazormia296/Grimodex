// @vitest-environment happy-dom
import React from "react";
import { describe, it, expect, vi, afterEach, onTestFinished } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ContextBar } from "./ContextBar";
import i18next, { ensureLocale } from "@/lib/i18n";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
} from "../context/sources/sceneContextSource";
import { createSceneTurnContextRequest } from "../context/turnContextRequest";
import { buildSystemPrompt } from "../contextBuilder";
import type { CodexEntry } from "@/features/codex/api";
import type { PinnedCodexEntryWithData } from "../chatApi";
import type { ChatPromptPreviewResult } from "../chatStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { runContextCreator } from "../contextCreatorApi";
import { useAiSettingsStore } from "../store";
import { DEFAULT_AI_SETTINGS } from "../types";
import {
  __resetDynamicModelCapsForTests,
  registerDynamicModelCaps,
} from "../agent/dynamicModelCaps";

const chatStoreMocks = vi.hoisted(() => ({
  buildPreviewPrompt: vi.fn(),
}));

vi.mock("../chatStore", () => ({
  useChatStore: vi.fn(
    (
      selector: (state: {
        buildPreviewPrompt: typeof chatStoreMocks.buildPreviewPrompt;
      }) => unknown,
    ) =>
      selector({
        buildPreviewPrompt: chatStoreMocks.buildPreviewPrompt,
      }),
  ),
}));

vi.mock("../contextCreatorApi", () => ({
  runContextCreator: vi.fn(() => Promise.resolve([])),
}));

// AnimatePresence をスタブ化: happy-dom では exit アニメーションが完了せず
// 古い要素が DOM に残り続けるため、アニメーションなしで即時削除させる
vi.mock("motion/react", async () => {
  const { createElement } = await import("react");
  type P = Record<string, unknown> & { children?: React.ReactNode };
  const el =
    (tag: string) =>
    ({
      initial: _i,
      animate: _a,
      exit: _e,
      transition: _t,
      children,
      ...rest
    }: P) =>
      createElement(tag, rest, children);
  return {
    motion: { div: el("div"), span: el("span") },
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
    useReducedMotion: () => false,
  };
});

afterEach(() => {
  useCodexStore.setState({ entries: [] });
  chatStoreMocks.buildPreviewPrompt.mockReset();
  vi.mocked(runContextCreator).mockReset().mockResolvedValue([]);
  globalThis.localStorage?.removeItem("grimodex.modelCaps.v4");
  globalThis.localStorage?.removeItem("grimodex.openrouterModelCaps.v1");
  __resetDynamicModelCapsForTests();
  useAiSettingsStore.setState({
    settings: null,
    models: [],
    modelCapsRevision: 0,
  });
});

function makeEntry(
  id: string,
  name: string,
  type = "character",
  parentId: string | null = null,
): CodexEntry {
  return {
    id,
    name,
    type,
    summary: "",
    content: "{}",
    contextMode: "auto",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    projectId: "p1",
    parentId,
    childrenBudget: "medium",
    tagsCache: null,
    aliases: null,
    excludedAliases: null,
    readings: null,
    sourceChatMessageId: null,
    notes: null,
    version: 0,
    icon: null,
  };
}

function makePinnedEntry(
  id: string,
  name: string,
  type = "character",
  withChildren = false,
): PinnedCodexEntryWithData {
  return {
    ...makeEntry(id, name, type),
    withChildren,
    pinnedType: "codex",
    pinSource: "manual",
  };
}

const defaultProps = {
  previewAuthorityKey: "workspace-a/project-a/scene-a",
  onReturnToAuto: vi.fn(),
  onRemove: vi.fn(),
  onRemoveAuto: vi.fn(),
  onPin: vi.fn(),
  pinnedCodexIds: new Set<string>(),
  pinnedSnippetIds: new Set<string>(),
  onPinEntry: vi.fn(),
  onUnpinEntry: vi.fn(),
  onTogglePinChildren: vi.fn(),
  contextTokenCount: 0,
  contextLayers: [],
  systemPrompt: "",
  model: "",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function readyPreview(
  prompt: string,
  totalTokens: number,
): ChatPromptPreviewResult {
  return {
    status: "ready",
    prompt,
    layers: [],
    totalTokens,
    contextWindowUsage: null,
    userMessage: "",
  };
}

describe("ContextBar model capability scope", () => {
  it("centers the pill row with equal vertical insets", () => {
    render(<ContextBar {...defaultProps} pinnedEntries={[]} />);
    expect(screen.getByTestId("context-bar-pills")).toHaveClass(
      "items-center",
      "pt-1",
      "pb-0.5",
    );
  });

  it("uses the provider-scoped Ollama window while no finalized override exists", () => {
    registerDynamicModelCaps(
      "ollama",
      [
        {
          id: "gemma4:latest",
          name: "Gemma 4",
          contextLength: 131_072,
          supportedParameters: ["tools"],
        },
      ],
      { ollamaEndpoint: DEFAULT_AI_SETTINGS.ollamaEndpoint },
    );
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "ollama",
        model: "gemma4:latest",
      },
      modelCapsRevision: 1,
    });

    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        contextTokenCount={1_000}
        model="gemma4:latest"
        provider="ollama"
      />,
    );

    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "1",
    );
  });

  it("does not reinterpret an explicit unknown window as the generic 8k fallback", () => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "ollama",
        model: "unknown-local:latest",
      },
    });

    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        contextTokenCount={3_282}
        contextWindowOverride={null}
        model="unknown-local:latest"
        provider="ollama"
      />,
    );

    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(
      screen.getByRole("img", {
        name: "実効コンテキスト容量が不明なため、使用率を計算できません",
      }),
    ).toHaveAttribute("data-testid", "context-window-unknown");
  });

  it("shows the full reserved request instead of only the visible context input", () => {
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        contextTokenCount={1_321}
        contextWindowOverride={4_096}
        contextWindowUsage={{
          contextTokens: 1_037,
          toolTokens: 5_591,
          envelopeTokens: 0,
          safetyMarginTokens: 32,
          inputTokens: 6_628,
          outputReservedTokens: 3_072,
          reservedTotalTokens: 9_732,
          contextWindow: 4_096,
          remainingTokens: -5_636,
          overflowTokens: 5_636,
          estimated: false,
        }}
        model="gemma4:latest"
        provider="ollama"
      />,
    );

    const tokenButton = screen.getByRole("button", {
      name: /~9,732 tokens/,
    });
    expect(tokenButton).toHaveAttribute(
      "title",
      expect.stringContaining("Agentツール 5,591"),
    );
    expect(tokenButton).toHaveAttribute(
      "title",
      expect.stringContaining("応答予約 3,072"),
    );

    const progress = screen.getByRole("progressbar", { name: /238%/ });
    expect(progress).toHaveAttribute("aria-valuenow", "100");
  });
});

describe("ContextBar グループ化", () => {
  it("chat_mention は表示中でも picker では未選択で、クリックを onPinEntry へ渡す", async () => {
    const user = userEvent.setup();
    const onPinEntry = vi.fn();
    const chatMention: PinnedCodexEntryWithData = {
      ...makeEntry("alice", "アリス"),
      withChildren: false,
      pinnedType: "codex",
      pinSource: "chat_mention",
    };
    useCodexStore.setState({
      entries: [makeEntry("alice", "アリス")],
    });
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[chatMention]}
        pinnedCodexIds={new Set()}
        onPinEntry={onPinEntry}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Codex/Snippet を Spotlight",
      }),
    );
    const checkbox = screen.getByRole("checkbox", { name: /アリス/ });
    expect(checkbox.closest("div.fixed")).toHaveClass("z-[9999]");
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);

    expect(onPinEntry).toHaveBeenCalledTimes(1);
    expect(onPinEntry).toHaveBeenCalledWith("alice", "codex");
  });

  it("scopeAnchor は picker で checked のまま変更不可になる", async () => {
    const user = userEvent.setup();
    useCodexStore.setState({
      entries: [makeEntry("alice", "アリス")],
    });
    render(
      <ContextBar
        {...defaultProps}
        scopeAnchor={{ kind: "codex", id: "alice", name: "アリス" }}
        pinnedEntries={[]}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: "Codex/Snippet を Spotlight",
      }),
    );

    const checkbox = screen.getByRole("checkbox", { name: /アリス/ });
    expect(checkbox).toBeChecked();
    expect(checkbox).toBeDisabled();
  });

  it("Spotlight が操作不能へ変わると trigger を無効化して開いた picker を閉じる", async () => {
    const user = userEvent.setup();
    useCodexStore.setState({
      entries: [makeEntry("alice", "アリス")],
    });
    const { rerender } = render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        spotlightDisabled={false}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: "Codex/Snippet を Spotlight",
    });

    await user.click(trigger);
    expect(
      screen.getByRole("checkbox", { name: /アリス/ }),
    ).toBeInTheDocument();

    rerender(
      <ContextBar {...defaultProps} pinnedEntries={[]} spotlightDisabled />,
    );

    expect(trigger).toBeDisabled();
    await waitFor(() => {
      expect(
        screen.queryByRole("checkbox", { name: /アリス/ }),
      ).not.toBeInTheDocument();
    });
  });

  it("Spotlight が操作不能へ変わると AI context creator も無効化して閉じる", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        canUseCreator
        spotlightDisabled={false}
      />,
    );
    const creatorTrigger = screen.getByRole("button", {
      name: "AIコンテキスト提案",
    });

    await user.click(creatorTrigger);
    expect(
      screen.getByPlaceholderText("コンテキストに追加するものを指示..."),
    ).toBeInTheDocument();

    rerender(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        canUseCreator
        spotlightDisabled
      />,
    );

    expect(creatorTrigger).toBeDisabled();
    await waitFor(() => {
      expect(
        screen.queryByPlaceholderText("コンテキストに追加するものを指示..."),
      ).not.toBeInTheDocument();
    });
  });

  it("AI context creator の複数選択を一つの batch として渡す", async () => {
    const user = userEvent.setup();
    const onPin = vi.fn(async () => {});
    const onPinBatch = vi.fn(async () => true);
    vi.mocked(runContextCreator).mockResolvedValueOnce([
      {
        id: "alice",
        name: "アリス",
        type: "character",
        summary: "",
        reason: "relevant",
        alreadyPinned: false,
      },
      {
        id: "bob",
        name: "ボブ",
        type: "character",
        summary: "",
        reason: "relevant",
        alreadyPinned: false,
      },
    ]);
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        canUseCreator
        onPin={onPin}
        onPinBatch={onPinBatch}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "AIコンテキスト提案" }),
    );
    const input = screen.getByPlaceholderText(
      "コンテキストに追加するものを指示...",
    );
    await user.type(input, "登場人物{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "選択を追加 (2)" }),
    );

    expect(onPinBatch).toHaveBeenCalledWith(["alice", "bob"]);
    expect(onPin).not.toHaveBeenCalled();
  });

  it("AI context creator の batch が部分失敗すると dialog を閉じない", async () => {
    const user = userEvent.setup();
    const onPinBatch = vi.fn(async () => false);
    vi.mocked(runContextCreator).mockResolvedValueOnce([
      {
        id: "alice",
        name: "アリス",
        type: "character",
        summary: "",
        reason: "relevant",
        alreadyPinned: false,
      },
    ]);
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        canUseCreator
        onPinBatch={onPinBatch}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "AIコンテキスト提案" }),
    );
    const input = screen.getByPlaceholderText(
      "コンテキストに追加するものを指示...",
    );
    await user.type(input, "登場人物{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "選択を追加 (1)" }),
    );

    expect(onPinBatch).toHaveBeenCalledWith(["alice"]);
    expect(input).toBeInTheDocument();
  });

  it("Spotlight が操作不能な間は表示済み pill の変更操作も無効化する", () => {
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[makePinnedEntry("alice", "アリス")]}
        detectedEntries={[makeEntry("bob", "ボブ")]}
        spotlightDisabled
      />,
    );

    expect(
      screen.getByRole("button", { name: "アリス を auto に戻す" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "アリス の Spotlight 解除" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "ボブ を Spotlight" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "ボブ の Spotlight 解除" }),
    ).toBeDisabled();
  });

  it("close/reopen と authority change 後の stale preview を表示・保存しない", async () => {
    const user = userEvent.setup();
    const closedRequest = deferred<ChatPromptPreviewResult>();
    const oldAuthorityRequest = deferred<ChatPromptPreviewResult>();
    const currentRequest = deferred<ChatPromptPreviewResult>();
    chatStoreMocks.buildPreviewPrompt
      .mockReturnValueOnce(closedRequest.promise)
      .mockReturnValueOnce(oldAuthorityRequest.promise)
      .mockReturnValueOnce(currentRequest.promise);

    const { rerender } = render(
      <ContextBar
        {...defaultProps}
        previewAuthorityKey="workspace-a/project-a/scene-a"
        pinnedEntries={[]}
        contextTokenCount={1}
        systemPrompt="LIVE CACHE A"
      />,
    );

    await user.click(screen.getByRole("button", { name: /~1 tokens/ }));
    expect(
      screen.getByText(/プロンプトを構築中|Building prompt/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /閉じる|Close/ }));

    await user.click(screen.getByRole("button", { name: /~1 tokens/ }));
    expect(chatStoreMocks.buildPreviewPrompt).toHaveBeenCalledTimes(2);

    rerender(
      <ContextBar
        {...defaultProps}
        previewAuthorityKey="workspace-b/project-b/scene-b"
        pinnedEntries={[]}
        contextTokenCount={2}
        systemPrompt="LIVE CACHE B"
      />,
    );
    expect(
      screen.queryByText(/システムプロンプト プレビュー|System prompt preview/),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /~2 tokens/ }));
    expect(chatStoreMocks.buildPreviewPrompt).toHaveBeenCalledTimes(3);

    await act(async () => {
      closedRequest.resolve(readyPreview("STALE CLOSED PROMPT", 10));
      oldAuthorityRequest.resolve(readyPreview("STALE AUTHORITY PROMPT", 20));
      await Promise.all([closedRequest.promise, oldAuthorityRequest.promise]);
    });

    expect(
      screen.getByText(/プロンプトを構築中|Building prompt/),
    ).toBeInTheDocument();
    expect(screen.queryByText("STALE CLOSED PROMPT")).not.toBeInTheDocument();
    expect(
      screen.queryByText("STALE AUTHORITY PROMPT"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("LIVE CACHE B")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /テンプレート保存|Save template/,
      }),
    ).not.toBeInTheDocument();

    await act(async () => {
      currentRequest.resolve(readyPreview("CURRENT PROJECT B PROMPT", 30));
      await currentRequest.promise;
    });

    expect(screen.getByText("CURRENT PROJECT B PROMPT")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /テンプレート保存|Save template/ }),
    ).toBeInTheDocument();
  });

  it("preview request の予期しない reject を unavailable で終端する", async () => {
    const user = userEvent.setup();
    chatStoreMocks.buildPreviewPrompt.mockRejectedValueOnce(
      new Error("unexpected preview failure"),
    );
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        contextTokenCount={1}
        systemPrompt="LIVE CACHE MUST NOT ESCAPE"
      />,
    );

    await user.click(screen.getByRole("button", { name: /~1 tokens/ }));

    expect(
      await screen.findByText(
        /正確なプロンプトを構築できませんでした|exact prompt could not be built/i,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("LIVE CACHE MUST NOT ESCAPE"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /テンプレート保存|Save template/,
      }),
    ).not.toBeInTheDocument();
  });

  it("renders only items selected by the materialized ContextPlan", () => {
    const selected = makePinnedEntry("selected", "Selected");
    const trimmed = makePinnedEntry("trimmed", "Trimmed");
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[selected, trimmed]}
        contextPlan={
          {
            requestId: "request-1",
            items: [
              {
                key: "codex:selected",
                kind: "codex",
                authority: "canonical",
                priority: 3,
                stability: "turn-volatile",
                trim: { mode: "atomic", minTokens: 0, maxTokens: 1 },
                provenance: { sourceType: "codex-pin", sourceId: "selected" },
                payload: {
                  kind: "codex",
                  entry: {
                    id: "selected",
                    type: "character",
                    name: "Selected",
                    summary: "",
                  },
                  includePinnedExtras: true,
                },
              },
            ],
            decisions: [
              {
                key: "codex:selected",
                status: "selected",
                reason: "within-budget",
                tokensBefore: 1,
                tokensAfter: 1,
              },
              {
                key: "codex:trimmed",
                status: "trimmed",
                reason: "budget-priority",
                tokensBefore: 1,
                tokensAfter: 0,
              },
            ],
            usage: {
              candidateTokens: 2,
              selectedTokens: 1,
              trimmedTokens: 1,
              budgetTokens: 1,
            },
            digest: "ctx-test",
          } as never
        }
      />,
    );

    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("Selected")).toBeInTheDocument();
    expect(within(pills).queryByText("Trimmed")).not.toBeInTheDocument();
  });

  it("summarizes unavailable, trimmed, and excluded decisions with compact details", async () => {
    const user = userEvent.setup();
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        contextPlan={
          {
            requestId: "request-diagnostics",
            items: [],
            decisions: [
              {
                key: "codex:hidden",
                status: "excluded",
                reason: "hidden-by-policy",
                tokensBefore: 0,
                tokensAfter: 0,
              },
              {
                key: "source:semantic-recall:SEMANTIC_RECALL_UNAVAILABLE",
                status: "unavailable",
                reason: "semantic-recall-unavailable",
                tokensBefore: 0,
                tokensAfter: 0,
              },
              {
                key: "codex:optional",
                status: "trimmed",
                reason: "budget-priority",
                tokensBefore: 42,
                tokensAfter: 0,
              },
            ],
            usage: {
              candidateTokens: 42,
              selectedTokens: 0,
              trimmedTokens: 42,
              budgetTokens: 0,
            },
            digest: "ctx-diagnostics",
          } as never
        }
      />,
    );

    const summary = screen.getByTestId("context-decision-summary");
    expect(summary).toHaveAccessibleName("3 件を除外・一部省略");
    const contextHeader = screen.getByTestId("context-bar-toggle");
    expect(contextHeader).toHaveAttribute("aria-expanded", "true");
    summary.focus();
    await user.keyboard("{Enter}");
    expect(contextHeader).toHaveAttribute("aria-expanded", "true");

    const popover = screen.getByTestId("context-decision-popover");
    expect(within(popover).getByText("取得不可: 1")).toBeInTheDocument();
    expect(within(popover).getByText("予算により除外: 1")).toBeInTheDocument();
    expect(
      within(popover).getByText("ポリシーにより対象外: 1"),
    ).toBeInTheDocument();
    expect(
      within(popover).getByText(
        "source:semantic-recall:SEMANTIC_RECALL_UNAVAILABLE",
      ),
    ).toBeInTheDocument();
    expect(within(popover).getByText(/42 → 0 tokens/)).toBeInTheDocument();
  });

  it.each([
    [
      "ja",
      4,
      "2 件を除外・一部省略",
      "古い返答 4 件",
      "送る要約に入っていません",
    ],
    [
      "en",
      4,
      "2 excluded or shortened",
      "4 older replies",
      "Not in the summary sent",
    ],
    [
      "en",
      1,
      "2 excluded or shortened",
      "1 older reply",
      "Not in the summary sent",
    ],
  ])(
    "送る要約に入っていない返答を、先頭の 1 行に出す（%s、%i 件）",
    async (language, count, heading, name, label) => {
      await ensureLocale(language);
      await i18next.changeLanguage(language);
      onTestFinished(async () => void (await i18next.changeLanguage("ja")));
      const user = userEvent.setup();
      render(
        <ContextBar
          {...defaultProps}
          pinnedEntries={[]}
          contextPlan={
            {
              requestId: "request-replies",
              items: [],
              decisions: [
                {
                  key: "scene:夜明け前",
                  status: "trimmed",
                  reason: "budget-priority",
                  tokensBefore: 90_000,
                  tokensAfter: 60_000,
                },
                {
                  key: "conversation:older-replies",
                  status: "excluded",
                  reason: "missing-from-summary",
                  tokensBefore: 0,
                  tokensAfter: 0,
                  count,
                },
              ],
              usage: {
                candidateTokens: 0,
                selectedTokens: 0,
                trimmedTokens: 0,
                budgetTokens: 0,
              },
              digest: "ctx-replies",
            } as never
          }
        />,
      );
      const summary = screen.getByTestId("context-decision-summary");
      expect(summary).toHaveAccessibleName(heading);
      await user.click(summary);
      const popover = screen.getByTestId("context-decision-popover");
      const [first, second] = within(popover).getAllByRole("listitem");
      expect(
        [...first!.querySelectorAll("span")].map((e) => e.textContent),
      ).toEqual([name, label]);
      // 内部の名前と、分からない token の数は出さない。
      expect(first!.textContent).toBe(`${name}${label}`);
      expect(second).toHaveTextContent("scene:夜明け前");
      // 見出しの件数には足し、種類ごとの内訳には足さない。
      expect(
        within(popover)
          .getAllByText(/: \d+$/)
          .map(({ textContent }) => textContent),
      ).toEqual([`${i18next.t("chat.context.decisionShortened")}: 1`]);
    },
  );

  it("送る要約に入っていない返答だけの時は、種類ごとの内訳を出さない", async () => {
    const user = userEvent.setup();
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        contextPlan={
          {
            requestId: "request-replies-only",
            items: [],
            decisions: [
              {
                key: "conversation:older-replies",
                status: "excluded",
                reason: "missing-from-summary",
                tokensBefore: 0,
                tokensAfter: 0,
                count: 4,
              },
            ],
            usage: {
              candidateTokens: 0,
              selectedTokens: 0,
              trimmedTokens: 0,
              budgetTokens: 0,
            },
            digest: "ctx-replies-only",
          } as never
        }
      />,
    );
    const summary = screen.getByTestId("context-decision-summary");
    expect(summary).toHaveAccessibleName("1 件を除外・一部省略");
    await user.click(summary);
    const popover = screen.getByTestId("context-decision-popover");
    const list = within(popover).getByRole("list");
    expect(list).toHaveTextContent(/^古い返答 4 件送る要約に入っていません$/);
    expect(list.previousElementSibling).toHaveTextContent(
      i18next.t("chat.context.decisionSummaryTitle"),
    );
  });

  it.each([
    [
      "前を切って末尾を送った",
      "ja",
      60_000,
      "予算により前を省略",
      ["取得不可: 1", "予算により前を省略: 1", "予算により除外: 9"],
    ],
    [
      "本文を全部切った",
      "ja",
      0,
      "予算により除外",
      ["取得不可: 1", "予算により除外: 10"],
    ],
    [
      "英語の画面で、前を切った",
      "en",
      60_000,
      "Trimmed by budget",
      ["Unavailable: 1", "Trimmed by budget: 10"],
    ],
  ])(
    "%s場面を、削った物が 8 件を超えても先頭に出す",
    async (_, language, after, label, counts) => {
      await ensureLocale(language);
      await i18next.changeLanguage(language);
      onTestFinished(async () => void (await i18next.changeLanguage("ja")));
      const user = userEvent.setup();
      const trimmed = (key: string, tokensAfter: number) => ({
        key,
        status: "trimmed",
        reason: "budget-priority",
        tokensBefore: 90_000,
        tokensAfter,
      });
      render(
        <ContextBar
          {...defaultProps}
          pinnedEntries={[]}
          contextPlan={
            {
              requestId: "request-scene",
              items: [],
              decisions: [
                ...Array.from({ length: 9 }, (_, n) =>
                  trimmed(`codex:${n}`, 0),
                ),
                { ...trimmed("source:notes", 0), status: "unavailable" },
                trimmed("scene:夜明け前", after),
              ],
              usage: {
                candidateTokens: 0,
                selectedTokens: 0,
                trimmedTokens: 0,
                budgetTokens: 0,
              },
              digest: "ctx-scene",
            } as never
          }
        />,
      );
      await user.click(screen.getByTestId("context-decision-summary"));
      const popover = screen.getByTestId("context-decision-popover");
      const [first, second] = within(popover).getAllByRole("listitem");
      expect(first).toHaveTextContent("scene:夜明け前");
      expect(first).toHaveTextContent(label);
      expect(first).toHaveTextContent(`90000 → ${after} tokens`);
      expect(second).toHaveTextContent("source:notes");
      expect(
        within(popover)
          .getAllByText(/: \d+$/)
          .map(({ textContent }) => textContent),
      ).toEqual(counts);
    },
  );

  describe("policy-hidden の補足（DR-MP4-46、Q-G3）", () => {
    const planWith = (reason: string) =>
      ({
        requestId: "request-policy",
        items: [],
        decisions: [
          {
            key: "codex:entry-1",
            status: "excluded",
            reason,
            tokensBefore: 0,
            tokensAfter: 0,
          },
        ],
        usage: {
          candidateTokens: 0,
          selectedTokens: 0,
          trimmedTokens: 0,
          budgetTokens: 0,
        },
        digest: "ctx-policy",
      }) as never;

    it("policy-hidden の行があるとき、Codex 自身の設定を原因として示す補足が出る", async () => {
      const user = userEvent.setup();
      render(
        <ContextBar
          {...defaultProps}
          pinnedEntries={[]}
          contextPlan={planWith("policy-hidden")}
        />,
      );
      await user.click(screen.getByTestId("context-decision-summary"));
      const popover = screen.getByTestId("context-decision-popover");
      expect(
        within(popover).getByText(/policy-hidden · 0/),
      ).toBeInTheDocument();
      const hint = within(popover).getByTestId(
        "context-decision-policy-hidden-hint",
      );
      expect(hint).toHaveTextContent(
        "AI に渡らない Codex には、「AI から除外」にしたものがあります。量の上限で外れたものもあります。",
      );
    });

    it("policy-hidden 以外の理由だけなら補足は出ない", async () => {
      const user = userEvent.setup();
      render(
        <ContextBar
          {...defaultProps}
          pinnedEntries={[]}
          contextPlan={planWith("policy-suppress")}
        />,
      );
      await user.click(screen.getByTestId("context-decision-summary"));
      expect(
        screen.queryByTestId("context-decision-policy-hidden-hint"),
      ).not.toBeInTheDocument();
    });
  });

  it("keeps header actions independent from the collapse button", async () => {
    const user = userEvent.setup();
    const onCreateLinkedSession = vi.fn();
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        summaryCount={4}
        onCreateLinkedSession={onCreateLinkedSession}
      />,
    );

    const contextBar = screen.getByTestId("context-bar");
    const contextHeader = within(contextBar).getByTestId("context-bar-toggle");
    expect(contextHeader).toHaveAttribute("aria-expanded", "true");
    const createSession = within(contextBar).getByRole("button", {
      name: "4 回要約済み — 新セッション推奨",
    });
    createSession.focus();
    await user.keyboard("{Enter}");

    expect(onCreateLinkedSession).toHaveBeenCalledTimes(1);
    expect(contextHeader).toHaveAttribute("aria-expanded", "true");
  });

  it("6件以下では個別ピルを表示する", () => {
    const entries = Array.from({ length: 6 }, (_, i) =>
      makePinnedEntry(`e${i}`, `エントリ${i}`),
    );
    render(<ContextBar {...defaultProps} pinnedEntries={entries} />);
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("エントリ0")).toBeInTheDocument();
    expect(within(pills).getByText("エントリ5")).toBeInTheDocument();
    // グループピルは表示されない
    expect(within(pills).queryByText(/▾/)).not.toBeInTheDocument();
  });

  it.each(["mentioned", "always"])(
    "一覧読込後も %s ピルのホバーはプロンプトと同じ Phase 概要を表示する",
    async (mode) => {
      const user = userEvent.setup();
      const base = {
        ...makeEntry("c", "対象"),
        contextMode: mode,
        summary: "基点の概要",
        icon: "data:image/webp;base64,AA==",
      };
      const plain = '{"type":"doc"}';
      const child = {
        ...makeEntry("child", "子", "character", base.id),
        contextMode: "mentioned",
        summary: "子の基点",
      };
      const input = {
        ...makeEntry("input", "入力"),
        contextMode: "mentioned",
        summary: "入力の基点",
        content: summaryDocFromPlain("入力本文"),
      };
      const fillers =
        mode === "always"
          ? Array.from({ length: 6 }, (_, i) => ({
              ...makePinnedEntry(`p${i}`, `別${i}`),
              contextMode: "mentioned",
            }))
          : [];
      const entries = [base, child, input, ...fillers];
      useCodexStore.setState({ entries });
      const scene = {
        id: "s",
        title: "場面",
        content: mode === "mentioned" ? base.name : "乙",
      };
      const req = createSceneTurnContextRequest({
        purpose: "live",
        requestId: "r",
        projectId: base.projectId,
        sessionId: null,
        sceneId: scene.id,
        sourceSnapshot: {
          scene,
          project: { title: "P", language: "en" },
          prefetchedCodexEntries: entries,
        },
        mode: "chat",
        route: null,
        budget: { contextWindow: 16384, deliveryMode: "plain" },
        messages: [],
        outgoingUserMessage: "",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        inputPinnedEntryIds: [],
        excludedAutoEntryIds: [],
        sessionStableCodexIds: [],
        includeBodies: true,
        map: { enabled: false, boardId: null, activeBoardId: null },
        activeTab: null,
        settings: {
          injectBeats: false,
          chronicleEnabled: false,
          semanticRecallEnabled: false,
          episodicRecallEnabled: false,
          hybridRecallEnabled: false,
          semanticRerankerMode: "off",
          customChatInstruction: "",
        },
        trackRecallPromote: false,
      });
      const parentPin = {
        ...makePinnedEntry(base.id, base.name, base.type, true),
        ...base,
      };
      const inputPin = {
        ...makePinnedEntry(input.id, input.name),
        ...input,
        pinSource: "chat_mention" as const,
      };
      const phaseText = new Map([
        [base.id, plain],
        [child.id, "子の段階"],
        [input.id, mode === "always" ? "" : '{"type":"doc","id":"入力"}'],
      ]);
      const deps = createSceneContextSourceDeps({
        listPinnedCodex: async () => [parentPin, ...fillers],
        getTemporalResolution: () => ({
          sceneTimeIndex: {
            ...buildSceneTimeIndex([]),
            readingOrder: new Map([[scene.id, 0]]),
            liveSceneCount: 1,
          },
          resolutionMode: "reading",
        }),
        findMentionedEntries: async (text, entries) =>
          entries.filter((e) => text.includes(e.name)),
        listPhases: async () =>
          Array.from(phaseText, ([entryId, text]) => ({
            id: `p-${entryId}`,
            entryId,
            anchorNodeId: scene.id,
            label: "段階",
            summaryOverride: summaryDocFromPlain(text),
            contentOverride: null,
            contextModeOverride: null,
            version: 0,
            createdAt: base.createdAt,
            updatedAt: base.updatedAt,
          })),
      });
      const result = await collectSceneContext(req, deps);
      const { prompt } = buildSystemPrompt(result.promptInput);
      expect(prompt).toContain(`Summary: ${plain}`);
      expect(prompt).not.toContain(base.summary);
      const grouped = mode === "always";
      const onPin = vi.fn();
      const { rerender } = render(
        <ContextBar
          {...defaultProps}
          detectedEntries={result.detectedEntries}
          alwaysEntries={result.alwaysEntries}
          onPin={onPin}
          pinnedEntries={fillers}
        />,
      );
      const pills = within(screen.getByTestId("pills-visible"));
      if (grouped) {
        await user.click(pills.getByRole("button", { name: /キャラクター/ }));
        await user.hover(
          within(screen.getByTestId("group-popup")).getByRole("button", {
            name: base.name,
          }),
        );
      } else {
        await user.hover(pills.getByTitle(base.name));
      }
      expect(screen.getByText(plain)).toBeVisible();
      expect(screen.queryByText(base.summary)).not.toBeInTheDocument();
      expect(screen.getByRole("presentation")).toHaveAttribute(
        "src",
        base.icon,
      );

      const list = grouped ? within(screen.getByTestId("group-popup")) : pills;
      await user.click(list.getByRole("button", { name: "対象 を Spotlight" }));
      expect(onPin).toHaveBeenCalledWith(base.id);
      const refreshPins = async () => {
        const pinned = await collectSceneContext(
          { ...req, sessionId: "session", inputPinnedEntryIds: [input.id] },
          deps,
        );
        const built = buildSystemPrompt(pinned.promptInput);
        rerender(
          <ContextBar
            {...defaultProps}
            contextPlan={built.contextPlan}
            detectedEntries={pinned.detectedEntries.filter(
              (e) => e.id !== input.id,
            )}
            alwaysEntries={pinned.alwaysEntries}
            pinnedEntries={[parentPin, inputPin, ...fillers]}
          />,
        );
        return built;
      };
      const built = await refreshPins();
      for (const entry of [base, input, child]) {
        const expected = phaseText.get(entry.id) || "入力本文";
        expect(built.prompt).toContain(`Summary: ${expected}`);
        expect(built.prompt).not.toContain(entry.summary);
        const button = grouped
          ? list.getByRole("button", { name: entry.name })
          : list.getByTitle(entry.name);
        await user.hover(button);
        expect(screen.getByText(expected)).toBeVisible();
        expect(screen.queryByText(entry.summary)).not.toBeInTheDocument();
        if (entry === child) {
          // ホバーしたまま明示的な空に切替。古い概要も Base への逆戻りも不可。
          phaseText.set(child.id, "");
          const next = await refreshPins();
          expect(next.prompt).not.toContain(expected);
          expect(
            screen.getByRole("button", { name: "Open in Codex" }),
          ).toBeVisible();
          expect(screen.queryByText(expected)).not.toBeInTheDocument();
          expect(screen.queryByText(child.summary)).not.toBeInTheDocument();
        }
        await user.unhover(button);
        // 混雑時は概要が閉じるまでが既定の 1 秒を超える。
        await waitFor(
          () => expect(screen.queryByText(expected)).not.toBeInTheDocument(),
          { timeout: 5000 },
        );
      }
    },
    // 上の 5 秒の待ちを 3 回まわすので、その合計に余りを持たせる（CI の既定と同じ 30 秒）。
    30_000,
  );

  it("7件以上ではグループ化ピルを表示する", () => {
    const entries = [
      ...Array.from({ length: 5 }, (_, i) =>
        makePinnedEntry(`c${i}`, `キャラ${i}`, "character"),
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        makePinnedEntry(`l${i}`, `場所${i}`, "location"),
      ),
    ];
    render(<ContextBar {...defaultProps} pinnedEntries={entries} />);
    const pills = screen.getByTestId("pills-visible");
    // グループピルが表示される
    expect(
      within(pills).getByRole("button", { name: /キャラクター/ }),
    ).toBeInTheDocument();
    expect(
      within(pills).getByRole("button", { name: /場所/ }),
    ).toBeInTheDocument();
    // 個別エントリ名は非表示
    expect(within(pills).queryByText("キャラ0")).not.toBeInTheDocument();
  });

  it("グループピルクリックで個別エントリが展開される", async () => {
    const user = userEvent.setup();
    const entries = [
      ...Array.from({ length: 5 }, (_, i) =>
        makePinnedEntry(`c${i}`, `キャラ${i}`, "character"),
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        makePinnedEntry(`l${i}`, `場所${i}`, "location"),
      ),
    ];
    render(<ContextBar {...defaultProps} pinnedEntries={entries} />);
    const pills = screen.getByTestId("pills-visible");
    await user.click(
      within(pills).getByRole("button", { name: /キャラクター/ }),
    );
    const popup = screen.getByTestId("group-popup");
    expect(within(popup).getByText("キャラ0")).toBeInTheDocument();
    // 場所グループはまだ折りたたみ
    expect(within(pills).queryByText("場所0")).not.toBeInTheDocument();
  });

  it("別グループクリックで前のポップオーバーが閉じ新しいポップオーバーが開く", async () => {
    const user = userEvent.setup();
    const entries = [
      ...Array.from({ length: 5 }, (_, i) =>
        makePinnedEntry(`c${i}`, `キャラ${i}`, "character"),
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        makePinnedEntry(`l${i}`, `場所${i}`, "location"),
      ),
    ];
    render(<ContextBar {...defaultProps} pinnedEntries={entries} />);
    const pills = screen.getByTestId("pills-visible");
    await user.click(
      within(pills).getByRole("button", { name: /キャラクター/ }),
    );
    expect(
      within(screen.getByTestId("group-popup")).getByText("キャラ0"),
    ).toBeInTheDocument();
    await user.click(within(pills).getByRole("button", { name: /場所/ }));
    const popup = screen.getByTestId("group-popup");
    expect(within(popup).getByText("場所0")).toBeInTheDocument();
    // キャラクターグループのポップオーバーは閉じている
    expect(within(popup).queryByText("キャラ0")).not.toBeInTheDocument();
  });

  it("0件のグループは表示しない", () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      makePinnedEntry(`c${i}`, `キャラ${i}`, "character"),
    );
    render(<ContextBar {...defaultProps} pinnedEntries={entries} />);
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText(/キャラクター/)).toBeInTheDocument();
    expect(within(pills).queryByText(/場所/)).not.toBeInTheDocument();
  });
});

describe("ContextBar 子エントリピル表示 (非グループモード)", () => {
  it("withChildren=false のエントリは子エントリピルを表示しない", () => {
    const parent = makePinnedEntry("p1", "親キャラ", "character", false);
    useCodexStore.setState({
      entries: [makeEntry("c1", "子キャラ", "character", "p1")],
    });
    render(<ContextBar {...defaultProps} pinnedEntries={[parent]} />);
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("親キャラ")).toBeInTheDocument();
    expect(within(pills).queryByText("子キャラ")).not.toBeInTheDocument();
  });

  it("withChildren=true のエントリは子エントリを通常ピルと同スタイルで via 表示する", () => {
    const parent = makePinnedEntry("p1", "親キャラ", "character", true);
    useCodexStore.setState({
      entries: [makeEntry("c1", "子キャラ", "character", "p1")],
    });
    render(<ContextBar {...defaultProps} pinnedEntries={[parent]} />);
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("親キャラ")).toBeInTheDocument();
    expect(within(pills).getByText("子キャラ")).toBeInTheDocument();
    expect(within(pills).getByText(/親キャラ 由来/)).toBeInTheDocument();
  });

  it("withChildren=true でも子がいなければ子ピルは表示されない", () => {
    const parent = makePinnedEntry("p1", "親キャラ", "character", true);
    useCodexStore.setState({ entries: [] });
    render(<ContextBar {...defaultProps} pinnedEntries={[parent]} />);
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("親キャラ")).toBeInTheDocument();
    expect(within(pills).queryByText(/親キャラ 由来/)).not.toBeInTheDocument();
  });

  it("chat_mention (input-detected) エントリは子ピルへ自動展開しない", () => {
    const parent: PinnedCodexEntryWithData = {
      ...makeEntry("p1", "検出キャラ"),
      withChildren: false,
      pinnedType: "codex",
      pinSource: "chat_mention",
    };
    useCodexStore.setState({
      entries: [makeEntry("c1", "子キャラ", "character", "p1")],
    });
    render(<ContextBar {...defaultProps} pinnedEntries={[parent]} />);
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("検出キャラ")).toBeInTheDocument();
    expect(within(pills).queryByText("子キャラ")).not.toBeInTheDocument();
    expect(
      within(pills).queryByText(/検出キャラ 由来/),
    ).not.toBeInTheDocument();
  });

  it("子エントリが既に pinnedEntries に含まれる場合は via 表示しない（重複排除）", () => {
    const parent = makePinnedEntry("p1", "親キャラ", "character", true);
    const childAsPinned = makePinnedEntry("c1", "子キャラ", "character", false);
    useCodexStore.setState({
      entries: [makeEntry("c1", "子キャラ", "character", "p1")],
    });
    render(
      <ContextBar {...defaultProps} pinnedEntries={[parent, childAsPinned]} />,
    );
    // 子キャラはピン済みとして表示されるが via ラベルは付かない
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getAllByText("子キャラ")).toHaveLength(1);
    expect(within(pills).queryByText(/親キャラ 由来/)).not.toBeInTheDocument();
  });

  it("onDismissViaChild が渡された場合、via子エントリに X ボタンが表示される", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup();
    const onDismissViaChild = vi.fn();
    const parent = makePinnedEntry("p1", "親キャラ", "character", true);
    useCodexStore.setState({
      entries: [makeEntry("c1", "子キャラ", "character", "p1")],
    });
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[parent]}
        onDismissViaChild={onDismissViaChild}
      />,
    );
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText("子キャラ")).toBeInTheDocument();
    const dismissBtn = within(pills).getByRole("button", {
      name: /子キャラ の Spotlight 解除/,
    });
    await user.click(dismissBtn);
    expect(onDismissViaChild).toHaveBeenCalledWith("c1");
  });
});

describe("ContextBar outline chip (Phase 4 後続)", () => {
  it("projectOutline が空なら chip を表示しない", () => {
    render(<ContextBar {...defaultProps} pinnedEntries={[]} />);
    const pills = screen.getByTestId("pills-visible");
    expect(
      within(pills).queryByText(/プロジェクトのアウトライン/),
    ).not.toBeInTheDocument();
  });

  it("projectOutline が渡されると chip が表示される", () => {
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        projectOutline="全3部構成。テーマは復讐の代償。"
      />,
    );
    const pills = screen.getByTestId("pills-visible");
    expect(
      within(pills).getByText("プロジェクトのアウトライン"),
    ).toBeInTheDocument();
  });

  it("chapterOutlines が祖先順で全件 chip 表示される", () => {
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        chapterOutlines={[
          { title: "第1部", outline: "outermost" },
          { title: "第3章", outline: "innermost" },
        ]}
      />,
    );
    const pills = screen.getByTestId("pills-visible");
    expect(within(pills).getByText(/第1部/)).toBeInTheDocument();
    expect(within(pills).getByText(/第3章/)).toBeInTheDocument();
  });

  it("chip クリックで outline 全文の popover が開く", async () => {
    const user = userEvent.setup();
    render(
      <ContextBar
        {...defaultProps}
        pinnedEntries={[]}
        projectOutline="全3部構成。テーマは復讐の代償。"
      />,
    );
    const pills = screen.getByTestId("pills-visible");
    await user.click(within(pills).getByText("プロジェクトのアウトライン"));
    expect(
      screen.getByText("全3部構成。テーマは復讐の代償。"),
    ).toBeInTheDocument();
  });
});
