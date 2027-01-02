// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { createDocument } from "@tiptap/core";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import { UNREADABLE_DOC } from "@/test-utils/detailNotationFixture";
import { render, fireEvent, act, waitFor } from "@testing-library/react";
import { SnippetDetailContent } from "./SnippetDetailContent";
import type { Snippet } from "./api";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { isWorkspaceQuarantinedError } from "@/features/concurrency/workspaceQuarantined";
import {
  copyWithAttribution,
  handleCopyWithAttribution,
} from "@/lib/clipboardAttribution";
import { announcePersistedBinding } from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { toast } from "sonner";
import type { Transaction } from "@tiptap/pm/state";

interface EditorConfigMock {
  onCreate?: () => void;
  onDestroy?: () => void;
  onTransaction?: (args: { transaction: Transaction }) => void;
}

// ----- TipTap mocks -----
let editorHtml = "";
let editorJson: object = {};
const insertFromSnippetMock = vi.hoisted(() => vi.fn(() => true));
const setContentMock = vi.fn();
const onMock = vi.fn();
const offMock = vi.fn();
const destroyMock = vi.fn();
const snippetEditorCaptureMocks = vi.hoisted(() => ({
  editorReady: true,
  latestEditorConfig: {
    current: undefined as EditorConfigMock | undefined,
  },
  liveApply: {
    current: undefined as ((content: object) => void) | undefined,
  },
  recordChangeEvent: vi.fn(),
  ownSaveCaptureRelease: vi.fn(),
  openOwnSaveCapture: vi.fn(),
}));
const snippetStoreStateMock = vi.hoisted(() => ({
  entries: [] as Snippet[],
  incrementUsageCount: vi.fn(),
}));

// useEditor must return a stable reference across renders, otherwise
// SnippetDetailContent's `editor`-dependent useEffect re-fires every render
// and resets the title state via setTitle(snippet.title).
const stableEditor = {
  get schema() {
    return centralSchema();
  },
  get state() {
    return { doc: createDocument(editorHtml, this.schema) };
  },
  getHTML: () => editorHtml,
  getJSON: vi.fn(() => editorJson),
  // 写しと再読込は chain().setMeta().setContent().run() で当てる。
  chain: () => {
    const chain = {
      setMeta: () => chain,
      setContent: (...args: unknown[]) => {
        setContentMock(...args);
        return chain;
      },
      run: () => true,
    };
    return chain;
  },
  // 写しを受けた後に元に戻すの記録を空にする。
  commands: { command: () => true },
  on: onMock,
  off: offMock,
  setEditable: vi.fn(),
  destroy: destroyMock,
};

vi.mock("@tiptap/react", () => ({
  useEditor: (config: EditorConfigMock) => {
    snippetEditorCaptureMocks.latestEditorConfig.current = config;
    return snippetEditorCaptureMocks.editorReady ? stableEditor : null;
  },
  EditorContent: () => <div data-testid="tiptap-editor" />,
}));

vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: snippetEditorCaptureMocks.recordChangeEvent,
  openOwnSaveCapture: snippetEditorCaptureMocks.openOwnSaveCapture,
  breakTimelapseDocumentCapture: vi.fn(),
  isTimelapseReplacementFenceActiveForDocument: vi.fn(() => false),
  subscribeTimelapseReplacementFence: vi.fn(() => () => {}),
}));

vi.mock("@/features/attribution/useAttribution", () => ({
  useAttribution: vi.fn(),
}));

vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));

vi.mock("@/features/editor/useTrashBinCapture", () => ({
  useTrashBinCapture: vi.fn(),
}));

vi.mock("@/features/editor/CodexPopover", () => ({
  CodexPopover: () => null,
}));

vi.mock("@/features/editor/sceneContentStore", () => ({
  useSceneContentStore: {
    getState: () => ({
      subscribe: vi.fn(() => () => {}),
      setLiveContent: vi.fn(),
    }),
  },
  subscribeLiveContentRafCoalesced: vi.fn(
    (
      _documentKey: unknown,
      _source: number,
      apply: (content: object) => void,
    ) => {
      snippetEditorCaptureMocks.liveApply.current = apply;
      return () => {};
    },
  ),
}));

vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: (
    selector: (s: { insertFromSnippet: () => boolean }) => unknown,
  ) => selector({ insertFromSnippet: insertFromSnippetMock }),
}));

vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({ openSnippetTab: vi.fn() }),
    // 中央を開くタブの記録（centerOpenSaveFailure）が購読する。
    subscribe: () => () => {},
  },
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (s: { setActiveScene: () => void }) => unknown) =>
    selector({ setActiveScene: vi.fn() }),
}));

vi.mock("./snippetStore", () => ({
  useSnippetStore: Object.assign(
    (selector: (s: typeof snippetStoreStateMock) => unknown) =>
      selector(snippetStoreStateMock),
    { getState: () => snippetStoreStateMock },
  ),
}));

vi.mock("@/features/revision/revisionStore", () => ({
  useRevisionStore: Object.assign(
    () => ({
      shouldAutoRevision: () => false,
      recordAutoRevision: vi.fn(),
    }),
    {
      getState: () => ({ openHistory: vi.fn() }),
    },
  ),
}));

vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn(),
  pruneRevisions: vi.fn(),
}));

vi.mock("@/features/settings/settingsStore", () => {
  // zustand 形: hook として呼べて getState も持つ（spellCheck は hook 経由、
  // revision 設定は getState 経由で読まれる）
  const state = { getNumber: () => 5, getBoolean: () => false };
  const useSettingsStore = (selector: (s: typeof state) => unknown) =>
    selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

vi.mock("@/features/codex/tagApi", () => ({
  listSnippetEntryTags: vi.fn(() => Promise.resolve([])),
  setSnippetEntryTags: vi.fn(),
}));

vi.mock("@/features/codex/components/TagSelector", () => ({
  TagSelector: () => null,
}));

vi.mock("@/features/codex/components/TagsChip", () => ({
  TagsChip: () => null,
}));

vi.mock("@/lib/clipboardAttribution", () => ({
  copyWithAttribution: vi.fn(() => Promise.resolve()),
  handleCopyWithAttribution: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/hooks/useFitsInline", () => ({
  useFitsInline: () => ({
    containerRef: { current: null },
    measureRef: { current: null },
    fits: true,
  }),
}));

const fakeSnippet = (overrides: Partial<Snippet> = {}): Snippet => ({
  id: "snippet-1",
  projectId: "default-project",
  title: "元のタイトル",
  content: "<p>元の内容</p>",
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

const changedTransaction = (label: string): Transaction =>
  ({
    docChanged: true,
    steps: [{ toJSON: () => ({ stepType: "replace", label }) }],
  }) as unknown as Transaction;

describe("SnippetDetailContent — timelapse body capture", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    editorHtml = "";
    snippetEditorCaptureMocks.latestEditorConfig.current = undefined;
    snippetEditorCaptureMocks.liveApply.current = undefined;
  });

  it("ignores hydration then records one user transaction with snippet Project authority", () => {
    render(
      <SnippetDetailContent
        snippet={fakeSnippet({ projectId: "project-loaded" })}
        onSave={vi.fn().mockResolvedValue({ persisted: true, version: 1 })}
        onDelete={vi.fn()}
      />,
    );
    const config = snippetEditorCaptureMocks.latestEditorConfig.current;

    config?.onTransaction?.({ transaction: changedTransaction("hydrate") });
    expect(snippetEditorCaptureMocks.recordChangeEvent).not.toHaveBeenCalled();

    config?.onCreate?.();
    config?.onTransaction?.({ transaction: changedTransaction("user") });

    expect(snippetEditorCaptureMocks.recordChangeEvent).toHaveBeenCalledOnce();
    expect(snippetEditorCaptureMocks.recordChangeEvent).toHaveBeenCalledWith({
      domain: "snippet",
      opType: "doc.step",
      projectId: "project-loaded",
      sceneId: null,
      entityType: "snippet",
      entityId: "snippet-1",
      payload: {
        steps: [{ stepType: "replace", label: "user" }],
      },
    });
  });

  it("does not record a live peer setContent transaction", () => {
    render(
      <SnippetDetailContent
        snippet={fakeSnippet({ projectId: "project-1" })}
        onSave={vi.fn().mockResolvedValue({ persisted: true, version: 1 })}
        onDelete={vi.fn()}
      />,
    );
    const config = snippetEditorCaptureMocks.latestEditorConfig.current;
    config?.onCreate?.();
    setContentMock.mockImplementationOnce(() => {
      config?.onTransaction?.({
        transaction: changedTransaction("peer-set-content"),
      });
    });

    act(() => {
      snippetEditorCaptureMocks.liveApply.current?.({
        type: "doc",
        content: [{ type: "paragraph" }],
      });
    });

    expect(snippetEditorCaptureMocks.recordChangeEvent).not.toHaveBeenCalled();
  });

  it("rebinds same-id editor capture to snippet.projectId", () => {
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 1 });
    const { rerender } = render(
      <SnippetDetailContent
        snippet={fakeSnippet({ projectId: "project-old" })}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    const oldConfig = snippetEditorCaptureMocks.latestEditorConfig.current;
    oldConfig?.onCreate?.();

    rerender(
      <SnippetDetailContent
        snippet={fakeSnippet({ projectId: "project-new" })}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    oldConfig?.onDestroy?.();
    const newConfig = snippetEditorCaptureMocks.latestEditorConfig.current;
    newConfig?.onCreate?.();
    newConfig?.onTransaction?.({
      transaction: changedTransaction("new-project"),
    });

    expect(snippetEditorCaptureMocks.recordChangeEvent).toHaveBeenCalledOnce();
    expect(snippetEditorCaptureMocks.recordChangeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-new",
        entityId: "snippet-1",
      }),
    );
  });
});

