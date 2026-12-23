// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { ChatMessage } from "./ChatMessage";
import type { ChatMessage as ChatMessageType } from "../chatTypes";
import { _clearMessageBadgeCache } from "./MessageBadge";

// 停止の印は実物の MessageBadge が描く。止めるのは MessageBadge の DB 読み（codex・snippet）だけ。
const { mockListCodex, mockListSnippets } = vi.hoisted(() => ({
  mockListCodex: vi.fn(),
  mockListSnippets: vi.fn(),
}));

vi.mock("@/features/codex/api", () => ({
  listCodexEntriesByMessageId: mockListCodex,
}));
vi.mock("@/features/snippets/api", () => ({
  listSnippetsByMessageId: mockListSnippets,
}));
vi.mock("@/lib/debugLog", () => ({
  debugLog: { error: vi.fn() },
  errorDetail: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));
vi.mock("@/lib/tauri", () => ({
  isIpcLifecycleCancellation: () => false,
}));
vi.mock("@/lib/animation", () => ({
  DURATIONS: { fast: 0 },
  EASINGS: { easeOut: "easeOut" },
  useReducedMotion: () => true,
}));
vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  motion: {
    span: ({
      initial: _i,
      animate: _a,
      exit: _e,
      transition: _t,
      ...rest
    }: Record<string, unknown>) => <span {...rest} />,
    button: ({
      initial: _i,
      animate: _a,
      exit: _e,
      transition: _t,
      ...rest
    }: Record<string, unknown>) => <button {...rest} />,
  },
}));
vi.mock("@/features/codex/codexStore", async () => {
  const { create } = await import("zustand");
  return {
    useCodexStore: create(() => ({
      entries: [] as { id: string }[],
      requestSelectEntry: () => {},
    })),
  };
});
vi.mock("@/features/snippets/snippetStore", async () => {
  const { create } = await import("zustand");
  return {
    useSnippetStore: create(() => ({
      entries: [] as { id: string }[],
      requestSelectEntry: () => {},
    })),
  };
});
vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: { getState: () => ({ showPanel: vi.fn() }) },
}));

// ChatMessage 本体の描画に要る依存は ChatMessage.test.tsx と同じく止める。
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("@/lib/perfLog", () => ({ recordMark: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/clipboardAttribution", () => ({
  handleCopyWithAttribution: vi.fn(),
  copyChatMessageWithAttribution: vi.fn(() => Promise.resolve()),
}));
vi.mock("react-markdown", () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("remark-gfm", () => ({ default: () => ({}) }));
vi.mock("./ChatMessageActions", () => ({ ChatMessageActions: () => null }));
vi.mock("./ToolCallBlock", () => ({ ToolCallBlock: () => null }));
vi.mock("./SettingProposalCard", () => ({ SettingProposalCard: () => null }));
vi.mock("./ThinkingBlock", () => ({ ThinkingBlock: () => null }));
vi.mock("./SummaryBlock", () => ({ SummaryBlock: () => null }));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));
vi.mock("@/features/chat/hooks/useCodexMarkdownComponents", () => ({
  useCodexMarkdownComponents: () => ({}),
}));
vi.mock("@/features/chat/hooks/useTextSelection", () => ({
  useTextSelection: () => ({ selectionInfo: { text: "選択テキスト" } }),
}));
vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ showGhostPreview: vi.fn(), clearGhostPreview: vi.fn() }),
}));
vi.mock("../chatStore", () => ({
  useChatStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ agentMode: false, messages: [] }),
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

function renderMsg(overrides: Partial<ChatMessageType> = {}) {
  return render(
    <ChatMessage
      msg={fakeMsg(overrides)}
      isStreaming={false}
      onInsert={vi.fn()}
    />,
  );
}

// MessageBadge は取得を終えてから印の集合を決める。取得の呼び出しを待ってから否定を見る。
async function waitBadgeFetched() {
  await waitFor(() => expect(mockListCodex).toHaveBeenCalledWith("m1"));
}

describe("ChatMessage — 停止の印（stopped）", () => {
  beforeEach(() => {
    _clearMessageBadgeCache();
    mockListCodex.mockReset().mockResolvedValue([]);
    mockListSnippets.mockReset().mockResolvedValue([]);
  });

  it("停止した返答には「停止しました」の印を出す", async () => {
    renderMsg({ metadata: JSON.stringify({ stopped: true }) });
    const badge = await screen.findByTestId("badge-stopped-m1");
    expect(badge.textContent).toContain("chat.messageBadge.stopped");
  });

  it("作品を開き直した後と同じ DB の形（stopped が他のキーと並ぶ文字列）でも出す", async () => {
    renderMsg({ metadata: JSON.stringify({ tool_calls: [], stopped: true }) });
    expect(await screen.findByTestId("badge-stopped-m1")).toBeTruthy();
  });

  it("停止と理由（stop_reason）が両方あれば、理由の印だけを 1 つ出す", async () => {
    const { container } = renderMsg({
      metadata: JSON.stringify({
        stopped: true,
        stop_reason: "approval_timeout",
      }),
    });
    expect(await screen.findByTestId("badge-stop-reason-m1")).toBeTruthy();
    expect(screen.queryByTestId("badge-stopped-m1")).toBeNull();
    expect(
      container.querySelectorAll('[data-testid^="badge-stop"]'),
    ).toHaveLength(1);
  });

  it("停止していない返答には停止の印を出さない", async () => {
    renderMsg({ metadata: JSON.stringify({ tool_calls: [] }) });
    await waitBadgeFetched();
    expect(screen.queryByTestId("badge-stopped-m1")).toBeNull();
  });

  it("利用者の発言には、同じ停止の metadata があっても出さない", async () => {
    renderMsg({ role: "user", metadata: JSON.stringify({ stopped: true }) });
    await waitBadgeFetched();
    expect(screen.queryByTestId("badge-stopped-m1")).toBeNull();
  });

  it("再開中（resuming）の返答には、停止の印を出さない", async () => {
    renderMsg({
      metadata: JSON.stringify({
        tool_calls: [],
        stopped: true,
        resuming: true,
      }),
    });
    await waitBadgeFetched();
    expect(screen.queryByTestId("badge-stopped-m1")).toBeNull();
  });
});
