// @vitest-environment happy-dom
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries, projects } from "@/db/schema";
import { createBrowserMock } from "@/lib/browser-mock";
import { installBrowserMock } from "@/lib/tauri";
import i18next from "i18next";
import { toast } from "sonner";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as projectApi from "@/features/project/api";
import * as codexApi from "../api";
import { getPromptCatalog } from "@/prompts/index";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import * as visibility from "../context/codexHiddenFromAi";
import * as phaseApi from "../phaseApi";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import type { CodexEntry } from "../api";
import type { CodexEntryPhase } from "../phaseApi";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { DetailsTab } from "./DetailsTab";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
} from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";

const send = vi.hoisted(() =>
  vi.fn(async () => ({ blocks: [{ type: "text", content: "概要" }] })),
);
vi.mock("@/features/chat/lazyTransportApi", () => ({
  loadSingleShotTransport: async () => ({ invokeSingleShotChat: send }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: vi.fn(() => false),
}));
vi.mock("@/features/license/gate", () => ({
  blockIfUnlicensed: vi.fn(() => false),
}));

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
  projectResolutionModeMissing: false,
  updatePhase: vi.fn(),
  loadPhasesForEntry: vi.fn(async () => {}),
};

vi.mock("../phaseStore", () => {
  const usePhaseStore = (selector: (state: typeof phaseState) => unknown) =>
    selector(phaseState);
  return {
    usePhaseStore: Object.assign(usePhaseStore, {
      getState: () => phaseState,
    }),
  };
});

const codexState: {
  entries: CodexEntry[];
  previewPhaseByEntry: Record<string, string | null>;
  setPreviewPhase: ReturnType<typeof vi.fn>;
} = {
  entries: [],
  previewPhaseByEntry: { "entry-1": phase.id },
  setPreviewPhase: vi.fn(),
};

