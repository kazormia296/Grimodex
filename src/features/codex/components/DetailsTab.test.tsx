// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { generateSynopsisFromContent } from "@/features/chat/chatApi";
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

vi.mock("@/features/chat/chatApi", () => ({
  generateSynopsisFromContent: vi.fn(),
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
  previewPhaseByEntry: Record<string, string | null>;
  setPreviewPhase: ReturnType<typeof vi.fn>;
} = {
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
  const check = () => vi.spyOn(visibility, "listCodexIdsHiddenFromAi");
  function holdCheck() {
    let release!: (ids: Set<string>) => void;
    check().mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    return release;
  }
  const setDbMode = (contextMode: string) =>
    db
      .update(codexEntries)
      .set({ contextMode })
      .where(eq(codexEntries.id, base.id));

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(generateSynopsisFromContent).mockResolvedValue("概要");
    codexState.previewPhaseByEntry = {};
    phaseState.phasesByEntry = { "entry-1": [] };
    installBrowserMock(
      await createBrowserMock({ allowProtectedWriterTestFixtures: true }),
    );
    await db.insert(projects).values({ id: entry.projectId, title: "試験" });
    await db.insert(codexEntries).values(base);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["hidden", "missing", "failure"])(
    "DB の判定が %s なら表示しない",
    async (reason) => {
      const lookup = check();
      if (reason === "hidden") await setDbMode("hidden");
      if (reason === "missing")
        await db.delete(codexEntries).where(eq(codexEntries.id, base.id));
      if (reason === "failure")
        lookup.mockRejectedValueOnce(new Error("読取失敗"));
      await act(async () => {
        render(tab());
      });
      expect(lookup).toHaveBeenCalledWith({
        entryIds: [base.id],
        projectId: base.projectId,
      });
      expect(screen.queryByTestId(buttonId)).toBeNull();
    },
  );

  it("hidden の Phase だけなら Base を送り、不明な Phase に変われば表示しない", async () => {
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
    const { rerender } = render(tab());
    const button = await screen.findByTestId(buttonId);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(generateSynopsisFromContent).toHaveBeenCalledExactlyOnceWith(
      base.name,
      "基底",
      base.projectId,
    );
    expect(onSummaryChange).toHaveBeenCalledWith("概要");
    phaseState.phasesByEntry = {
      "entry-1": [{ ...saved, contextModeOverride: "unknown" }],
    };
    await act(async () => rerender(tab()));
    expect(screen.queryByTestId(buttonId)).toBeNull();
  });

  it.each(["方針", "ライセンス"])(
    "%s の拒否時は再判定も送信もしない",
    async (gate) => {
      render(tab());
      const button = await screen.findByTestId(buttonId);
      const lookup = check();
      if (gate === "方針")
        vi.mocked(blockIfPolicyOff).mockReturnValueOnce(true);
      else vi.mocked(blockIfUnlicensed).mockReturnValueOnce(true);
      fireEvent.click(button);
      expect(blockIfPolicyOff).toHaveBeenCalledWith("bodyWrite");
      expect(lookup).not.toHaveBeenCalled();
      expect(generateSynopsisFromContent).not.toHaveBeenCalled();
      expect(button).toBeEnabled();
    },
  );

  it("表示後に DB だけ hidden に変われば送らない", async () => {
    render(tab());
    const button = await screen.findByTestId(buttonId);
    await setDbMode("hidden");
    await act(async () => {
      fireEvent.click(button);
    });
    expect(generateSynopsisFromContent).not.toHaveBeenCalled();
  });

  it.each(["項目", "欄のモード", "版", "破棄"])(
    "判定待ちの間に %s が変われば送らない",
    async (change) => {
      const { rerender, unmount } = render(tab());
      const button = await screen.findByTestId(buttonId);
      const release = holdCheck();
      fireEvent.click(button);
      if (change === "破棄") unmount();
      else {
        const next = { ...base };
        if (change === "項目") next.id = "other";
        if (change === "欄のモード") next.contextMode = "hidden";
        if (change === "版") next.version++;
        rerender(tab(next));
        expect(screen.queryByTestId(buttonId)).toBeNull();
      }
      await act(async () => release(new Set()));
      expect(generateSynopsisFromContent).not.toHaveBeenCalled();
      if (change === "欄のモード")
        expect(screen.queryByTestId(buttonId)).toBeNull();
    },
  );

  it("表示の判定が別項目への切替後に返ってもボタンを出さない", async () => {
    const release = holdCheck();
    const { rerender } = render(tab());
    rerender(tab({ ...base, id: "missing" }));
    await act(async () => release(new Set()));
    expect(screen.queryByTestId(buttonId)).toBeNull();
  });

  it("クリック時の読取失敗では送らず、再判定で公開なら再び押せる", async () => {
    const { rerender } = render(tab());
    const button = await screen.findByTestId(buttonId);
    check().mockRejectedValueOnce(new Error("読取失敗"));
    await act(async () => {
      fireEvent.click(button);
    });
    expect(generateSynopsisFromContent).not.toHaveBeenCalled();
    expect(screen.queryByTestId(buttonId)).toBeNull();
    rerender(tab({ ...base, version: base.version + 1 }));
    expect(await screen.findByTestId(buttonId)).toBeEnabled();
  });

  it("判定前は表示せず、クリック後の再判定中は連打しても一度だけ送る", async () => {
    const show = holdCheck();
    render(tab());
    expect(screen.queryByTestId(buttonId)).toBeNull();
    await act(async () => show(new Set()));
    const button = screen.getByTestId(buttonId);
    const send = holdCheck();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(generateSynopsisFromContent).not.toHaveBeenCalled();
    await act(async () => send(new Set()));
    expect(generateSynopsisFromContent).toHaveBeenCalledTimes(1);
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
