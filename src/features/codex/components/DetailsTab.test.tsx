// @vitest-environment happy-dom
import { type ComponentProps, useState } from "react";
import { summaryDraftFromPlain, summaryDraftFromStored } from "./summaryDraft";
import {
  appendSummary,
  replaceSummary,
  summaryText,
  undoSummary,
} from "./summaryField.testSupport";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  summaryDocFromPlain,
  summaryPlainOrNull,
} from "@/../electron/shared/summaryDocument";
import i18next from "@/lib/i18n";
import { listCodexEntries, updateCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  markEntryUnverified,
} from "../entryExclusion";
import { searchCodexEntries } from "../search";
import type { CodexEntryPhase } from "../phaseApi";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { DetailsTab as DetailFields } from "./DetailsTab";
import { CodexDetailContent } from "./CodexDetailContent";
import * as tracking from "./TrackingTab";
import { toast } from "sonner";
import * as chatApi from "@/features/chat/chatApi";
import * as policyGuard from "@/features/ai-policy/policyGuard";
import * as licenseGate from "@/features/license/gate";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
} from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  holdDetachedDraft,
  discardDetachedDrafts,
} from "@/hooks/detachedDrafts";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { notifyOpenDocuments } from "@/features/concurrency/externalWriteFeed";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";

const generate = vi.spyOn(chatApi, "generateSynopsisFromContent");
vi.spyOn(policyGuard, "blockIfPolicyOff").mockReturnValue(false);
vi.spyOn(licenseGate, "blockIfUnlicensed").mockReturnValue(false);

vi.mock("./CodexContentEditor", () => ({
  CodexContentEditor: ({
    content,
    readOnly,
    onContentChange,
    onExternalSync,
    liveDocumentKey,
  }: {
    content: string;
    readOnly?: boolean;
    onContentChange: (content: string) => void;
    onExternalSync?: (content: string) => void;
    liveDocumentKey?: unknown;
  }) => (
    <>
      <div
        data-testid="mock-codex-content-editor"
        data-read-only={String(Boolean(readOnly))}
        data-live-document-key={JSON.stringify(liveDocumentKey)}
      />
      <output data-testid="mock-content-value">{content}</output>
      <button
        data-testid="mock-content-change"
        onClick={() => onContentChange("phase content changed")}
      >
        change
      </button>
      <button
        data-testid="mock-external-content"
        onClick={() => onExternalSync?.("peer phase content")}
      >
        external
      </button>
    </>
  ),
}));

vi.mock("./DetailsSection", () => ({
  DetailsSection: () => <div data-testid="mock-details-section" />,
}));

vi.mock("./PhaseIndicator", () => ({
  PhaseIndicator: () => <div data-testid="mock-phase-indicator" />,
}));

vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: (props: {
    onKeepMine?: () => void | Promise<void>;
    onReload?: () => void | Promise<void>;
  }) => (
    <div>
      <button
        data-testid="phase-keep-mine"
        onClick={() => void props.onKeepMine?.()}
      >
        keep
      </button>
      <button
        data-testid="phase-reload"
        onClick={() => void props.onReload?.()}
      >
        reload
      </button>
    </div>
  ),
}));

const phase: CodexEntryPhase = {
  id: "phase-1",
  entryId: "entry-1",
  label: "Preview",
  anchorNodeId: "scene-1",
  summaryOverride: "Preview summary",
  contentOverride: '{"type":"doc","content":[]}',
  contextModeOverride: null,
  version: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const phaseState = {
  phasesByEntry: { "entry-1": [phase] },
  detailOverrides: {},
  sceneTimeIndex: buildSceneTimeIndex([
    {
      id: "scene-1",
      projectId: "project-1",
      parentId: null,
      nodeType: "scene" as const,
      title: "Scene",
      synopsis: null,
      intent: null,
      sortOrder: "a0",
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]),
  resolutionMode: "reading" as const,
  updatePhase: vi.fn(),
  loadPhasesForEntry: vi.fn(async () => {}),
};

vi.mock("../phaseApi", () => ({
  getPhase: async (id: string) =>
    phaseState.phasesByEntry["entry-1"].find((row) => row.id === id),
}));

vi.mock("../phaseStore", () => {
  const usePhaseStore = (selector: (state: typeof phaseState) => unknown) =>
    selector(phaseState);
  return {
    clearUnverifiedPhaseList: () => undefined,
    hasUnverifiedPhaseList: () => false,
    usePhaseStore: Object.assign(usePhaseStore, {
      getState: () => phaseState,
    }),
  };
});

const getCodexEntry = vi.hoisted(() =>
  vi.fn<typeof import("../api").getCodexEntry>(),
);
vi.mock("../api", () => ({
  getCodexEntry,
  listCodexEntries: vi.fn(),
  updateCodexEntry: vi.fn(),
}));
vi.mock("../search", () => ({ searchCodexEntries: vi.fn() }));

// タグ取得で始まる browser-mock の動的 import がテスト環境の破棄と競合するのを防ぐ。
vi.mock("../tagApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tagApi")>()),
  listEntryTags: vi.fn(async () => []),
  listCodexTags: vi.fn(async () => []),
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (state: { activeSceneId: string }) => unknown) =>
    selector({ activeSceneId: "scene-1" }),
}));

const entry: CodexEntry = {
  id: "entry-1",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "Alice",
  summary: "Base summary",
  content: '{"type":"doc","content":[]}',
  icon: null,
  aliases: null,
  excludedAliases: null,
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const markedSummary = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        {
          type: "text",
          text: '{"type":"doc"}',
          marks: [{ type: "authorship", attrs: { source: "human" } }],
        },
      ],
    },
  ],
});

function editAndRevert(field: HTMLElement) {
  appendSummary(field, "甲");
  undoSummary(field);
}

