// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { createInstance } from "i18next";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { notifyCodexRelationsChanged } from "@/features/codex/codexRelationEvents";
import { star } from "../figure/chatFigure.fixture";
import { toast } from "sonner";
import { ChatMessage } from "./ChatMessage";
import type { ToolCallRecord } from "../agent/agentTypes";
import type { ChatMessage as ChatMessageType } from "../chatTypes";
import {
  handleCopyWithAttribution,
  copyChatMessageWithAttribution,
} from "@/lib/clipboardAttribution";

// --- clipboard producers: spy so we can assert the source passed in ---
vi.mock("@/lib/clipboardAttribution", () => ({
  handleCopyWithAttribution: vi.fn(),
  copyChatMessageWithAttribution: vi.fn(() => Promise.resolve()),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// --- strip heavy / irrelevant rendering deps ---
vi.mock("react-markdown", () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("remark-gfm", () => ({ default: () => ({}) }));
const translate = vi.hoisted(() => vi.fn((key: string) => key));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: translate }),
}));
vi.mock("@/lib/perfLog", () => ({ recordMark: vi.fn() }));

// Surface onInsert as a clickable button so we can assert the inserted text is
// stripped of pseudo tool markup (editor-insert leak matters for a writing tool).
vi.mock("./ChatMessageActions", () => ({
  ChatMessageActions: ({
    onInsert,
    onCopy,
    onRegenerate,
    onDelete,
  }: {
    onInsert?: () => void;
    onCopy?: () => void;
    onRegenerate?: (messageId: string) => void;
    onDelete?: (messageId: string) => void;
  }) => (
    <>
      {onCopy && (
        <button type="button" data-testid="copy-btn" onClick={onCopy}>
          copy message
        </button>
      )}
      {onDelete ? (
        <button
          type="button"
          data-testid="delete-btn"
          onClick={() => onDelete("m1")}
        >
          delete
        </button>
      ) : null}
      {onInsert ? (
        <button type="button" data-testid="insert-btn" onClick={onInsert}>
          insert
        </button>
      ) : null}
      {onRegenerate ? (
        <button
          type="button"
          data-testid="regenerate-btn"
          onClick={() => onRegenerate("m1")}
        >
          regenerate
        </button>
      ) : null}
    </>
  ),
}));
vi.mock("./MessageBadge", () => ({
  MessageBadge: ({ stopReason }: { stopReason?: "approval_timeout" }) =>
    stopReason && <span data-testid="stop-reason">{stopReason}</span>,
}));
vi.mock("@/features/commands/uiOperationUndo", () => ({
  useUiUndoStore: (
    select: (state: { entries: Record<string, never> }) => unknown,
  ) => select({ entries: {} }),
}));
vi.mock("../page/ChatPageFrame", () => ({ ChatPageFrame: () => null }));
vi.mock("../figure/prepareFigureAttachment", () => ({
  lastDisplay: () => null,
}));
vi.mock("./SettingProposalCard", () => ({
  SettingProposalCard: ({ proposal }: { proposal: { id: string } }) => (
    <div data-testid={`proposal-card-${proposal.id}`} />
  ),
}));
vi.mock("./ThinkingBlock", () => ({ ThinkingBlock: () => null }));
vi.mock("./SummaryBlock", () => ({ SummaryBlock: () => null }));
// Surface the SelectionToolbar's onCopy callback as a clickable button so we
// can assert it routes through copyChatMessageWithAttribution (not bare writeText).
vi.mock("./SelectionToolbar", () => ({
  SelectionToolbar: ({ onCopy }: { onCopy: (text: string) => void }) => (
    <button
      type="button"
      data-testid="selection-copy"
      onClick={() => onCopy("選択テキスト")}
    >
      copy
    </button>
  ),
}));

vi.mock("@/features/chat/hooks/useCodexMarkdownComponents", () => ({
  useCodexMarkdownComponents: () => ({}),
}));
// Truthy selectionInfo so the assistant SelectionToolbar renders.
vi.mock("@/features/chat/hooks/useTextSelection", () => ({
  useTextSelection: () => ({ selectionInfo: { text: "選択テキスト" } }),
}));
vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ showGhostPreview: vi.fn(), clearGhostPreview: vi.fn() }),
}));
const chatState = vi.hoisted(() => ({
  messages: [] as Array<Record<string, unknown>>,
}));
vi.mock("../chatStore", () => ({
  useChatStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ agentMode: false, messages: chatState.messages }),
}));
vi.mock("../store", () => ({
  useAiSettingsStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      settings: {
        provider: "anthropic",
        model: "claude-x",
        ollamaEndpoint: "http://localhost:11434",
      },
      chatModelOverride: null,
      chatProviderOverride: null,
      chatModelVariantOverride: null,
      chatEndpointIdOverride: null,
      modelCapsRevision: 0,
    }),
}));
vi.mock("../modelRouting", () => ({
  resolveRolePathConfig: () => undefined,
  roleSettingKey: (role: string) => `aiModel.role.${role}`,
  ROLE_PROVIDERS_KEY: "aiModel.roleProviders",
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ get: () => "" }),
}));