describe("SnippetDetailContent — autosave flush on unmount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    editorHtml = "";
  });

  it("flushes pending edits to onSave when unmounted before debounce fires", async () => {
    // Regression guard for commit 9cf2644: SnippetPanel keys
    // SnippetDetailContent by snippet.id, so switching to another entry
    // unmounts the component. The previous (debounced) save would be lost
    // unless useAutoSave's unmount-cleanup flushes it.
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 1 });
    editorHtml = "<p>編集中の本文</p>";

    const { unmount, getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );

    // Trigger schedule (sets useAutoSave's `pending` flag) by editing title.
    const titleInput = getByTestId("snippet-detail-title") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "編集後のタイトル" } });

    // Sanity: 2-second debounce hasn't fired yet — no save yet.
    expect(onSave).not.toHaveBeenCalled();

    // Simulate SnippetPanel switching to another entry → key change → unmount.
    unmount();

    // useAutoSave's unmount cleanup must flush the dirty title lane. Content
    // is intentionally omitted so a stale mini-editor body cannot roll back a
    // peer body save.
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(
      "snippet-1",
      {
        title: "編集後のタイトル",
      },
      {
        baseVersion: 0,
      },
    );
  });

  it("passes the lifecycle preexisting-draft permit through to onSave", async () => {
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 1 });
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(getByTestId("snippet-detail-title"), {
      target: { value: "ライフサイクル中のタイトル" },
    });

    await act(async () => {
      await flushAllAutoSaves({ preexistingDraft: true });
    });

    expect(onSave).toHaveBeenCalledWith(
      "snippet-1",
      { title: "ライフサイクル中のタイトル" },
      { baseVersion: 0, preexistingDraft: true },
    );
  });

  it("does not call onSave if no edits were scheduled before unmount", () => {
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 1 });
    const { unmount } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );

    // No edits made → autosave was never scheduled → flush is a no-op.
    unmount();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("uses the loaded version and advances it only after each successful save", async () => {
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ persisted: true, version: 4 })
      .mockResolvedValueOnce({ persisted: true, version: 5 });
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet({ version: 3 })}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    const titleInput = getByTestId("snippet-detail-title") as HTMLInputElement;

    fireEvent.change(titleInput, { target: { value: "first" } });
    await act(async () => {
      await flushAllAutoSaves();
    });
    fireEvent.change(titleInput, { target: { value: "second" } });
    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(onSave.mock.calls[0]?.[2]).toEqual({ baseVersion: 3 });
    expect(onSave.mock.calls[1]?.[2]).toEqual({ baseVersion: 4 });
  });

  it("propagates a non-persisted save through explicit quiesce", async () => {
    const onSave = vi.fn().mockResolvedValue({
      persisted: false,
      version: null,
    });
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet({ version: 6 })}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(getByTestId("snippet-detail-title"), {
      target: { value: "unsaved" },
    });

    await expect(flushAllAutoSaves()).rejects.toThrow(
      "snippet detail save not persisted",
    );
    expect(onSave.mock.calls[0]?.[2]).toEqual({ baseVersion: 6 });
    onSave.mockResolvedValue({ persisted: true, version: 7 });
    await flushAllAutoSaves();
  });

  it("carries a store quarantine cause through AlreadyNotifiedSaveError and stops retrying", async () => {
    const quarantined = Object.assign(
      new Error("WORKSPACE_QUARANTINED: fenced"),
      { code: "WORKSPACE_QUARANTINED" },
    );
    const onSave = vi
      .fn()
      .mockResolvedValue({ persisted: false, cause: quarantined });
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet({ version: 6 })}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    fireEvent.change(getByTestId("snippet-detail-title"), {
      target: { value: "unsaved" },
    });

    const first = await flushAllAutoSaves().catch((e: unknown) => e);
    const reason =
      first instanceof AggregateError ? (first.errors[0] as unknown) : first;
    expect(reason).toBeInstanceOf(AlreadyNotifiedSaveError);
    expect((reason as AlreadyNotifiedSaveError).cause).toBe(quarantined);
    expect(isWorkspaceQuarantinedError(reason)).toBe(true);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

    // The fence cannot clear: a second quiesce does not write again.
    await flushAllAutoSaves().catch(() => undefined);
    expect(onSave).toHaveBeenCalledTimes(1);
    discardAllAutoSaves();
  });

  it("adopts a peer title save and never writes the stale title with a later body save", async () => {
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 5 });
    snippetStoreStateMock.entries = [
      fakeSnippet({ title: "peer title", version: 4 }),
    ];
    const { getByTestId, unmount } = render(
      <SnippetDetailContent
        snippet={fakeSnippet({ title: "old title", version: 3 })}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );

    act(() => {
      announcePersistedBinding(
        { kind: "snippet", id: "snippet-1" },
        createEditorInstanceId("peer"),
        { kind: "snippet", id: "snippet-1", loadedVersion: 4 },
        undefined,
        undefined,
        undefined,
        3,
      );
    });
    expect(getByTestId("snippet-detail-title")).toHaveValue("peer title");

    editorHtml = "<p>edited body</p>";
    const updateHandler = onMock.mock.calls.find(
      ([eventName]) => eventName === "update",
    )?.[1] as (() => void) | undefined;
    act(() => updateHandler?.());
    unmount();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());

    expect(onSave).toHaveBeenCalledWith(
      "snippet-1",
      { content: "<p>edited body</p>" },
      expect.objectContaining({ baseVersion: 4 }),
    );
  });

  it("content の保存では hold を開いて onSave に渡し、必ず release する（EAR-12）", async () => {
    const capture = { commit: vi.fn(), release: vi.fn() };
    snippetEditorCaptureMocks.openOwnSaveCapture.mockReturnValueOnce(capture);
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 1 });
    const { unmount } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    editorHtml = "<p>edited body</p>";
    const updateHandler = onMock.mock.calls.find(
      ([eventName]) => eventName === "update",
    )?.[1] as (() => void) | undefined;
    act(() => updateHandler?.());
    unmount();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());

    expect(snippetEditorCaptureMocks.openOwnSaveCapture).toHaveBeenCalledWith({
      projectId: "default-project",
      document: {
        projectId: "default-project",
        domain: "snippet",
        entityType: "snippet",
        entityId: "snippet-1",
      },
    });
    expect(onSave.mock.calls[0]?.[2]).toMatchObject({
      ownSaveCapture: capture,
    });
    await waitFor(() => expect(capture.release).toHaveBeenCalled());
  });

  it("onSave が失敗しても hold を release する（EAR-12）", async () => {
    const capture = { commit: vi.fn(), release: vi.fn() };
    snippetEditorCaptureMocks.openOwnSaveCapture.mockReturnValueOnce(capture);
    const onSave = vi.fn().mockRejectedValue(new Error("boom"));
    const { unmount } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    editorHtml = "<p>edited body</p>";
    const updateHandler = onMock.mock.calls.find(
      ([eventName]) => eventName === "update",
    )?.[1] as (() => void) | undefined;
    act(() => updateHandler?.());
    unmount();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    await waitFor(() => expect(capture.release).toHaveBeenCalled());
    discardAllAutoSaves();
  });

  it("title だけの保存では hold を開かない（EAR-12）", async () => {
    const onSave = vi.fn().mockResolvedValue({ persisted: true, version: 1 });
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={onSave}
        onDelete={vi.fn()}
      />,
    );
    fireEvent.change(getByTestId("snippet-detail-title"), {
      target: { value: "title だけ" },
    });
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(onSave).toHaveBeenCalledOnce();
    expect(snippetEditorCaptureMocks.openOwnSaveCapture).not.toHaveBeenCalled();
  });
});