const workspace = { path: "/a", openRevision: 1 };
const summaryOwner = { projectId: entry.projectId, workspace };
function DetailsTab(
  props: Omit<ComponentProps<typeof DetailFields>, "summaryOwner">,
) {
  return (
    <DetailFields
      {...props}
      summaryOwner={summaryOwner}
      prepareSummaryGeneration={(canSend) => ({
        canSend,
        receive: (value) => props.onSummaryChange(summaryDraftFromPlain(value)),
      })}
    />
  );
}

function renderSummary(row: CodexEntry, text: string, readOnly = false) {
  const entry = { ...row, summary: summaryDocFromPlain(text) };
  const props = { entry, readOnly, onDelete: vi.fn() };
  render(<CodexDetailContent {...props} />);
}

describe("DetailsTab Base の概要生成", () => {
  afterEach(() => setCurrentWorkspaceIdentity(null));
  const buttonId = "codex-generate-summary";
  const base = { ...entry, summary: "", content: summaryDocFromPlain("本文") };
  function Tab({ mode = base.contextMode }: { mode?: string }) {
    const [summary, setSummary] = useState("");
    return (
      <DetailsTab
        entry={{ ...base, contextMode: mode }}
        draftContextModeRef={{ current: mode }}
        summary={summary}
        onSummaryChange={setSummary}
        onContentChange={vi.fn()}
      />
    );
  }

  beforeEach(() => {
    generate.mockReset().mockResolvedValue("概要");
    useCodexStore.setState({
      entries: [base],
      selectedEntry: base,
      completionTargets: [base],
    });
    phaseState.phasesByEntry = { "entry-1": [] };
  });

  it.each([true, false])(
    "空段落の保存値では概要生成もヒントも出さない (readOnly=%s)",
    async (readOnly) => {
      const summary = summaryDocFromPlain("");
      const onSummaryChange = vi.fn();
      render(
        <DetailsTab
          entry={{ ...base, summary }}
          summary=""
          summaryFromBlankDoc
          draftContextModeRef={{ current: base.contextMode }}
          readOnly={readOnly}
          onSummaryChange={onSummaryChange}
          onContentChange={vi.fn()}
        />,
      );
      const button = screen.queryByTestId(buttonId);
      await act(async () => button?.click());
      expect(generate).not.toHaveBeenCalled();
      expect(onSummaryChange).not.toHaveBeenCalled();
      expect(button).toBeNull();
      expect(
        screen.queryByText(i18next.t("codex.detail.summaryHint")),
      ).toBeNull();
    },
  );

  it.each(['{"type":"doc"}', "<甲>\n\n乙", "", null])(
    "読み取り専用の Base は平文で表示する (%s)",
    (plain) => {
      const summary = plain === null ? null : summaryDocFromPlain(plain);
      render(
        <CodexDetailContent
          entry={{ ...base, summary }}
          onDelete={vi.fn()}
          readOnly
        />,
      );
      expect(screen.getByTestId("codex-detail-summary")).toHaveValue(
        plain ?? "",
      );
    },
  );

  const hint = () => i18next.t("codex.detail.summaryHint");
  it.each([true, false])(
    "詳細欄で空の文書を開いても生成ボタンとヒントを出さない (readOnly=%s)",
    (readOnly) => {
      renderSummary(base, "", readOnly);
      expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe("");
      expect(screen.queryByTestId(buttonId)).toBeNull();
      expect(screen.queryByText(hint())).toBeNull();
    },
  );

  it("文のある概要を消すとすぐ生成ボタンとヒントを出す", () => {
    renderSummary(base, "概要");
    const field = screen.getByTestId("codex-detail-summary");
    expect(summaryText(field)).toBe("概要");
    replaceSummary(field, "");
    discardAllAutoSaves();
    expect(screen.getByTestId(buttonId)).toBeEnabled();
    expect(screen.getByText(hint())).toBeVisible();
  });

  const blank = summaryDocFromPlain("");
  it.each([
    ["概要", blank, 0],
    [blank, "", 1],
  ])(
    "中央を閉じたら読み直した概要で生成ボタンとヒントの有無を決める (%#)",
    async (previous, summary, count) => {
      const entry = { ...base, summary: previous };
      const props = { entry, onDelete: vi.fn() };
      const content = summaryDocFromPlain("更新後の本文");
      getCodexEntry.mockResolvedValueOnce({ ...base, summary, content });
      const { rerender } = render(
        <CodexDetailContent {...props} center="mounted" />,
      );
      rerender(<CodexDetailContent {...props} center="none" />);
      expect(await screen.findByText(content)).toBeVisible();
      expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe("");
      expect.soft(screen.queryAllByTestId(buttonId)).toHaveLength(count);
      expect.soft(screen.queryAllByText(hint())).toHaveLength(count);
    },
  );

  it("Base の入力を保存前に戻すと出典を残した正規形を 1 回送る", async ({
    onTestFinished,
  }) => {
    const { updateText } = useCodexStore.getState();
    onTestFinished(() => useCodexStore.setState({ updateText }));
    const write = vi.fn<typeof updateText>().mockResolvedValue({
      persisted: true,
      version: 1,
    });
    useCodexStore.setState({ updateText: write });
    render(
      <CodexDetailContent
        entry={{ ...base, summary: markedSummary }}
        onDelete={vi.fn()}
      />,
    );
    const field = screen.getByTestId("codex-detail-summary");
    editAndRevert(field);
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(summaryText(field)).toBe('{"type":"doc"}');
    expect(write).toHaveBeenCalledExactlyOnceWith(
      entry.id,
      { summary: summaryDraftFromStored(markedSummary) },
      expect.anything(),
    );
  });

  it.each(["hidden", "unknown"])(
    "詳細欄か一覧の保存値が %s ならボタンを隠す",
    (mode) => {
      const { rerender } = render(<Tab mode={mode} />);
      expect(screen.queryByTestId(buttonId)).toBeNull();
      rerender(<Tab />);
      expect(screen.getByTestId(buttonId)).toBeEnabled();
      rerender(<Tab mode={mode} />);
      expect(screen.queryByTestId(buttonId)).toBeNull();
      act(() =>
        useCodexStore.setState({ entries: [{ ...base, contextMode: mode }] }),
      );
      rerender(<Tab />);
      expect(screen.queryByTestId(buttonId)).toBeNull();
    },
  );

  it("親で除外を選んだ直後、再描画前に概要生成を押しても送らない", ({
    onTestFinished,
  }) => {
    // 二つのタブは排他なので、追跡タブに渡った設定変更操作だけを保持する。
    const trackingTab = vi
      .spyOn(tracking, "TrackingTab")
      .mockReturnValue(<></>);
    const { update } = useCodexStore.getState();
    onTestFinished(() => {
      trackingTab.mockRestore();
      useCodexStore.setState({ update });
    });
    useCodexStore.setState({
      update: async () => ({ persisted: true, version: 1 }),
    });
    const props = { entry: base, onDelete: vi.fn() };
    const { rerender } = render(
      <CodexDetailContent {...props} activeTab="tracking" />,
    );
    const { onContextModeChange } = trackingTab.mock.lastCall![0];
    rerender(<CodexDetailContent {...props} activeTab="details" />);
    const button = screen.getByTestId(buttonId);
    return Promise.resolve(
      act(async () => {
        onContextModeChange("hidden");
        expect(screen.getByTestId(buttonId)).toBe(button);
        expect(button).toBeEnabled();
        button.click();
      }),
    ).then(() => {
      expect(generate).not.toHaveBeenCalled();
      expect(screen.queryByTestId(buttonId)).toBeNull();
    });
  });

  it.each(["一覧", "選択項目", "補完候補"])(
    "描画後に%sだけを除外にしても送らない",
    (source) => {
      render(<Tab />);
      const button = screen.getByTestId(buttonId);
      const hidden = { ...base, contextMode: "hidden" };
      act(() => {
        if (source === "一覧") useCodexStore.setState({ entries: [hidden] });
        if (source === "選択項目")
          useCodexStore.getState().setSelectedEntry(hidden);
        if (source === "補完候補")
          useCodexStore.setState({ completionTargets: [hidden] });
        button.click();
      });
      expect(generate).not.toHaveBeenCalled();
      expect(screen.queryByTestId(buttonId)).toBeNull();
    },
  );

  it("別項目または別作品の保存値が除外でも、公開項目は生成できる", () => {
    const other = { ...base, id: "other", contextMode: "hidden" };
    useCodexStore.setState({
      entries: [other],
      selectedEntry: { ...other, id: base.id, projectId: "other-project" },
      completionTargets: [other],
    });
    render(<Tab />);
    expect(screen.getByTestId(buttonId)).toBeEnabled();
  });

  it.each(["検索", "種別"])(
    "%sで一覧から外れた選択項目は、公開への保存中も失敗後も生成できない",
    (filter) => {
      const hidden = { ...base, contextMode: "hidden" };
      const store = useCodexStore.getState();
      useCodexStore.setState({ entries: [hidden] });
      store.setSelectedEntry(hidden);
      vi.mocked(searchCodexEntries).mockResolvedValue([]);
      vi.mocked(listCodexEntries).mockResolvedValue([]);
      const filtered =
        filter === "検索"
          ? store.search("別項目")
          : store.setFilterType("location");
      return filtered.then(() => {
        expect(useCodexStore.getState().entries).toEqual([]);
        expect(useCodexStore.getState().selectedEntry).toBe(hidden);
        let fail!: () => void;
        vi.mocked(updateCodexEntry).mockReturnValueOnce(
          new Promise((resolve) => {
            fail = () => resolve(undefined);
          }),
        );
        const saving = store.update(base.id, { contextMode: base.contextMode });
        const { rerender } = render(<Tab />);
        expect(screen.queryByTestId(buttonId)).toBeNull();
        fail();
        return saving.then((result) => {
          expect(result.persisted).toBe(false);
          rerender(<Tab />);
          expect(screen.queryByTestId(buttonId)).toBeNull();
          expect(generate).not.toHaveBeenCalled();
        });
      });
    },
  );

  it.each(["details", "tracking"])(
    "親が %s で本文を取り込んだ後、同じ項目の再描画で持ち主を付け替えない",
    async (activeTab) => {
      setCurrentWorkspaceIdentity(workspace);
      generate.mockRejectedValueOnce(new Error());
      const props = { entry: base, onDelete: vi.fn() };
      const { rerender } = render(
        <CodexDetailContent {...props} activeTab={activeTab} />,
      );
      setCurrentWorkspaceIdentity({ path: "/b", openRevision: 2 });
      rerender(
        <CodexDetailContent
          {...props}
          entry={{ ...base }}
          activeTab="details"
        />,
      );
      fireEvent.click(screen.getByTestId(buttonId));
      await waitFor(() =>
        expect(generate).toHaveBeenCalledExactlyOnceWith(
          base.name,
          "本文",
          {
            projectId: base.projectId,
            workspace,
          },
          expect.any(Function),
        ),
      );
    },
  );

  it("項目を保存する間は、概要の生成の送出を許さない", async () => {
    const draft = { current: base.contextMode };
    render(
      <DetailsTab
        entry={base}
        draftContextModeRef={draft}
        summary=""
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );
    const finish = beginEntryExclusion(base.id);
    try {
      await act(async () => screen.getByTestId(buttonId).click());
      const canSend = generate.mock.calls[0][3]!;
      expect(canSend()).toBe(false);
      finish();
      expect(canSend()).toBe(true);
      markEntryUnverified(base.id);
      expect(canSend()).toBe(false);
      clearEntryUnverified(base.id);
      draft.current = "hidden";
      expect(canSend()).toBe(false);
      draft.current = base.contextMode;
      act(() => useCodexStore.setState({ completionTargets: [] }));
      expect(canSend()).toBe(false);
    } finally {
      finish();
      clearEntryUnverified(base.id);
    }
  });

  it("公開項目の概要を編集しなければ、生成結果が概要欄に入る", async () => {
    render(<Tab />);
    fireEvent.click(screen.getByTestId(buttonId));
    await waitFor(() =>
      expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
        "概要",
      ),
    );
  });

  it("生成中に概要を入力して消しても二度送らない", async () => {
    let finish!: (value: string) => void;
    generate.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<Tab />);
    fireEvent.click(screen.getByTestId(buttonId));
    const summary = screen.getByTestId("codex-detail-summary");
    replaceSummary(summary, "手入力");
    expect(screen.queryByTestId(buttonId)).toBeNull();
    replaceSummary(summary, "");
    const button = screen.getByTestId(buttonId);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(generate).toHaveBeenCalledExactlyOnceWith(
      base.name,
      "本文",
      summaryOwner,
      expect.any(Function),
    );
    await act(() => finish("概要"));
  });
});