const fakeMsg = (
  overrides: Partial<ChatMessageType> = {},
): ChatMessageType => ({
  id: "m1",
  sessionId: "s1",
  role: "assistant",
  content: "本文テキスト",
  model: "claude-x",
  metadata: null,
  createdAt: "2026-01-01T00:00:00Z",
  ...overrides,
});

function renderMsg(
  overrides: Partial<ChatMessageType> = {},
  onInsert: (content: string, id: string) => void = vi.fn(),
) {
  return render(
    <ChatMessage
      msg={fakeMsg(overrides)}
      isStreaming={false}
      onInsert={onInsert}
    />,
  );
}

const { listRelations, openEntry, targets } = vi.hoisted(() => ({
  listRelations: vi.fn(),
  openEntry: vi.fn(async () => {}),
  targets: [
    { id: "entry-0", name: "現在名", type: "person", contextMode: "hidden" },
    { id: "entry-1", name: "相手", type: "person" },
  ],
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getLoadedProjectId: () => "project",
  getProjectRevision: () => 1,
  subscribeCurrentProjectChange: () => () => {},
}));
vi.mock("@/features/codex/codexRelationApi", () => ({
  listCodexRelations: listRelations,
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: (select: (state: unknown) => unknown) =>
    select({
      completionTargets: targets,
      completionTargetsProjectId: "project",
    }),
}));
vi.mock("@/features/editor/codexHighlightStore", () => ({
  useCodexHighlightStore: (select: (state: unknown) => unknown) =>
    select({ typeColorMap: { person: { fg: "#123456" } } }),
}));
vi.mock("@/features/codex/multiwindow/codexSelectionRouting", () => ({
  requestOpenInCodex: openEntry,
}));

it("ページの読み込み中も失敗後も返事の本文を表示する", async () => {
  let fail!: (error: Error) => void;
  const load = vi.fn(
    () =>
      new Promise<never>((_, reject) => {
        fail = reject;
      }),
  );
  vi.doMock("../page/ChatPageCard", load);
  try {
    const view = renderMsg();
    expect(load).not.toHaveBeenCalled();
    view.unmount();
    renderMsg({
      metadata: JSON.stringify({
        tool_calls: [{ name: "show_page", page: {} }],
      }),
    });
    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(screen.getByText("本文テキスト")).toBeTruthy();
    await act(async () => {
      fail(new Error("chunk unavailable"));
      await vi.dynamicImportSettled();
    });
    expect(screen.getByText("本文テキスト")).toBeTruthy();
  } finally {
    vi.doUnmock("../page/ChatPageCard");
  }
});