describe("SnippetDetailContent — コピー時の source 伝搬", () => {
  beforeAll(installSnippetBodyReader);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(copyWithAttribution).mockResolvedValue(undefined);
    editorHtml = "";
  });

  const renderDetail = (overrides: Partial<Snippet>) =>
    render(
      <SnippetDetailContent
        snippet={fakeSnippet(overrides)}
        onSave={vi.fn().mockResolvedValue({ persisted: true, version: 1 })}
        onDelete={vi.fn()}
      />,
    );

  it("editor.spellCheck 設定 (default false) が本文ラッパーの spellcheck 属性に届く", () => {
    // 設定UIのみ存在し contenteditable に届かなかった配線漏れの regression
    // gate。属性が無いとブラウザ既定 (=有効) にフォールバックする。
    const { container } = renderDetail({});
    const el = container.querySelector("div[spellcheck]");
    expect(el).not.toBeNull();
    expect(el!.getAttribute("spellcheck")).toBe("false");
  });

  it.each(["HTML", "doc"])(
    "読めない写しを受けたら保存済みの %s の本文だけをコピーする",
    async (form) => {
      const schema = centralSchema();
      const mark = schema.mark("authorship", {
        source: "ai",
        model: "MARK_MODEL",
        chatMessageId: "MARK_CHAT",
        traceId: "MARK_TRACE",
        timestamp: "MARK_TS",
      });
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, [schema.text("  保存済み  ", [mark])]),
      ]);
      const content =
        form === "HTML" ? serializeSnippet(doc) : JSON.stringify(doc);
      const { getByTestId } = renderDetail({ content, contentSource: "ai" });
      await act(async () => {
        snippetEditorCaptureMocks.liveApply.current?.(UNREADABLE_DOC);
      });
      expect(getByTestId("snippet-insert-at-cursor")).toBeDisabled();
      fireEvent.click(getByTestId("snippet-copy-button"));
      const text = vi.mocked(copyWithAttribution).mock.calls[0][0];
      expect(text).toBe("  保存済み  ");
    },
  );

  it("読めない写しを受けても平文の字下げと改行を保つ", async () => {
    const { getByTestId } = renderDetail({ content: "　字下げ\n" });
    await act(async () => {
      snippetEditorCaptureMocks.liveApply.current?.(UNREADABLE_DOC);
    });
    fireEvent.click(getByTestId("snippet-copy-button"));
    expect(copyWithAttribution).toHaveBeenCalledWith("　字下げ\n", "human");
  });

  it("editor が無い時も保存済みの本文だけをコピーする", async () => {
    snippetEditorCaptureMocks.editorReady = false;
    try {
      const { getByTestId } = renderDetail({});
      await act(async () => {
        fireEvent.click(getByTestId("snippet-copy-button"));
      });
      expect(copyWithAttribution).toHaveBeenCalledWith("元の内容", "human");
    } finally {
      snippetEditorCaptureMocks.editorReady = true;
    }
  });

  it("読める時は編集中の文字を再解釈せずコピーする", () => {
    const text = "  <p>編集中</p>\n\n続き  ";
    stableEditor.getJSON.mockReturnValueOnce({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "  <p>編集中</p>" }],
        },
        { type: "paragraph" },
        { type: "paragraph", content: [{ type: "text", text: "続き  " }] },
      ],
    });
    const { getByTestId } = renderDetail({});
    fireEvent.click(getByTestId("snippet-copy-button"));
    expect(copyWithAttribution).toHaveBeenCalledWith(text, "human");
  });

  it("AI snippet のコピーボタンは source='ai' で copyWithAttribution を呼ぶ", () => {
    const { getByTestId } = renderDetail({ contentSource: "ai" });
    fireEvent.click(getByTestId("snippet-copy-button"));
    expect(copyWithAttribution).toHaveBeenCalledWith(expect.anything(), "ai");
  });

  it("AI snippet 本文の onCopy は source='ai' を注入する", () => {
    const { getByTestId } = renderDetail({ contentSource: "ai" });
    // tiptap-editor は本文 div の子。copy は bubble して本文 div の onCopy へ。
    fireEvent.copy(getByTestId("tiptap-editor"));
    expect(handleCopyWithAttribution).toHaveBeenCalledWith(
      expect.anything(),
      "ai",
    );
  });

  it("contentSource=null の snippet は 'human' にフォールバックする", () => {
    const { getByTestId } = renderDetail({ contentSource: null });
    fireEvent.click(getByTestId("snippet-copy-button"));
    expect(copyWithAttribution).toHaveBeenCalledWith(
      expect.anything(),
      "human",
    );
  });

  it("コピー拒否時は失敗 toast を出し、成功表示を出さない", async () => {
    vi.mocked(copyWithAttribution).mockRejectedValueOnce(new Error("denied"));
    const { getByTestId } = renderDetail({});

    fireEvent.click(getByTestId("snippet-copy-button"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("コピーに失敗しました"),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("SnippetDetailContent — 本文への挿入ボタン", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    editorHtml = "";
    editorJson = {};
  });

  it("editor の getJSON を JSON 文字列にして渡す（getHTML の <p> タグは渡さない）", () => {
    editorHtml = "<p>一段落目</p><p>二段落目</p>";
    editorJson = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "一段落目" }] },
        { type: "paragraph", content: [{ type: "text", text: "二段落目" }] },
      ],
    };
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet({
          contentSource: "ai",
          sourceChatMessageId: "msg-1",
        })}
        onSave={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.click(getByTestId("snippet-insert-at-cursor"));

    expect(insertFromSnippetMock).toHaveBeenCalledTimes(1);
    expect(insertFromSnippetMock).toHaveBeenCalledWith(
      "snippet-1",
      JSON.stringify(editorJson),
      "ai",
      null,
      undefined,
      "msg-1",
    );
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("挿入が拒まれた時（空・読めない）は成功の通知を出さない", () => {
    insertFromSnippetMock.mockReturnValueOnce(false);
    editorJson = { type: "doc", content: [{ type: "paragraph" }] };
    const { getByTestId } = render(
      <SnippetDetailContent
        snippet={fakeSnippet()}
        onSave={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.click(getByTestId("snippet-insert-at-cursor"));

    expect(insertFromSnippetMock).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
