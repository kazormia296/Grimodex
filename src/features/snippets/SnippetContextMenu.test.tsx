// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { copyWithAttribution } from "@/lib/clipboardAttribution";
import { SnippetContextMenu } from "./SnippetContextMenu";
import type { Snippet } from "./api";
import { useEditorStore } from "@/features/editor/editorStore";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";

vi.mock("./snippetStore", () => ({
  useSnippetStore: (selector: (s: unknown) => unknown) =>
    selector({
      create: vi.fn().mockResolvedValue({}),
      incrementUsageCount: vi.fn(),
    }),
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (s: unknown) => unknown) =>
    selector({ setActiveScene: vi.fn() }),
}));

vi.mock("@/features/editor/editorStore", () => {
  const mockInsert = vi.fn(() => true);
  const mockStore = (selector: (s: unknown) => unknown) =>
    selector({ insertFromSnippet: mockInsert });
  mockStore.getState = () => ({ insertFromSnippet: mockInsert });
  return { useEditorStore: mockStore };
});

vi.mock("@/lib/clipboardAttribution", () => ({
  copyWithAttribution: vi.fn(() => Promise.resolve()),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const fakeSnippet = (overrides: Partial<Snippet> = {}): Snippet => ({
  id: "s1",
  projectId: "p1",
  title: "テスト",
  content: "内容",
  tagsCache: null,
  contentSource: null,
  sceneId: null,
  sourceChatMessageId: null,
  usageCount: 0,
  version: 0,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
  ...overrides,
});

describe("SnippetContextMenu", () => {
  const baseProps = {
    x: 100,
    y: 100,
    onClose: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
  };

  beforeAll(installSnippetBodyReader);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(copyWithAttribution).mockResolvedValue(undefined);
  });

  it.each(["HTML", "doc"])("%s の本文だけをコピーする", async (form) => {
    const schema = centralSchema();
    const mark = schema.mark("authorship", {
      source: "ai",
      model: "MARK_MODEL",
      chatMessageId: "MARK_CHAT",
      traceId: "MARK_TRACE",
      timestamp: "MARK_TS",
    });
    const text = (value: string) => schema.text(value, [mark]);
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        text("  一"),
        schema.node("hardBreak"),
        text("二"),
      ]),
      schema.node("paragraph", null, [text("三  ")]),
    ]);
    const content =
      form === "HTML" ? serializeSnippet(doc) : JSON.stringify(doc);
    render(
      <SnippetContextMenu
        snippet={fakeSnippet({ content, contentSource: "ai" })}
        {...baseProps}
      />,
    );
    await userEvent.click(screen.getByTestId("snippet-context-copy"));
    expect(vi.mocked(copyWithAttribution).mock.calls[0][0]).toBe(
      "  一\n二\n三  ",
    );
  });

  it.each([
    ["{}", ""],
    ['{"type":"doc","content":{}}', '{"type":"doc","content":{}}'],
    [
      '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
      '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
    ],
  ])("既定値は空、壊れた doc は原文をコピーする: %s", async (content, text) => {
    render(
      <SnippetContextMenu snippet={fakeSnippet({ content })} {...baseProps} />,
    );
    await userEvent.click(screen.getByTestId("snippet-context-copy"));
    expect(copyWithAttribution).toHaveBeenCalledWith(text, "human");
  });

  it("平文の字下げと末尾の改行もコピーする", async () => {
    render(
      <SnippetContextMenu
        snippet={fakeSnippet({ content: "　字下げ\n" })}
        {...baseProps}
      />,
    );
    await userEvent.click(screen.getByTestId("snippet-context-copy"));
    expect(copyWithAttribution).toHaveBeenCalledWith("　字下げ\n", "human");
  });

  it("コピー拒否時は失敗 toast を出し、成功表示を出さず閉じる", async () => {
    vi.mocked(copyWithAttribution).mockRejectedValueOnce(new Error("denied"));
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <SnippetContextMenu
        snippet={fakeSnippet()}
        {...baseProps}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByTestId("snippet-context-copy"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("コピーに失敗しました"),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("uses plain text as the foreshadow intent", async () => {
    const content =
      '<p><span data-authorship="ai" data-timestamp="2026-01-01T00:00:00.000Z">朝の雨が上がった。</span>傘を閉じる。</p>';
    render(
      <SnippetContextMenu snippet={fakeSnippet({ content })} {...baseProps} />,
    );
    await userEvent.click(
      screen.getByTestId("snippet-context-register-foreshadow"),
    );
    expect(screen.getByTestId("foreshadow-intent-input")).toHaveValue(
      "朝の雨が上がった。傘を閉じる。",
    );
  });

  it("uses document JSON text as the foreshadow intent", async () => {
    const content = JSON.stringify({
      type: "doc",
      content: ["一行目", "二行目"].map((text) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
    });
    render(
      <SnippetContextMenu snippet={fakeSnippet({ content })} {...baseProps} />,
    );
    await userEvent.click(
      screen.getByTestId("snippet-context-register-foreshadow"),
    );
    expect(screen.getByTestId("foreshadow-intent-input")).toHaveValue(
      "一行目\n二行目",
    );
  });

  it("limits foreshadow intent to 200 plain-text characters", async () => {
    render(
      <SnippetContextMenu
        snippet={fakeSnippet({ content: `<p>${"あ".repeat(250)}</p>` })}
        {...baseProps}
      />,
    );
    await userEvent.click(
      screen.getByTestId("snippet-context-register-foreshadow"),
    );
    expect(screen.getByTestId("foreshadow-intent-input")).toHaveValue(
      "あ".repeat(200),
    );
  });

  it("renders menu items", () => {
    render(<SnippetContextMenu snippet={fakeSnippet()} {...baseProps} />);
    expect(screen.getByTestId("snippet-context-insert")).toBeInTheDocument();
    expect(screen.getByTestId("snippet-context-copy")).toBeInTheDocument();
    expect(screen.getByTestId("snippet-context-edit")).toBeInTheDocument();
    expect(screen.getByTestId("snippet-context-duplicate")).toBeInTheDocument();
    expect(screen.getByTestId("snippet-context-delete")).toBeInTheDocument();
  });

  it("does not show go-to-scene when sceneId is null", () => {
    render(<SnippetContextMenu snippet={fakeSnippet()} {...baseProps} />);
    expect(
      screen.queryByTestId("snippet-context-go-to-scene"),
    ).not.toBeInTheDocument();
  });

  it("shows go-to-scene when sceneId is present", () => {
    render(
      <SnippetContextMenu
        snippet={fakeSnippet({ sceneId: "scene-1" })}
        {...baseProps}
      />,
    );
    expect(
      screen.getByTestId("snippet-context-go-to-scene"),
    ).toBeInTheDocument();
  });

  it("calls onEdit and onClose when Edit is clicked", async () => {
    const onEdit = vi.fn();
    const onClose = vi.fn();
    const snippet = fakeSnippet();
    const user = userEvent.setup();

    render(
      <SnippetContextMenu
        snippet={snippet}
        {...baseProps}
        onEdit={onEdit}
        onClose={onClose}
      />,
    );
    await user.click(screen.getByTestId("snippet-context-edit"));
    expect(onEdit).toHaveBeenCalledWith(snippet);
    expect(onClose).toHaveBeenCalled();
  });

  it("calls onDelete and onClose when Delete is clicked", async () => {
    const onDelete = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <SnippetContextMenu
        snippet={fakeSnippet()}
        {...baseProps}
        onDelete={onDelete}
        onClose={onClose}
      />,
    );
    await user.click(screen.getByTestId("snippet-context-delete"));
    expect(onDelete).toHaveBeenCalledWith("s1");
    expect(onClose).toHaveBeenCalled();
  });

  it("closes on Escape key", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <SnippetContextMenu
        snippet={fakeSnippet()}
        {...baseProps}
        onClose={onClose}
      />,
    );
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
  });

  it("closes on outside click", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <div>
        <SnippetContextMenu
          snippet={fakeSnippet()}
          {...baseProps}
          onClose={onClose}
        />
        <button type="button" data-testid="outside">
          outside
        </button>
      </div>,
    );
    await user.click(screen.getByTestId("outside"));
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ["JSON", '{"type":"doc","content":[{"type":"paragraph"}]}'],
    ["平文", "一行目\n二行目"],
    ["HTML", "<p>一行目</p><p>二行目</p>"],
  ])(
    "挿入は %s の snippet.content を作り替えず、そのまま store へ渡す（読みは store 側）",
    async (_form, content) => {
      const insert = (
        useEditorStore.getState() as unknown as {
          insertFromSnippet: ReturnType<typeof vi.fn>;
        }
      ).insertFromSnippet;
      const onClose = vi.fn();
      const user = userEvent.setup();
      render(
        <SnippetContextMenu
          snippet={fakeSnippet({
            content,
            contentSource: "ai",
            sourceChatMessageId: "msg-1",
          })}
          {...baseProps}
          onClose={onClose}
        />,
      );

      await user.click(screen.getByTestId("snippet-context-insert"));

      expect(insert).toHaveBeenCalledWith(
        "s1",
        content,
        "ai",
        null,
        undefined,
        "msg-1",
      );
      expect(toast.success).toHaveBeenCalledWith("挿入しました");
      expect(onClose).toHaveBeenCalled();
    },
  );

  it("挿入が拒まれた時（空・読めない）は成功の通知を出さず、閉じる", async () => {
    const insert = (
      useEditorStore.getState() as unknown as {
        insertFromSnippet: ReturnType<typeof vi.fn>;
      }
    ).insertFromSnippet;
    insert.mockReturnValueOnce(false);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <SnippetContextMenu
        snippet={fakeSnippet()}
        {...baseProps}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByTestId("snippet-context-insert"));

    expect(toast.success).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