describe("DetailsTab Phase preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCodexStore.setState({
      previewPhaseByEntry: {},
      setPreviewPhase: vi.fn(),
    });
    phaseState.phasesByEntry = { "entry-1": [{ ...phase }] };
    phaseState.updatePhase.mockReset();
    phaseState.loadPhasesForEntry.mockReset();
    phaseState.loadPhasesForEntry.mockResolvedValue(undefined);
    useEditorSessionStore.getState().resetForProject();
    useExternalWriteStore.getState().clear();
  });

  afterEach(async () => {
    useExternalWriteStore.getState().clear();
    await flushAllAutoSaves().catch(() => {});
    // 保存できなかった下書きは次の表示へ戻るので、試験どうしでは破棄する。
    discardAllAutoSaves();
    useEditorSessionStore.getState().resetForProject();
    vi.restoreAllMocks();
    setCurrentWorkspaceIdentity(null);
  });

  it.each(["編集中の表示", "プレビュー", "継承元", "改名の波及"])(
    "%s の段階は外部更新で再読し、閉じた後は通知先から外れる",
    async (mode) => {
      const rename = mode === "改名の波及";
      if (mode === "プレビュー")
        useCodexStore.setState({
          previewPhaseByEntry: { [entry.id]: phase.id },
        });
      if (mode === "継承元" || rename) {
        phaseState.phasesByEntry["entry-1"] = [
          { ...phase, id: "earlier" },
          { ...phase, summaryOverride: null, contentOverride: null },
        ];
      }
      const view = render(
        <DetailsTab
          entry={entry}
          draftContextModeRef={{ current: entry.contextMode }}
          summary={entry.summary ?? ""}
          onSummaryChange={vi.fn()}
          onContentChange={vi.fn()}
        />,
      );
      const notify = () =>
        notifyOpenDocuments(
          {
            id: 1,
            sequence: 1,
            timestamp: 1,
            eventUid: "phase-change",
            projectId: entry.projectId,
            sessionId: "other",
            domain: "codex",
            opType: rename ? "codex.renamePropagate" : "phase.update",
            entityType: rename ? "codex_entry" : "phase",
            entityId: rename
              ? entry.id
              : mode === "継承元"
                ? "earlier"
                : phase.id,
            sceneId: null,
            payload: "{}",
            prevHash: "0",
            hash: "1",
          },
          false,
          () => true,
        );
      phaseState.loadPhasesForEntry.mockClear();
      await act(async () => {
        notify();
      });
      expect(phaseState.loadPhasesForEntry).toHaveBeenCalledExactlyOnceWith(
        entry.id,
      );
      view.unmount();
      useExternalWriteStore.getState().clear();
      notify();
      expect(useExternalWriteStore.getState().reloadNonce).toEqual({});
    },
  );

  it("概要を生成するときは表示した項目の名前・本文・持ち主を一緒に渡す", async () => {
    setCurrentWorkspaceIdentity(workspace);
    useCodexStore.setState({ previewPhaseByEntry: {} });
    phaseState.phasesByEntry = { "entry-1": [] };
    vi.spyOn(policyGuard, "blockIfPolicyOff").mockReturnValue(false);
    const generate = vi
      .spyOn(chatApi, "generateSynopsisFromContent")
      .mockResolvedValue("概要");
    const onSummaryChange = vi.fn();
    render(
      <DetailsTab
        entry={{ ...entry, summary: "", content: summaryDocFromPlain("本文") }}
        draftContextModeRef={{ current: entry.contextMode }}
        summary=""
        onSummaryChange={onSummaryChange}
        onContentChange={vi.fn()}
      />,
    );
    setCurrentWorkspaceIdentity({ path: "/b", openRevision: 2 });
    fireEvent.click(screen.getByTestId("codex-generate-summary"));
    await waitFor(() =>
      expect(onSummaryChange).toHaveBeenCalledWith(summaryDocFromPlain("概要")),
    );
    expect(generate).toHaveBeenCalledWith(
      entry.name,
      "本文",
      {
        projectId: entry.projectId,
        workspace,
      },
      expect.any(Function),
    );
  });

  it.each([
    ["送信が止まった", () => Promise.reject(new Error("blocked"))],
    ["生成が終わった", () => Promise.resolve("概要")],
  ])(
    "概要の生成を待つ間に bodyWrite がオフになり%s時は、概要を変えず拒否だけを出す",
    async (_, result) => {
      setCurrentWorkspaceIdentity(workspace);
      useCodexStore.setState({ previewPhaseByEntry: {} });
      phaseState.phasesByEntry = { "entry-1": [] };
      const policy = vi
        .spyOn(policyGuard, "blockIfPolicyOff")
        .mockReturnValue(false);
      const error = vi.spyOn(toast, "error");
      vi.spyOn(chatApi, "generateSynopsisFromContent").mockImplementationOnce(
        () => {
          policy.mockReturnValue(true);
          return result();
        },
      );
      const onSummaryChange = vi.fn();
      render(
        <DetailsTab
          entry={{
            ...entry,
            summary: "",
            content: summaryDocFromPlain("本文"),
          }}
          draftContextModeRef={{ current: entry.contextMode }}
          summary=""
          onSummaryChange={onSummaryChange}
          onContentChange={vi.fn()}
        />,
      );
      error.mockClear();
      fireEvent.click(screen.getByTestId("codex-generate-summary"));
      await waitFor(() => expect(policy).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(onSummaryChange).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    },
  );

  it.each(["summary", "content"] as const)(
    "復元した %s の保持と写す選択を分け、選択後の再開では聞かない",
    async (field) => {
      const key = `codex-phase:${entry.id}:${phase.id}:${field}`;
      const target = { ...phase, summaryOverride: null, contentOverride: null };
      phaseState.phasesByEntry["entry-1"] = [
        { ...phase, id: "earlier", contextModeOverride: "hidden" },
        target,
      ];
      const draft = { value: "復元稿", base: null, needsChoice: true };
      holdDetachedDraft(key, {
        status: () => "unsaved",
        flush: async () => {},
        cancel: vi.fn(),
        read: () => draft,
      });
      onTestFinished(() => discardDetachedDrafts(key));
      const open = () =>
        render(
          <DetailsTab
            entry={entry}
            summary=""
            draftContextModeRef={{ current: entry.contextMode }}
            onContentChange={vi.fn()}
            onSummaryChange={vi.fn()}
          />,
        );
      const view = open();
      await act(async () => {
        fireEvent.click(screen.getByTestId("phase-keep-mine"));
      });
      act(() => useExternalWriteStore.getState().clear());
      await act(async () => {
        await flushAllAutoSaves();
      });
      expect(phaseState.updatePhase).not.toHaveBeenCalled();
      if (field === "summary")
        fireEvent.click(screen.getByDisplayValue(draft.value));
      else fireEvent.click(screen.getByTestId("mock-content-value"));
      fireEvent.click(screen.getByText(i18next.t("phase.cancelAction")));
      view.unmount();
      await flushAllAutoSaves();
      expect(phaseState.updatePhase).not.toHaveBeenCalled();
      const next = open();
      if (field === "summary")
        fireEvent.click(screen.getByDisplayValue(draft.value));
      else fireEvent.click(screen.getByTestId("mock-content-value"));
      fireEvent.click(screen.getByText(i18next.t("phase.copyAction")));
      next.unmount();
      await flushAllAutoSaves().catch(() => {});
      expect(phaseState.updatePhase).toHaveBeenCalledWith(
        phase.id,
        { [`${field}Override`]: draft.value },
        expect.anything(),
      );
      phaseState.updatePhase
        .mockClear()
        .mockResolvedValue({ ...target, version: 4 });
      open();
      await waitFor(() =>
        expect(phaseState.updatePhase).toHaveBeenCalledOnce(),
      );
      const notice = { name: i18next.t("phase.copyNotice") };
      expect(screen.queryByRole("dialog", notice)).toBeNull();
      expect(screen.getAllByRole("button", notice)).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "退避元を待っている間の選択を復元稿に適用しない（並べ替え: %s）",
    async (reorder) => {
      const key = `codex-phase:${entry.id}:${phase.id}:summary`;
      let finish!: () => void;
      const saving = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let waiting = true;
      holdDetachedDraft(key, {
        status: () => (waiting ? "saving" : "unsaved"),
        flush: () => saving,
        cancel: vi.fn(),
        read: () => ({ value: "戻した文", base: null }),
      });
      onTestFinished(() => discardDetachedDrafts(key));
      const target = { ...phase, summaryOverride: null };
      const source = { ...phase, id: "earlier", contextModeOverride: "hidden" };
      phaseState.phasesByEntry["entry-1"] = [source, target];
      const tab = () => (
        <DetailsTab
          entry={entry}
          summary=""
          draftContextModeRef={{ current: entry.contextMode }}
          onContentChange={vi.fn()}
          onSummaryChange={vi.fn()}
        />
      );
      const view = render(tab());
      fireEvent.click(screen.getByDisplayValue("Preview summary"));
      const notice = { name: i18next.t("phase.copyNotice") };
      expect(screen.getByRole("dialog", notice)).toBeInTheDocument();
      if (reorder) {
        phaseState.phasesByEntry["entry-1"] = [
          source,
          { ...source, id: "later", contextModeOverride: null },
          target,
        ];
        view.rerender(tab());
      }
      waiting = false;
      await act(async () => {
        finish();
      });
      expect(screen.queryByRole("dialog", notice)).toBeNull();
      expect(screen.getByDisplayValue("戻した文")).toHaveAttribute("readonly");
      view.unmount();
      await flushAllAutoSaves();
      expect(phaseState.updatePhase).not.toHaveBeenCalled();
    },
  );

  it("空の上書きを外して開き直すと、退避した概要を選べる", async () => {
    const key = `codex-phase:${entry.id}:${phase.id}:summary`;
    holdDetachedDraft(key, {
      status: () => "unsaved",
      flush: async () => {},
      cancel: vi.fn(),
      read: () => ({ value: "戻した文", base: null }),
    });
    onTestFinished(() => discardDetachedDrafts(key));
    const open = (summaryOverride: string | null) => {
      phaseState.phasesByEntry["entry-1"] = [
        { ...phase, id: "earlier", contextModeOverride: "hidden" },
        { ...phase, summaryOverride },
      ];
      return render(
        <DetailsTab
          entry={entry}
          summary=""
          draftContextModeRef={{ current: entry.contextMode }}
          onContentChange={vi.fn()}
          onSummaryChange={vi.fn()}
        />,
      );
    };
    phaseState.updatePhase.mockResolvedValue({ ...phase, summaryOverride: "" });
    const first = open(null);
    fireEvent.click(screen.getByDisplayValue("戻した文"));
    fireEvent.click(screen.getByText(i18next.t("phase.emptyAction")));
    first.unmount();
    await flushAllAutoSaves();
    expect(phaseState.updatePhase).toHaveBeenCalledWith(
      phase.id,
      { summaryOverride: "" },
      expect.anything(),
    );
    const second = open("");
    expect(screen.getByDisplayValue("")).not.toHaveAttribute("readonly");
    second.unmount();
    const third = open(null);
    expect(screen.getByDisplayValue("戻した文")).toHaveAttribute("readonly");
    third.unmount();
    await flushAllAutoSaves();
    expect(phaseState.updatePhase).toHaveBeenCalledOnce();
  });

  it.each(["明示", "継承"] as const)(
    "%s概要は別の窓が編集中なら読み取り専用",
    (summaryKind) => {
      phaseState.phasesByEntry["entry-1"] = [
        {
          ...phase,
          summaryOverride: summaryKind === "明示" ? "段階の概要" : null,
        },
      ];
      render(
        <DetailsTab
          entry={entry}
          readOnly
          draftContextModeRef={{ current: entry.contextMode }}
          summary={entry.summary ?? ""}
          onSummaryChange={vi.fn()}
          onContentChange={vi.fn()}
        />,
      );

      const field = screen.getByTestId("codex-phase-summary");
      expect(field).toHaveAttribute("readonly");
      act(() => fireEvent.change(field, { target: { value: "変更" } }));
      expect(phaseState.updatePhase).not.toHaveBeenCalled();
    },
  );

  it("通常の詳細窓では時期の概要を編集できる", () => {
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("codex-phase-summary")).not.toHaveAttribute(
      "readonly",
    );
  });

  it("forces the content editor read-only while previewing an exact Phase", () => {
    useCodexStore.setState({ previewPhaseByEntry: { [entry.id]: phase.id } });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("mock-codex-content-editor")).toHaveAttribute(
      "data-read-only",
      "true",
    );
  });

  it.todo(
    "B-10 受入れ：文書形の Phase 概要を元へ戻しても mark を失わない (debounce)",
  );
  it.todo(
    "B-10 受入れ：文書形の Phase 概要を元へ戻しても mark を失わない (unmount)",
  );

  // 望ましい挙動ではなく、同値保存の省略が入るまでの制限を記録する。
  it("現状の制限：文書形の Phase 概要は、触って戻すと平文で書かれる（B-10 の受入れで反転する。出典付きの Phase 概要は B-10 まで作られない）", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let stored = { ...phase, summaryOverride: markedSummary };
    phaseState.phasesByEntry = { "entry-1": [stored] };
    phaseState.updatePhase.mockImplementation(async (_id, patch) => {
      stored = { ...stored, ...patch, version: stored.version + 1 };
      return stored;
    });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );
    const field =
      screen.getByPlaceholderText<HTMLTextAreaElement>(
        "このフェーズ以降の概要...",
      );
    const plain = field.value;
    expect(plain).toBe('{"type":"doc"}');
    editAndRevert(field);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(phaseState.updatePhase).toHaveBeenCalledExactlyOnceWith(
      phase.id,
      { summaryOverride: plain },
      {
        baseVersion: phase.version,
        callerNotifiesConflict: true,
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
    expect(stored.summaryOverride).toBe(plain);
  });

  it("継承中の Phase と Base の対照を LF の平文で開き、表示だけでは保存しない", async () => {
    phaseState.phasesByEntry = {
      "entry-1": [{ ...phase, summaryOverride: null }],
    };
    renderSummary(entry, "甲\r乙\n\n丙");
    expect(
      screen.getByPlaceholderText("このフェーズ以降の概要..."),
    ).toHaveValue("甲\n乙\n\n丙");
    const base = screen.getByText(/^Base:/);
    expect(base.textContent).toBe("Base: 甲\n乙\n\n丙");
    expect(base).toHaveClass("whitespace-pre-wrap");
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(phaseState.updatePhase).not.toHaveBeenCalled();
    expect(updateCodexEntry).not.toHaveBeenCalled();
  });

  it("Phase プレビューで CRLF と LF だけの差は表示しない", () => {
    phaseState.phasesByEntry = {
      "entry-1": [{ ...phase, summaryOverride: "甲\r\n乙" }],
    };
    useCodexStore.setState({ previewPhaseByEntry: { [entry.id]: phase.id } });
    renderSummary(entry, "甲\n乙");
    expect(screen.queryByText(/^Base:/)).toBeNull();
    expect(screen.getByTestId("codex-detail-summary")).toHaveValue("甲\n乙");
  });

  it("上書きが無い Phase の入力欄は base の平文を継承し、対照も平文で表示する", () => {
    const plain = '{"type":"doc"}';
    phaseState.phasesByEntry = {
      "entry-1": [{ ...phase, summaryOverride: null }],
    };
    render(
      <DetailsTab
        entry={{ ...entry, summary: summaryDocFromPlain(plain) }}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={summaryDraftFromPlain(plain)}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );
    expect(
      screen.getByPlaceholderText("このフェーズ以降の概要..."),
    ).toHaveValue(plain);
    expect(screen.getByText(`Base: ${plain}`)).toBeInTheDocument();
  });

  it("同じ平文の Phase プレビューと文書の base を差分として表示しない", () => {
    useCodexStore.setState({ previewPhaseByEntry: { [entry.id]: phase.id } });
    const summary = phase.summaryOverride ?? "";
    const { container } = render(
      <DetailsTab
        entry={{ ...entry, summary: summaryDocFromPlain(summary) }}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={summary}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("codex-detail-summary")).toHaveValue(summary);
    expect(container.textContent).not.toContain("Base:");
  });

  it.each([true, false])(
    "Base の概要を平文で表示する (preview=%s)",
    (preview) => {
      if (preview)
        useCodexStore.setState({
          previewPhaseByEntry: { [entry.id]: phase.id },
        });
      const summary = "テストの概要";
      phaseState.phasesByEntry = {
        "entry-1": [
          { ...phase, summaryOverride: summaryDocFromPlain('{"type":"doc"}') },
        ],
      };
      render(
        <DetailsTab
          entry={{ ...entry, summary: summaryDocFromPlain(summary) }}
          draftContextModeRef={{ current: entry.contextMode }}
          summary={summary}
          onSummaryChange={vi.fn()}
          onContentChange={vi.fn()}
        />,
      );

      const base = screen.getByText("Base: テストの概要");
      expect(base).toBeInTheDocument();
      expect(base).toHaveClass("whitespace-pre-wrap");
      if (preview) {
        expect(screen.getByText('{"type":"doc"}')).toBeInTheDocument();
        expect(base.parentElement).not.toHaveTextContent('"content":');
      } else {
        // summaryPlainOrNull を二重にかけると別の値になる。
        expect(
          screen.getByPlaceholderText("このフェーズ以降の概要..."),
        ).toHaveValue(
          summaryPlainOrNull(summaryDocFromPlain('{"type":"doc"}')),
        );
      }
    },
  );

  it("carries the store's onFailure cause on the Phase save error", async () => {
    const cause = Object.assign(new Error("WORKSPACE_QUARANTINED: fenced"), {
      code: "WORKSPACE_QUARANTINED",
    });
    phaseState.updatePhase.mockImplementationOnce(
      async (
        _id: string,
        _data: unknown,
        options: { onFailure?: (cause: unknown) => void },
      ) => {
        options.onFailure?.(cause);
        return null;
      },
    );
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "phase summary changed" },
    });
    let reason: unknown;
    await act(async () => {
      reason = await flushAllAutoSaves().catch((e: unknown) =>
        e instanceof AggregateError ? e.errors[0] : e,
      );
    });
    expect(reason).toBeInstanceOf(AlreadyNotifiedSaveError);
    expect((reason as AlreadyNotifiedSaveError).cause).toBe(cause);
    discardAllAutoSaves();
  });

  it("serializes Phase summary/content with the loaded and returned versions", async () => {
    phaseState.updatePhase.mockImplementation(async (_id, patch) => {
      const row = phaseState.phasesByEntry["entry-1"][0];
      const saved = { ...row, ...patch, version: row.version + 1 };
      phaseState.phasesByEntry["entry-1"] = [saved];
      return saved;
    });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );
    // 最後の引数は、本文を運ばない保存だけが渡す保存前の版。
    const from: (number | undefined)[] = [];
    const phaseKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    const peer = createEditorInstanceId("peer-watch");
    registerPersistedBindingHandler(phaseKey, peer, (...args) => {
      from.push(args[3]);
    });

    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "phase summary changed" },
    });
    await act(async () => {
      await flushAllAutoSaves();
    });
    fireEvent.click(screen.getByTestId("mock-content-change"));
    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(phaseState.updatePhase).toHaveBeenNthCalledWith(
      1,
      "phase-1",
      { summaryOverride: "phase summary changed" },
      {
        baseVersion: 3,
        callerNotifiesConflict: true,
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
    expect(phaseState.updatePhase).toHaveBeenNthCalledWith(
      2,
      "phase-1",
      { contentOverride: "phase content changed" },
      {
        baseVersion: 4,
        callerNotifiesConflict: true,
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
    expect(from).toEqual([3, undefined]);
    unregisterPersistedBindingHandler(phaseKey, peer);
  });

  it("uses the exact Phase DocumentKey for live sync and dirty tracking", async () => {
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 4 });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    const phaseDocumentKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    expect(
      screen
        .getByTestId("mock-codex-content-editor")
        .getAttribute("data-live-document-key"),
    ).toBe(JSON.stringify(phaseDocumentKey));

    fireEvent.click(screen.getByTestId("mock-content-change"));
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(true);
    expect(
      useEditorSessionStore.getState().isDocumentDirty({
        kind: "codex",
        id: entry.id,
        phaseId: null,
      }),
    ).toBe(false);

    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(false);
  });

  it("drops an older Phase debounce snapshot when the exact peer body takes ownership", async () => {
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 5 });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("mock-content-change"));
    fireEvent.click(screen.getByTestId("mock-external-content"));
    act(() => {
      // 相手はこの欄が持つ版 3 を照合して本文を保存した。
      phaseState.phasesByEntry["entry-1"] = [
        { ...phase, contentOverride: "peer phase content", version: 4 },
      ];
      announcePersistedBinding(
        { kind: "codex", id: entry.id, phaseId: phase.id },
        createEditorInstanceId("peer"),
        {
          kind: "codex",
          id: entry.id,
          phaseId: phase.id,
          loadedVersion: 4,
        },
        undefined,
        undefined,
        undefined,
        3,
      );
    });
    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "summary after peer body" },
    });

    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(phaseState.updatePhase).toHaveBeenCalledTimes(1);
    expect(phaseState.updatePhase).toHaveBeenCalledWith(
      phase.id,
      { summaryOverride: "summary after peer body" },
      {
        baseVersion: 4,
        callerNotifiesConflict: true,
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
  });

  it("pauses the exact Phase autosaves while its external conflict is unresolved", async () => {
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 4 });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    const phaseDocumentKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    await act(async () => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: phaseDocumentKey,
        sceneId: entry.id,
        domain: "codex",
        opType: "phase.update",
        entityId: phase.id,
      });
      await Promise.resolve();
    });
    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "paused draft" },
    });

    await expect(flushAllAutoSaves()).rejects.toThrow(
      "unresolved external edit conflict",
    );
    expect(phaseState.updatePhase).not.toHaveBeenCalled();
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(true);

    await act(async () => {
      useExternalWriteStore.getState().shiftConflict(phaseDocumentKey);
      await Promise.resolve();
    });
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(phaseState.updatePhase).toHaveBeenCalledOnce();
  });

  it("active Phase が変わっても旧 Phase conflict の queued draft を再開しない", async () => {
    const { rerender } = render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );
    const phaseDocumentKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "phase-1 draft" },
    });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: phaseDocumentKey,
        sceneId: entry.id,
        domain: "codex",
        opType: "phase.update",
        entityId: phase.id,
      });
    });

    phaseState.phasesByEntry = {
      "entry-1": [
        {
          ...phase,
          id: "phase-2",
          label: "Phase 2",
          summaryOverride: "phase-2 summary",
          version: 10,
        },
      ],
    };
    rerender(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    await expect(flushAllAutoSaves()).rejects.toThrow(
      "unresolved external edit conflict",
    );
    expect(phaseState.updatePhase).not.toHaveBeenCalled();
    expect(screen.getByTestId("phase-keep-mine")).toBeInTheDocument();
  });

  it("rebases Keep Mine on the refreshed Phase version before resuming autosave", async () => {
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 9 });
    phaseState.loadPhasesForEntry.mockImplementation(async () => {
      phaseState.phasesByEntry = {
        "entry-1": [{ ...phase, version: 8 }],
      };
    });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    const phaseDocumentKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "local winner" },
    });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: phaseDocumentKey,
        sceneId: entry.id,
        domain: "codex",
        opType: "phase.update",
        entityId: phase.id,
      });
    });
    fireEvent.click(screen.getByTestId("phase-keep-mine"));
    await waitFor(() =>
      expect(phaseState.loadPhasesForEntry).toHaveBeenCalledWith(entry.id),
    );

    act(() => {
      useExternalWriteStore.getState().shiftConflict(phaseDocumentKey);
    });
    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(phaseState.updatePhase).toHaveBeenCalledWith(
      phase.id,
      { summaryOverride: "local winner" },
      {
        baseVersion: 8,
        callerNotifiesConflict: true,
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(false);
  });

  it("reload discards the Phase draft only after applying refreshed content and version", async () => {
    phaseState.loadPhasesForEntry.mockImplementation(async () => {
      phaseState.phasesByEntry = {
        "entry-1": [
          {
            ...phase,
            summaryOverride: markedSummary,
            contentOverride: "persisted phase content",
            version: 8,
          },
        ],
      };
    });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    const phaseDocumentKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "discard me" },
    });
    fireEvent.click(screen.getByTestId("mock-content-change"));
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: phaseDocumentKey,
        sceneId: entry.id,
        domain: "codex",
        opType: "phase.update",
        entityId: phase.id,
      });
    });

    fireEvent.click(screen.getByTestId("phase-reload"));
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce(phaseDocumentKey);
    });

    // summaryPlainOrNull を二重にかけると別の値になる。
    await waitFor(() =>
      expect(
        screen.getByDisplayValue(summaryPlainOrNull(markedSummary)!),
      ).toBeInTheDocument(),
    );
    expect(screen.getByTestId("mock-content-value")).toHaveTextContent(
      "persisted phase content",
    );
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(false);

    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(phaseState.updatePhase).not.toHaveBeenCalled();
  });

  it("reload accepts an externally deleted Phase and releases its dirty conflict", async () => {
    phaseState.loadPhasesForEntry.mockImplementation(async () => {
      phaseState.phasesByEntry = { "entry-1": [] };
    });
    render(
      <DetailsTab
        entry={entry}
        draftContextModeRef={{ current: entry.contextMode }}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );
    const phaseDocumentKey = {
      kind: "codex" as const,
      id: entry.id,
      phaseId: phase.id,
    };
    fireEvent.change(screen.getByDisplayValue("Preview summary"), {
      target: { value: "discard deleted phase draft" },
    });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: phaseDocumentKey,
        sceneId: entry.id,
        domain: "codex",
        opType: "phase.delete",
        entityId: phase.id,
      });
    });

    fireEvent.click(screen.getByTestId("phase-reload"));
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce(phaseDocumentKey);
    });

    await waitFor(() =>
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(0),
    );
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(false);
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(phaseState.updatePhase).not.toHaveBeenCalled();
  });

  it.each(["hidden", "unknown-mode"])(
    "起点を失った %s の Phase があっても警告帯を出さない",
    (mode) => {
      phaseState.phasesByEntry = {
        "entry-1": [
          { ...phase, anchorNodeId: null, contextModeOverride: mode },
        ],
      };
      render(
        <DetailsTab
          entry={entry}
          draftContextModeRef={{ current: entry.contextMode }}
          summary={entry.summary ?? ""}
          onSummaryChange={vi.fn()}
          onContentChange={vi.fn()}
        />,
      );
      expect(
        screen.queryByTestId("orphaned-hiding-phase-notice-details"),
      ).not.toBeInTheDocument();
    },
  );
});