describe("ChatMessage — 関係図", () => {
  const diagram = star(3);
  const figure = {
    ...diagram,
    edges: [{ ...diagram.edges[0], label: "友人" }],
    note: "<b>注記</b>",
  };
  const record = { name: "show_figure", figure };
  const relation = {
    fromCodexId: "entry-0",
    toCodexId: "entry-1",
    directionality: "directed",
    label: "友人",
    inverseLabel: null,
  };

  // 図のカードは遅延の読込み。混んだ機械では 1 回目が待ちの上限を超えるので、
  // 先に読んでおく。
  beforeAll(async () => {
    await import("../figure/ChatFigureCard");
  }, 60_000);

  it("検査に通る記録だけを描き、注記と現在の項目を表示し、項目を開く", async () => {
    listRelations.mockResolvedValue([]);
    renderMsg({
      metadata: JSON.stringify({
        tool_calls: [
          { ...record, name: "other" },
          { name: "show_figure" },
          { ...record, figure: { ...figure, note: { text: "invalid" } } },
          record,
        ],
      }),
    });
    // 混んだ機械では描画と役割の検索も遅いので、既定の上限より長く待つ。
    const svg = await screen.findByRole("group", {}, { timeout: 10_000 });
    expect(screen.getAllByText("chat.userQuestion.aiGenerated")).toHaveLength(
      1,
    );
    expect(screen.getByText(figure.note).closest(".chat-figure")).toBeNull();
    expect(
      screen.getByText("chat.userQuestion.aiGenerated").closest(".chat-figure"),
    ).toBeNull();
    expect(screen.getByText(/項目2.*chatFigure.missingEntry/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /項目2/ })).toBeNull();
    const current = screen.getByRole("button", { name: "現在名" });
    expect(current.querySelector("g")?.getAttribute("style")).toContain(
      "#123456",
    );
    fireEvent.click(current);
    expect(openEntry).toHaveBeenCalledWith("entry-0");
    await waitFor(() =>
      expect(
        svg.querySelector("path[stroke]")?.getAttribute("stroke-dasharray"),
      ).toBe("6 4"),
    );
    expect(listRelations).toHaveBeenCalledTimes(1);
    expect(listRelations).toHaveBeenCalledWith("project");
  }, 60_000);

  it("関係の変更を反映し、取得失敗時や古い応答では線と一覧を分類しない", async () => {
    listRelations.mockResolvedValueOnce([relation]);
    renderMsg({ metadata: JSON.stringify({ tool_calls: [record] }) });
    const svg = await screen.findByRole("group");
    fireEvent.click(screen.getByText("chatFigure.textView"));
    expect(await screen.findByText(/chatFigure.registered/)).toBeTruthy();
    const line = svg.querySelector("path[stroke]")!;
    expect(line.getAttribute("stroke-dasharray")).toBeNull();
    await act(() => notifyCodexRelationsChanged("other-project"));
    expect(screen.getByText(/chatFigure.registered/)).toBeTruthy();
    listRelations.mockResolvedValueOnce([]);
    await act(() => notifyCodexRelationsChanged("project"));
    expect(screen.getByText(/chatFigure.aiRead/)).toBeTruthy();
    expect(line.getAttribute("stroke-dasharray")).toBe("6 4");

    let finish!: (rows: unknown[]) => void;
    listRelations.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(() => notifyCodexRelationsChanged("project"));
    expect(screen.getByText(/chatFigure.aiRead/)).toBeTruthy();
    expect(line.getAttribute("stroke-dasharray")).toBe("6 4");
    listRelations.mockRejectedValueOnce(new Error("unavailable"));
    await act(() => notifyCodexRelationsChanged("project"));
    await act(() => finish([relation]));
    expect(screen.queryByText(/chatFigure\.(aiRead|registered)/)).toBeNull();
    expect(screen.getByText(/現在名 → 相手: 友人/)).toBeTruthy();
    expect(line.getAttribute("stroke-dasharray")).toBe("2 4");
  });

  it("読み込み後に図表の注記とページの見出しを表示する", async () => {
    const page = {
      version: 1,
      kind: "html",
      title: "航路",
      summary: "島への道",
      html: "<p>海</p>",
      refs: [],
    };
    // 失敗時に React.lazy が保持した空のカードを引き継がない。
    vi.resetModules();
    const { ChatMessage } = await import("./ChatMessage");
    const msg = fakeMsg({
      metadata: JSON.stringify({
        tool_calls: [record, { name: "show_page", page }],
      }),
    });
    vi.stubGlobal("location", { protocol: "app:", host: "bundle" });
    try {
      listRelations.mockResolvedValue([]);
      render(<ChatMessage msg={msg} isStreaming={false} onInsert={vi.fn()} />);
      // resetModules の後は 2 つのカードを読み直すので、長く待つ。
      expect(
        await screen.findByText(figure.note, {}, { timeout: 10_000 }),
      ).toBeInTheDocument();
      expect(
        await screen.findByRole(
          "heading",
          { name: page.title },
          { timeout: 10_000 },
        ),
      ).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

const LEAKED_CONTENT =
  "検索を行います。\n" +
  '<tool_call>\n{"name": "web_search", "arguments": {"query": "雨ざらし 意味"}}\n</tool_call>\n' +
  '<tool_response>\n{"success": true, "results": []}\n</tool_response>\n' +
  "検索結果をお伝えします。";

describe("ChatMessage — コピー時の Authorship 伝搬", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(copyChatMessageWithAttribution).mockResolvedValue(undefined);
  });

  it("assistant メッセージのネイティブ copy は source='ai' を注入する", () => {
    renderMsg({ id: "m1", role: "assistant" });
    fireEvent.copy(screen.getByTestId("chat-message-m1"));
    expect(handleCopyWithAttribution).toHaveBeenCalledWith(
      expect.anything(),
      "ai",
    );
  });

  it("user メッセージのネイティブ copy は source='human' を注入する", () => {
    renderMsg({ id: "m2", role: "user" });
    fireEvent.copy(screen.getByTestId("chat-message-m2"));
    expect(handleCopyWithAttribution).toHaveBeenCalledWith(
      expect.anything(),
      "human",
    );
  });

  it("SelectionToolbar の Copy は素の writeText ではなく属性付きコピーに繋がる", () => {
    renderMsg({ id: "m3", role: "assistant", model: "claude-x" });
    fireEvent.click(screen.getByTestId("selection-copy"));
    expect(copyChatMessageWithAttribution).toHaveBeenCalledWith(
      "選択テキスト",
      "m3",
      "claude-x",
    );
  });

  it("SelectionToolbar のコピー拒否を処理し、成功表示を出さない", async () => {
    vi.mocked(copyChatMessageWithAttribution).mockRejectedValueOnce(
      new Error("denied"),
    );
    renderMsg({ id: "m3", role: "assistant", model: "claude-x" });

    fireEvent.click(screen.getByTestId("selection-copy"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("chat.copyFailed"),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("ChatMessage — 擬似ツール記法の除去", () => {
  beforeEach(() => vi.clearAllMocks());

  it("assistant 本文の <tool_call>/<tool_response> はレンダーされず、回答だけが残る", () => {
    renderMsg({ id: "m1", role: "assistant", content: LEAKED_CONTENT });
    const bubble = screen.getByTestId("chat-message-m1");
    expect(bubble.textContent).not.toContain("tool_call");
    expect(bubble.textContent).not.toContain("tool_response");
    expect(bubble.textContent).not.toContain("web_search");
    expect(bubble.textContent).not.toContain('"success"');
    expect(bubble.textContent).toContain("検索を行います。");
    expect(bubble.textContent).toContain("検索結果をお伝えします。");
  });

  it("挿入 (onInsert) には記法除去後のテキストが渡る", () => {
    const onInsert = vi.fn();
    renderMsg(
      { id: "m1", role: "assistant", content: LEAKED_CONTENT },
      onInsert,
    );
    fireEvent.click(screen.getByTestId("insert-btn"));
    expect(onInsert).toHaveBeenCalledTimes(1);
    const inserted = onInsert.mock.calls[0][0] as string;
    expect(inserted).not.toContain("<tool_call>");
    expect(inserted).not.toContain("web_search");
    expect(inserted).toContain("検索結果をお伝えします。");
  });

  it("user 本文は除去せず原文のまま扱う", () => {
    const onInsert = vi.fn();
    renderMsg(
      { id: "m2", role: "user", content: "<tool_call>これは原文</tool_call>" },
      onInsert,
    );
    const bubble = screen.getByTestId("chat-message-m2");
    // user メッセージは加工せずそのまま（万一の貼り付け内容を壊さない）。
    expect(bubble.textContent).toContain("これは原文");
  });
});

describe("ChatMessage — Mastra の書込み結果", () => {
  it("本文がなくても各道具のカードに引数と結果を一度ずつ出し、画面の退避がないときは戻すボタンを出さない", () => {
    const records: ToolCallRecord[] = [
      {
        name: "create_event",
        params: { title: "出発" },
        resultSummary: "create_event completed",
        tokensUsed: 12,
        undoId: "journal-1",
      },
      {
        name: "update_codex_entry",
        params: { id: "entry-1", name: "港" },
        resultSummary: "update_codex_entry completed",
        tokensUsed: 14,
        undoId: "journal-2",
      },
      {
        name: "stamp_scene_event",
        params: { sceneId: "scene-1", eventId: "event-1" },
        resultSummary: "stamp_scene_event completed",
        tokensUsed: 16,
        undoId: "journal-3",
      },
    ];
    renderMsg({
      content: "",
      metadata: JSON.stringify({ tool_calls: records }),
    });

    for (const { name, params, resultSummary } of records) {
      const header = screen.getByRole("button", {
        name: new RegExp(`^${name}`),
      });
      for (const [key, value] of Object.entries(params)) {
        expect(header).toHaveTextContent(`${key}: ${JSON.stringify(value)}`);
      }
      expect(header.parentElement).toHaveTextContent(resultSummary);
    }
    expect(
      screen.queryByRole("button", { name: "agentUiOps.undoAria" }),
    ).toBeNull();
  });

  it("undoId のない失敗は成功の概要ではなくエラー文を出し、戻すボタンを出さない", () => {
    const failed: ToolCallRecord = {
      name: "create_event",
      params: { title: "出発" },
      resultSummary: "Error: エラーが発生しました",
      tokensUsed: 0,
    };
    renderMsg({ metadata: JSON.stringify({ tool_calls: [failed] }) });

    const header = screen.getByRole("button", { name: /^create_event/ });
    expect(header.parentElement).toHaveTextContent(failed.resultSummary);
    expect(screen.queryByText(/create_event completed/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "agentUiOps.undoAria" }),
    ).toBeNull();
  });
});

describe("ChatMessage — 設定変更の提案カード", () => {
  beforeEach(() => vi.clearAllMocks());

  const record = (over: Record<string, unknown>) => ({
    name: "propose_setting_change",
    params: { key: "editor.fontSize", value: "20" },
    resultSummary: "Proposed",
    tokensUsed: 1,
    ...over,
  });

  it("検証済みの提案（settingProposal）がある呼び出しだけカードを出す", () => {
    renderMsg({
      metadata: JSON.stringify({
        tool_calls: [
          record({
            settingProposal: {
              id: "ok-1",
              key: "editor.fontSize",
              value: "20",
            },
          }),
        ],
      }),
    });
    expect(screen.getByTestId("proposal-card-ok-1")).toBeInTheDocument();
  });

  it("提案の無い呼び出し（失敗・宣言外・params だけが同じ）にはカードを出さない", () => {
    renderMsg({
      metadata: JSON.stringify({
        tool_calls: [
          record({ resultSummary: "Invalid value: editor.fontSize must be" }),
          record({ settingProposal: undefined }),
        ],
      }),
    });
    expect(screen.queryByTestId(/^proposal-card-/)).toBeNull();
  });

  it("別のツールの record に settingProposal が付いていてもカードを出さない", () => {
    renderMsg({
      metadata: JSON.stringify({
        tool_calls: [
          record({
            name: "search_codex",
            settingProposal: { id: "x", key: "editor.fontSize", value: "20" },
          }),
        ],
      }),
    });
    expect(screen.queryByTestId(/^proposal-card-/)).toBeNull();
  });
});

describe("ChatMessage regenerate action", () => {
  const row = (id: string, role: "user" | "assistant", metadata?: string) => ({
    id,
    sessionId: "s1",
    role,
    content: `${id}-text`,
    metadata: metadata ?? null,
    createdAt: "2026-01-01T00:00:00Z",
  });
  const renderWithRegenerate = () =>
    render(
      <ChatMessage
        msg={fakeMsg({ id: "m1" })}
        isStreaming={false}
        onInsert={vi.fn()}
        onRegenerate={vi.fn()}
      />,
    );
  beforeEach(() => {
    chatState.messages = [];
  });

  it("offers regeneration when the user message directly precedes", () => {
    chatState.messages = [row("u0", "user"), row("m1", "assistant")];
    renderWithRegenerate();
    expect(screen.getByTestId("regenerate-btn")).toBeTruthy();
  });

  it("does not offer regeneration for a row a failed turn left without a user", () => {
    chatState.messages = [
      row("u0", "user"),
      row("a0", "assistant"),
      row("m1", "assistant", JSON.stringify({ runtime_error: "down" })),
    ];
    renderWithRegenerate();
    expect(screen.queryByTestId("regenerate-btn")).toBeNull();
  });

  describe("「agent で再試行」", () => {
    const missing = "その情報が見当たりません。";
    const renderRetry = () =>
      render(
        <ChatMessage
          msg={fakeMsg({ id: "m1", content: missing })}
          isStreaming={false}
          onInsert={vi.fn()}
          onRetryWithAgent={vi.fn()}
        />,
      );

    it("直前が user なら出す", () => {
      chatState.messages = [
        row("u0", "user"),
        { ...row("m1", "assistant"), content: missing },
      ];
      renderRetry();
      expect(screen.getByTestId("agent-retry-m1")).toBeTruthy();
    });

    it("直前に user の無い行（失敗・停止の残り）では出さない", () => {
      chatState.messages = [
        row("u0", "user"),
        row("a0", "assistant"),
        {
          ...row("m1", "assistant", JSON.stringify({ stopped: true })),
          content: missing,
        },
      ];
      renderRetry();
      expect(screen.queryByTestId("agent-retry-m1")).toBeNull();
    });
  });
});

describe("ChatMessage — 終端を確認できなかった返答", () => {
  it.each([
    [
      "ja",
      "この返事は、最後まで届いたことを確認できませんでした。途中で切れているかもしれません。",
    ],
    [
      "en",
      "This reply may have been cut off. The end of the response could not be confirmed.",
    ],
  ])(
    "%s の注記を開き直しても本文の下に出し、コピーには含めない",
    async (lng, notice) => {
      const i18n = createInstance();
      await i18n.init({
        lng,
        fallbackLng: false,
        resources: { ja: { translation: ja }, en: { translation: en } },
      });
      const row = fakeMsg({
        metadata: JSON.stringify({ missing_terminal: true }),
      });
      await translate.withImplementation(
        (key) => i18n.t(key),
        async () => {
          const view = renderMsg(row);
          expect(screen.getByText(notice)).toBeInTheDocument();
          view.unmount();
          renderMsg(JSON.parse(JSON.stringify(row)));
          expect(screen.getByText(row.content)).toBeInTheDocument();
          expect(screen.getByText(notice)).toHaveClass("select-none");
          fireEvent.click(screen.getByTestId("copy-btn"));
          expect(copyChatMessageWithAttribution).toHaveBeenLastCalledWith(
            row.content,
            row.id,
            row.model,
          );
        },
      );
    },
  );

  it.each([
    {},
    { stopped: true },
    { runtime_error: "error" },
    { output_truncated: true },
    { missing_terminal: true, stopped: true },
    { missing_terminal: true, runtime_error: "error" },
    { missing_terminal: true, stop_reason: "error" },
    { missing_terminal: "true" },
  ])("正常・停止・エラー・上限切れには注記を重ねない: %j", (metadata) => {
    renderMsg({ metadata: JSON.stringify(metadata) });
    expect(screen.queryByText("chat.missingTerminal")).toBeNull();
  });
});

describe("ChatMessage — 出力の打ち切りの注記", () => {
  it.each([
    ["本文あり", "途中まで。"],
    ["本文なし（thinking だけで切れた応答）", ""],
  ])("打ち切りの印があれば注記を出す: %s", (_label, content) => {
    renderMsg({
      content,
      metadata: JSON.stringify({ output_truncated: true }),
    });
    expect(screen.getByTestId("output-truncated-m1").textContent).toContain(
      "chat.outputTruncated",
    );
  });

  it("本文が空の打ち切り行にも削除を出し、挿入は出さない", () => {
    render(
      <ChatMessage
        msg={fakeMsg({
          content: "",
          metadata: JSON.stringify({ output_truncated: true }),
        })}
        isStreaming={false}
        onInsert={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(screen.getByTestId("delete-btn")).toBeTruthy();
    expect(screen.queryByTestId("insert-btn")).toBeNull();
  });

  it("印が無ければ出さない", () => {
    renderMsg({ metadata: JSON.stringify({ tool_calls: [] }) });
    expect(screen.queryByTestId("output-truncated-m1")).toBeNull();
  });
});

describe("ChatMessage — 承認満了の印", () => {
  const metadata = JSON.stringify({
    stopped: true,
    stop_reason: "approval_timeout",
  });

  it("本文が空ならモデル名や吹き出しを出さず理由の印を見せる", () => {
    renderMsg({ content: "", metadata });
    const row = screen.getByTestId("chat-message-m1");
    expect(screen.getByTestId("stop-reason").textContent).toBe(
      "approval_timeout",
    );
    expect(row.querySelector(".bg-muted, .prose")).toBeNull();
    expect(row.textContent).toBe("approval_timeout");
  });

  it("本文があれば吹き出しに本文と理由の印を残す", () => {
    renderMsg({ metadata });
    expect(
      screen
        .getByText("本文テキスト")
        .closest(".bg-muted")
        ?.contains(screen.getByTestId("stop-reason")),
    ).toBe(true);
  });

  it.each([
    ["ユーザー行", { role: "user", metadata }],
    ["理由の無い停止行", { metadata: JSON.stringify({ stopped: true }) }],
  ] as const)("%s には理由の印を付けない", (_label, overrides) => {
    renderMsg(overrides);
    expect(screen.getByText("本文テキスト")).toBeTruthy();
    expect(screen.queryByTestId("stop-reason")).toBeNull();
  });
});