vi.mock("../codexStore", () => ({
  useCodexStore: (selector: (state: typeof codexState) => unknown) =>
    selector(codexState),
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

let fixture: Awaited<ReturnType<typeof createBrowserMock>>;
afterAll(() => fixture?.close());

describe("DetailsTab 概要生成", () => {
  const buttonId = "codex-generate-summary";
  const base = { ...entry, summary: "", content: summaryDocFromPlain("基底") };
  const onSummaryChange = vi.fn();
  const tab = (value = base) => (
    <DetailsTab
      entry={value}
      summary=""
      onSummaryChange={onSummaryChange}
      onContentChange={vi.fn()}
    />
  );
  function holdPhaseRead() {
    let release!: () => void;
    const pending = new Promise<CodexEntryPhase[]>((resolve) => {
      release = () => resolve([]);
    });
    const read = vi
      .spyOn(phaseApi, "listPhasesByEntryIds")
      .mockReturnValueOnce(pending);
    return { release, read };
  }
  function holdSavedRead() {
    let release!: () => void;
    const pending = new Promise<CodexEntry>((resolve) => {
      release = () => resolve(base);
    });
    const read = vi
      .spyOn(codexApi, "getCodexEntry")
      .mockReturnValueOnce(pending);
    return { release, read };
  }
  const setDbMode = (contextMode: string) =>
    db
      .update(codexEntries)
      .set({ contextMode })
      .where(eq(codexEntries.id, base.id));

  beforeAll(async () => {
    fixture = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    installBrowserMock(fixture);
    await db.insert(projects).values({ id: entry.projectId, title: "試験" });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    publishCurrentProjectId(base.projectId);
    vi.mocked(blockIfPolicyOff).mockReset();
    vi.mocked(blockIfUnlicensed).mockReset();
    vi.spyOn(toast, "error");
    codexState.entries = [];
    codexState.previewPhaseByEntry = {};
    phaseState.phasesByEntry = { "entry-1": [] };
    phaseState.projectResolutionModeMissing = false;
    await db.delete(codexEntries).where(eq(codexEntries.id, base.id));
    await db.insert(codexEntries).values(base);
  });
  afterEach(() => {
    publishCurrentProjectId(null);
    vi.restoreAllMocks();
  });

  it.each(["hidden", "unknown"])(
    "詳細欄と一覧のどちらかが %s ならすぐ隠し、両方公開なら判定を待たずに出す",
    (contextMode) => {
      const lookup = vi.spyOn(visibility, "listCodexIdsHiddenFromAi");
      const evidence = vi.spyOn(
        visibility,
        "listCodexIdsHiddenFromAiWithEvidence",
      );
      codexState.entries = [base];
      const { rerender } = render(tab({ ...base, contextMode }));
      expect(screen.queryByTestId(buttonId)).toBeNull();
      rerender(tab());
      expect(screen.getByTestId(buttonId)).toBeEnabled();
      codexState.entries = [{ ...base, contextMode }];
      rerender(tab());
      expect(screen.queryByTestId(buttonId)).toBeNull();
      // 絞り込み等で対象行が一覧に無い時は詳細欄の値だけを見る。
      codexState.entries = [{ ...base, projectId: "other", contextMode }];
      rerender(tab());
      expect(screen.getByTestId(buttonId)).toBeEnabled();
      rerender(tab({ ...base, contextMode }));
      expect(screen.queryByTestId(buttonId)).toBeNull();
      expect(lookup).not.toHaveBeenCalled();
      expect(evidence).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("hidden の Phase だけなら Base の名前と本文だけを送る", async () => {
    const saved = {
      ...phase,
      anchorNodeId: null,
      contextModeOverride: "hidden",
      contentOverride: summaryDocFromPlain("段階"),
    };
    phaseState.phasesByEntry = { "entry-1": [saved] };
    vi.spyOn(phaseApi, "listPhasesByEntryIds").mockImplementation(
      async () => phaseState.phasesByEntry["entry-1"],
    );
    render(tab());
    await act(async () => fireEvent.click(screen.getByTestId(buttonId)));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        messages: [
          {
            role: "user",
            content: getPromptCatalog(
              "ja",
            ).chatApi.buildSynopsisFromContentPrompt(base.name, "基底"),
          },
        ],
      }),
      { projectId: base.projectId, pathId: "synopsis" },
    );
    expect(onSummaryChange).toHaveBeenCalledWith("概要");
  });

  it.each(["Phase override", "作品の解決モード", "行の消失"])(
    "%s を解決できなくても表示し、押したら通知も送信もしない",
    async (reason) => {
      if (reason === "Phase override")
        vi.spyOn(phaseApi, "listPhasesByEntryIds").mockResolvedValue([
          { ...phase, contextModeOverride: "unknown" },
        ]);
      else if (reason === "作品の解決モード")
        phaseState.projectResolutionModeMissing = true;
      else await db.delete(codexEntries).where(eq(codexEntries.id, base.id));
      render(tab());
      await act(async () => fireEvent.click(screen.getByTestId(buttonId)));
      expect(send).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByTestId(buttonId)).toBeEnabled();
    },
  );

  it.each(["方針", "ライセンス"])(
    "%s の拒否時は再判定も送信もしない",
    async (gate) => {
      render(tab());
      const button = await screen.findByTestId(buttonId);
      const lookup = vi.spyOn(phaseApi, "listPhasesByEntryIds");
      if (gate === "方針")
        vi.mocked(blockIfPolicyOff).mockReturnValueOnce(true);
      else vi.mocked(blockIfUnlicensed).mockReturnValueOnce(true);
      fireEvent.click(button);
      expect(blockIfPolicyOff).toHaveBeenCalledWith("bodyWrite");
      expect(lookup).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(button).toBeEnabled();
    },
  );

  it("一覧に対象がなく、表示後に DB だけ hidden に変われば送らない", async () => {
    render(tab());
    const button = await screen.findByTestId(buttonId);
    await setDbMode("hidden");
    await act(async () => {
      fireEvent.click(button);
    });
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByTestId(buttonId)).toBeEnabled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("送信準備の作品読み取り中に hidden になれば送らない", async () => {
    render(tab());
    const button = await screen.findByTestId(buttonId);
    vi.spyOn(projectApi, "getProject").mockImplementationOnce(async () => {
      await setDbMode("hidden");
      return undefined;
    });
    await act(async () => fireEvent.click(button));
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByTestId(buttonId)).toBeEnabled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(["hidden", "版違い", "削除"])(
    "Phase 読み取り中に Base が %s になれば送らない",
    async (change) => {
      render(tab());
      const button = await screen.findByTestId(buttonId);
      const { read, release } = holdPhaseRead();
      fireEvent.click(button);
      await waitFor(() => expect(read).toHaveBeenCalled());
      if (change === "削除")
        await db.delete(codexEntries).where(eq(codexEntries.id, base.id));
      else
        await db
          .update(codexEntries)
          .set({
            contextMode: change === "hidden" ? "hidden" : "mentioned",
            version: base.version + 1,
          })
          .where(eq(codexEntries.id, base.id));
      await act(async () => release());
      expect(send).not.toHaveBeenCalled();
      expect(onSummaryChange).not.toHaveBeenCalled();
      if (change === "版違い") {
        // 下書きは旧版のままでも、押し直した判定の版と保存版が一致すればよい。
        expect(button).toBeEnabled();
        await act(async () => fireEvent.click(button));
        expect(send).toHaveBeenCalledOnce();
      } else {
        expect(screen.getByTestId(buttonId)).toBeEnabled();
        expect(toast.error).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["方針", "ライセンス"])(
    "DB 判定待ちで %s が取り消されれば送らずロックを解く",
    async (gate) => {
      render(tab());
      const button = await screen.findByTestId(buttonId);
      const { read, release } = holdSavedRead();
      fireEvent.click(button);
      await waitFor(() =>
        expect(read).toHaveBeenCalledExactlyOnceWith(base.projectId, base.id),
      );
      const guard = vi.mocked(
        gate === "方針" ? blockIfPolicyOff : blockIfUnlicensed,
      );
      guard.mockReturnValueOnce(true);
      await act(async () => release());
      expect(send).not.toHaveBeenCalled();
      expect(button).toBeEnabled();
      await act(async () => fireEvent.click(button));
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("詳細欄と一覧のモードが公開の範囲で変わっても一度だけ送る", async () => {
    codexState.entries = [base];
    const { rerender } = render(tab());
    const { read, release } = holdSavedRead();
    fireEvent.click(screen.getByTestId(buttonId));
    await waitFor(() => expect(read).toHaveBeenCalled());
    const next = { ...base, contextMode: "always" };
    codexState.entries = [next];
    rerender(tab(next));
    await act(async () => release());
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["作品", "項目の作品", "項目", "欄のモード", "一覧のモード", "破棄"])(
    "最後の照合待ちの間に %s が変われば送らない",
    async (change) => {
      const { rerender, unmount } = render(tab());
      const button = await screen.findByTestId(buttonId);
      const { read, release } = holdSavedRead();
      fireEvent.click(button);
      await waitFor(() => expect(read).toHaveBeenCalled());
      if (change === "作品") publishCurrentProjectId("other-project");
      else if (change === "破棄") unmount();
      else {
        const next = { ...base };
        if (change === "項目") next.id = "other";
        if (change === "項目の作品") next.projectId = "other-project";
        if (change === "欄のモード") next.contextMode = "hidden";
        if (change === "一覧のモード")
          codexState.entries = [{ ...base, contextMode: "hidden" }];
        rerender(tab(next));
      }
      await act(async () => release());
      expect(send).not.toHaveBeenCalled();
      if (change === "欄のモード" || change === "一覧のモード")
        expect(screen.queryByTestId(buttonId)).toBeNull();
    },
  );

  it("判定中に別項目を経て元に戻っても、切替前の要求は送らない", async () => {
    const { rerender } = render(tab());
    const { release, read } = holdPhaseRead();
    fireEvent.click(screen.getByTestId(buttonId));
    await waitFor(() => expect(read).toHaveBeenCalled());
    rerender(tab({ ...base, id: "other" }));
    rerender(tab());
    await act(async () => release());
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByTestId(buttonId)).toBeEnabled();
  });

  it.each(["共通判定", "行照合"])(
    "クリック時の %s の読取失敗は通知し、版を変えずに押し直せる",
    async (step) => {
      render(tab());
      const button = await screen.findByTestId(buttonId);
      const read =
        step === "共通判定"
          ? vi.spyOn(phaseApi, "listPhasesByEntryIds")
          : vi.spyOn(codexApi, "getCodexEntry");
      read.mockRejectedValueOnce(new Error("読取失敗"));
      await act(async () => fireEvent.click(button));
      expect(send).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        i18next.t("codex.detail.aiSummaryFailed"),
      );
      expect(screen.getByTestId(buttonId)).toBeEnabled();
      await act(async () => fireEvent.click(button));
      expect(read).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("押すまで判定を始めず、判定中に連打しても一度だけ送る", async () => {
    const check = holdPhaseRead();
    render(tab());
    const button = screen.getByTestId(buttonId);
    expect(check.read).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(send).not.toHaveBeenCalled();
    await waitFor(() => expect(check.read).toHaveBeenCalledOnce());
    await act(async () => check.release());
    expect(send).toHaveBeenCalledTimes(1);
    expect(button).toBeEnabled();
  });
});

describe("DetailsTab Phase preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    codexState.previewPhaseByEntry = { "entry-1": phase.id };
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
  });

  it("forces the content editor read-only while previewing an exact Phase", () => {
    render(
      <DetailsTab
        entry={entry}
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

  it("同じ平文の Phase プレビューと文書の base を差分として表示しない", () => {
    const summary = summaryDocFromPlain(phase.summaryOverride ?? "");
    const { container } = render(
      <DetailsTab
        entry={{ ...entry, summary }}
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
      if (!preview) codexState.previewPhaseByEntry = {};
      const summary = summaryDocFromPlain("テストの概要");
      phaseState.phasesByEntry = {
        "entry-1": [
          { ...phase, summaryOverride: summaryDocFromPlain("一行目") },
        ],
      };
      render(
        <DetailsTab
          entry={{ ...entry, summary }}
          summary={summary}
          onSummaryChange={vi.fn()}
          onContentChange={vi.fn()}
        />,
      );

      const base = screen.getByText("Base: テストの概要");
      expect(base).toBeInTheDocument();
      if (preview) {
        expect(screen.getByText("一行目")).toBeInTheDocument();
        expect(base.parentElement).not.toHaveTextContent('"type":"doc"');
      } else {
        expect(
          screen.getByPlaceholderText("このフェーズ以降の概要..."),
        ).toHaveValue(summaryDocFromPlain("一行目"));
      }
    },
  );

  it("carries the store's onFailure cause on the Phase save error", async () => {
    codexState.previewPhaseByEntry = {};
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
    codexState.previewPhaseByEntry = {};
    phaseState.updatePhase
      .mockResolvedValueOnce({ ...phase, version: 4 })
      .mockResolvedValueOnce({ ...phase, version: 5 });
    render(
      <DetailsTab
        entry={entry}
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
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
    expect(from).toEqual([3, undefined]);
    unregisterPersistedBindingHandler(phaseKey, peer);
  });

  it("uses the exact Phase DocumentKey for live sync and dirty tracking", async () => {
    codexState.previewPhaseByEntry = {};
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 4 });
    render(
      <DetailsTab
        entry={entry}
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
    codexState.previewPhaseByEntry = {};
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 5 });
    render(
      <DetailsTab
        entry={entry}
        summary={entry.summary ?? ""}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("mock-content-change"));
    fireEvent.click(screen.getByTestId("mock-external-content"));
    act(() => {
      // 相手はこの欄が持つ版 3 を照合して本文を保存した。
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
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
  });

  it("pauses the exact Phase autosaves while its external conflict is unresolved", async () => {
    codexState.previewPhaseByEntry = {};
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 4 });
    render(
      <DetailsTab
        entry={entry}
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
    codexState.previewPhaseByEntry = {};
    const { rerender } = render(
      <DetailsTab
        entry={entry}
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
    codexState.previewPhaseByEntry = {};
    phaseState.updatePhase.mockResolvedValue({ ...phase, version: 9 });
    phaseState.loadPhasesForEntry.mockImplementation(async () => {
      phaseState.phasesByEntry = {
        "entry-1": [{ ...phase, version: 8 }],
      };
    });
    render(
      <DetailsTab
        entry={entry}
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
        onFailure: expect.any(Function),
        onConflict: expect.any(Function),
      },
    );
    expect(
      useEditorSessionStore.getState().isDocumentDirty(phaseDocumentKey),
    ).toBe(false);
  });

  it("reload discards the Phase draft only after applying refreshed content and version", async () => {
    codexState.previewPhaseByEntry = {};
    phaseState.loadPhasesForEntry.mockImplementation(async () => {
      phaseState.phasesByEntry = {
        "entry-1": [
          {
            ...phase,
            summaryOverride: "persisted winner",
            contentOverride: "persisted phase content",
            version: 8,
          },
        ],
      };
    });
    render(
      <DetailsTab
        entry={entry}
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

    await waitFor(() =>
      expect(screen.getByDisplayValue("persisted winner")).toBeInTheDocument(),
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
    codexState.previewPhaseByEntry = {};
    phaseState.loadPhasesForEntry.mockImplementation(async () => {
      phaseState.phasesByEntry = { "entry-1": [] };
    });
    render(
      <DetailsTab
        entry={entry}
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
      codexState.previewPhaseByEntry = {};
      phaseState.phasesByEntry = {
        "entry-1": [
          { ...phase, anchorNodeId: null, contextModeOverride: mode },
        ],
      };
      render(
        <DetailsTab
          entry={entry}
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
