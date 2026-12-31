// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { createRef } from "react";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries, projects, treeNodes } from "@/db/schema";
import { generateCorrelationBoard } from "@/features/map/correlationBoard";
import { SyncForceLayoutEngine } from "@/features/map/layouts/forceEngine";
import { listUserEdges } from "@/features/map/mapApi";
import { AliasesField } from "./AliasesField";
import { ExcludedAliasesField } from "./ExcludedAliasesField";
import type { CodexEntry } from "../api";
import { announceOwnWrite } from "../announceOwnWrite";
import {
  summaryDisplay,
  summaryDocFromPlain,
} from "@/../electron/shared/summaryDocument";
import { summaryDraftFromPlain } from "./summaryDraft";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getCodexEntry } from "../api";
import {
  buildDuplicateCodexEntry,
  DuplicateSourceUnsettledError,
} from "../buildDuplicateCodexEntry";
import { inferReadings, listYomiHiddenIds } from "../codexYomi";
import { useCodexStore } from "../codexStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  awaitPendingEditorWrites,
  hasUnresolvedEditorChanges,
  trackPendingEditorWrite,
} from "@/lib/editorQuiescence";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
} from "@/hooks/useAutoSave";
import { isWorkspaceQuarantinedError } from "@/features/concurrency/workspaceQuarantined";
import { CodexDetailContent } from "./CodexDetailContent";
import { createCodexDraftBase } from "./codexDraftRestore";
import { prepareRenamePropagation } from "../rename/renameEngine";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  saveDocument,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import i18next from "i18next";
import { toast } from "sonner";
import { _inspectOwnSaveCapturesForTests } from "@/features/timelapse/recorder";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

// 改名の波及の準備は、呼ばれたかどうかと、呼ばれた時点までの順序だけを見る。
vi.mock("../rename/renameEngine", () => ({
  prepareRenamePropagation: vi.fn(async () => ({
    occurrences: [],
    ambiguous: false,
  })),
}));

// 中央（EditorPane）の保存は、実物の登録を通し、失敗させる試験だけ差し替える。
vi.mock("@/features/editor/editorSaveRegistry", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/editor/editorSaveRegistry")
    >();
  return { ...actual, saveDocument: vi.fn(actual.saveDocument) };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, getCodexEntry: vi.fn() };
});

vi.mock("../phaseApi", async (original) => ({
  ...(await original<typeof import("../phaseApi")>()),
  listPhasesByEntry: vi.fn(async () => []),
}));

vi.mock("../codexYomi", () => ({
  inferReadings: vi.fn(() => Promise.resolve(new Map())),
  listYomiHiddenIds: vi.fn(() => Promise.resolve(new Set<string>())),
}));

vi.mock("../tagApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tagApi")>();
  return {
    ...actual,
    listEntryTags: vi.fn(() => Promise.resolve([])),
  };
});

vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn(() => Promise.resolve(null)),
  pruneRevisions: vi.fn(() => Promise.resolve()),
}));

vi.mock("./CodexEntryHeader", () => ({
  CodexEntryHeader: (props: {
    name: string;
    type: string;
    aliases: string[];
    readings: Record<string, string[]>;
    onNameChange: (value: string) => void;
    onNameCommit: () => void;
    onPrimaryReadingCommit: (value: string) => void;
    onTypeChange: (value: "location") => void;
    onAliasesChange: (value: string[]) => void;
  }) => (
    <div>
      <input
        data-testid="draft-name"
        value={props.name}
        onChange={(event) => props.onNameChange(event.currentTarget.value)}
      />
      <output data-testid="draft-type">{props.type}</output>
      <output data-testid="draft-aliases">{props.aliases.join(",")}</output>
      <AliasesField
        label="別名"
        aliases={props.aliases}
        onChange={props.onAliasesChange}
        variant="hero"
      />
      <button data-testid="commit-name" onClick={props.onNameCommit}>
        commit name
      </button>
      <output data-testid="draft-primary-reading">
        {props.readings[props.name]?.[0] ?? ""}
      </output>
      <button
        data-testid="commit-primary-reading"
        onClick={() => props.onPrimaryReadingCommit("せつなあらた")}
      >
        commit reading
      </button>
      <button
        data-testid="clear-primary-reading"
        onClick={() => props.onPrimaryReadingCommit("")}
      >
        clear reading
      </button>
      <button
        data-testid="change-type"
        onClick={() => props.onTypeChange("location")}
      >
        type
      </button>
      <button
        data-testid="change-aliases"
        onClick={() => props.onAliasesChange(["local-alias"])}
      >
        aliases
      </button>
      <button
        data-testid="change-kanji-aliases"
        onClick={() => props.onAliasesChange(["剣聖"])}
      >
        kanji aliases
      </button>
    </div>
  ),
}));

vi.mock("./DetailTabs", () => ({
  DetailTabs: () => null,
}));

vi.mock("./DetailsTab", () => ({
  DetailsTab: (props: {
    summary: string;
    entry: CodexEntry;
    onSummaryChange: (value: string) => void;
    onContentChange: (content: string) => void;
    onOpenTimeline?: () => void;
  }) => (
    <div>
      <button
        type="button"
        data-testid="open-timeline"
        onClick={() => props.onOpenTimeline?.()}
      />
      <button
        type="button"
        data-testid="change-content"
        onClick={() => props.onContentChange("edited-content")}
      />
      <textarea
        data-testid="draft-summary"
        value={summaryDisplay(props.summary)}
        onChange={(event) =>
          props.onSummaryChange(
            summaryDraftFromPlain(event.currentTarget.value),
          )
        }
      />
      <output data-testid="stored-summary">{props.entry.summary}</output>
      <output data-testid="draft-content">{props.entry.content}</output>
    </div>
  ),
}));

vi.mock("./CodexEditLockBanner", () => ({
  CodexEditLockBanner: () => null,
}));

vi.mock("./RelationsTab", () => ({
  RelationsTab: (props: {
    onChildrenBudgetChange: (value: "none") => void;
  }) => (
    <button
      data-testid="change-children-budget"
      onClick={() => props.onChildrenBudgetChange("none")}
    >
      children budget
    </button>
  ),
}));
vi.mock("./TrackingTab", () => ({
  TrackingTab: (props: {
    contextMode: string;
    onContextModeChange?: (mode: string) => void;
    readings: Record<string, string[]>;
    onReadingsChange: (next: Record<string, string[]>) => void;
    onEstimateReadings: () => void;
    estimateBlockedHidden?: boolean;
    estimatingReadings?: boolean;
    excludedAliases: string[];
    onExcludedAliasesChange: (value: string[]) => void;
  }) => (
    <>
      <ExcludedAliasesField
        excludedAliases={props.excludedAliases}
        onChange={props.onExcludedAliasesChange}
      />
      <button
        data-testid="change-excluded"
        onClick={() => props.onExcludedAliasesChange(["x"])}
      >
        excluded
      </button>
      <button
        data-context-mode={props.contextMode}
        data-testid="estimate-readings"
        data-estimating={String(props.estimatingReadings ?? false)}
        data-blocked-hidden={String(props.estimateBlockedHidden ?? false)}
        onClick={props.onEstimateReadings}
      >
        estimate
      </button>
      <button
        data-testid="set-context-mode-hidden"
        onClick={() => props.onContextModeChange?.("hidden")}
      >
        hidden
      </button>
      <button
        data-testid="add-alias-reading"
        onClick={() =>
          props.onReadingsChange({
            ...props.readings,
            剣聖: ["けんせい"],
          })
        }
      >
        add alias reading
      </button>
    </>
  ),
}));
vi.mock("./MentionsTab", () => ({ MentionsTab: () => null }));
vi.mock("./ResearchTab", () => ({ ResearchTab: () => null }));
vi.mock("./TimelineTab", () => ({
  TimelineTab: ({ baseSummary }: { baseSummary: string }) => (
    <output data-testid="timeline-base">{baseSummary}</output>
  ),
}));
vi.mock("./ForeshadowTab", () => ({ ForeshadowTab: () => null }));
vi.mock("./ConsistencyTab", () => ({ ConsistencyTab: () => null }));

vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: (props: {
    onKeepMine?: () => void | Promise<void>;
    onReload?: () => void | Promise<void>;
  }) => (
    <div>
      <button data-testid="keep-mine" onClick={() => void props.onKeepMine?.()}>
        keep
      </button>
      <button data-testid="reload" onClick={() => void props.onReload?.()}>
        reload
      </button>
    </div>
  ),
}));

const INITIAL_ENTRY: CodexEntry = {
  id: "codex-1",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "Initial",
  summary: "Initial summary",
  content: "initial-content",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const originalUpdate = useCodexStore.getState().update;
const originalUpdateText = useCodexStore.getState().updateText;
const mockGetCodexEntry = vi.mocked(getCodexEntry);
const mockInferReadings = vi.mocked(inferReadings);
const mockListYomiHiddenIds = vi.mocked(listYomiHiddenIds);

describe("CodexDetailContent draft integrity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({ projectLanguage: "ja" });
    useEditorSessionStore.getState().resetForProject();
    useExternalWriteStore.getState().clear();
    useCodexStore.setState({
      entries: [INITIAL_ENTRY],
      selectedEntry: INITIAL_ENTRY,
      update: vi.fn(async () => ({ persisted: true, version: 2 })),
      updateText: vi.fn(async () => ({ persisted: true, version: 2 })),
    });
    mockGetCodexEntry.mockResolvedValue(INITIAL_ENTRY);
  });

  it.each(['{"type":"doc"}', "<甲>\n\n乙", "", null])(
    "編集欄は平文、保存行は生値のままで、表示だけでは保存しない (%s)",
    (plain) => {
      const summary = plain === null ? null : summaryDocFromPlain(plain);
      render(
        <CodexDetailContent
          entry={{ ...INITIAL_ENTRY, summary }}
          onDelete={vi.fn()}
        />,
      );
      expect(screen.getByTestId("draft-summary")).toHaveValue(plain ?? "");
      expect(screen.getByTestId("stored-summary").textContent).toBe(
        summary ?? "",
      );
      expect(useCodexStore.getState().updateText).not.toHaveBeenCalled();
    },
  );

  function openAliasDetail(entry: CodexEntry, initialTab = "tracking") {
    useCodexStore.setState({ entries: [entry], selectedEntry: entry });
    const matchesDetail = createRef<(row: CodexEntry) => boolean>();
    const { unmount } = render(
      <CodexDetailContent
        entry={entry}
        matchesDetail={matchesDetail}
        initialTab={initialTab}
        onDelete={vi.fn()}
      />,
    );
    return { matchesDetail, unmount };
  }

  describe.each([
    { raw: "[", shown: [] },
    { raw: "{}", shown: [] },
    { raw: '"x"', shown: [] },
    { raw: '["別名",1]', shown: ["別名", "1"] },
  ])("別名の詳細編集: $raw", ({ raw, shown }) => {
    const both = { ...INITIAL_ENTRY, aliases: raw, excludedAliases: raw };

    it("両欄を開いて閉じるだけでは書き込まない", async () => {
      const { matchesDetail, unmount } = openAliasDetail(both);
      expect(matchesDetail.current?.(both)).toBe(true);
      for (const field of ["aliases", "excluded-aliases"]) {
        expect(screen.getByTestId(`${field}-add-button`)).toBeVisible();
        shown.forEach((alias, index) => {
          expect(
            screen.getByTestId(`${field}-remove-${index}`),
          ).toHaveAccessibleName(`Remove ${alias}`);
        });
        expect(
          screen.queryByTestId(`${field}-remove-${shown.length}`),
        ).toBeNull();
      }
      unmount();
      await awaitPendingEditorWrites();
      expect(useCodexStore.getState().update).not.toHaveBeenCalled();
      expect(useCodexStore.getState().updateText).not.toHaveBeenCalled();
    });

    it("概要だけの保存では両欄の元の文字列と一致する", async () => {
      const { matchesDetail } = openAliasDetail(both, "details");
      fireEvent.change(screen.getByTestId("draft-summary"), {
        target: { value: "新しい概要" },
      });
      await act(async () => {
        await flushAllAutoSaves();
      });
      const { update, updateText } = useCodexStore.getState();
      expect(update).not.toHaveBeenCalled();
      expect(updateText).toHaveBeenCalledExactlyOnceWith(
        both.id,
        { summary: summaryDraftFromPlain("新しい概要") },
        expect.anything(),
      );
      const [, patch] = vi.mocked(updateText).mock.calls[0];
      expect(matchesDetail.current?.({ ...both, ...patch })).toBe(true);
    });

    it.each([
      { column: "aliases", field: "aliases" },
      { column: "excludedAliases", field: "excluded-aliases" },
    ] as const)(
      "$column を追加・削除して保存し、相関図に共起が出る",
      async ({ column, field }) => {
        const projectId = crypto.randomUUID();
        const entry = {
          ...INITIAL_ENTRY,
          id: crypto.randomUUID(),
          projectId,
          aliases: ' ["既存"] ',
          excludedAliases: ' ["除外"] ',
          [column]: raw,
        };
        await db.insert(projects).values({ id: projectId });
        await db.insert(codexEntries).values([
          entry,
          {
            id: crypto.randomUUID(),
            projectId,
            type: "character",
            name: "Partner",
          },
        ]);
        await db.insert(treeNodes).values({
          id: crypto.randomUUID(),
          projectId,
          nodeType: "scene",
          content: summaryDocFromPlain("Initial Partner"),
        });
        let version = entry.version;
        const update = vi.fn(async (id: string, patch: Partial<CodexEntry>) => {
          await db
            .update(codexEntries)
            .set(patch)
            .where(eq(codexEntries.id, id));
          return { persisted: true as const, version: ++version };
        });
        useCodexStore.setState({ update });
        const { matchesDetail } = openAliasDetail(entry);
        fireEvent.click(screen.getByTestId(`${field}-add-button`));
        const input = screen.getByTestId(`${field}-input`);
        fireEvent.change(input, { target: { value: "追加" } });
        fireEvent.keyDown(input, { key: "Enter" });
        fireEvent.click(screen.getByTestId(`${field}-remove-${shown.length}`));
        await act(async () => {
          await awaitPendingEditorWrites();
        });
        const repaired = { [column]: JSON.stringify(shown) };
        expect(update.mock.calls.map(([, patch]) => patch)).toEqual([
          { [column]: JSON.stringify([...shown, "追加"]) },
          repaired,
        ]);
        const [saved] = await db
          .select()
          .from(codexEntries)
          .where(eq(codexEntries.id, entry.id));
        expect(saved).toMatchObject({ ...entry, ...repaired });
        expect(matchesDetail.current?.(saved)).toBe(true);
        const { boardId } = await generateCorrelationBoard(projectId, {
          minSharedScenes: 1,
          includeParentFrames: false,
          engine: new SyncForceLayoutEngine(),
        });
        expect(await listUserEdges(boardId)).toHaveLength(1);
      },
    );
  });

  it("別名を読めず名前に読みがなければ、改名しても読みの列は送らない", async () => {
    const entry = {
      ...INITIAL_ENTRY,
      aliases: "[",
      readings: '{"別名":["べつめい"]}',
    };
    openAliasDetail(entry);
    fireEvent.change(screen.getByTestId("draft-name"), {
      target: { value: "新名" },
    });
    fireEvent.click(screen.getByTestId("commit-name"));
    await act(awaitPendingEditorWrites);
    expect(useCodexStore.getState().update).toHaveBeenCalledExactlyOnceWith(
      entry.id,
      { name: "新名" },
      { baseVersion: entry.version },
    );
  });

  it("読みの列が壊れていても別名の編集後に読みの原文のまま照合できる", async () => {
    const entry = { ...INITIAL_ENTRY, readings: "[" };
    const { matchesDetail } = openAliasDetail(entry);
    fireEvent.click(screen.getByTestId("change-aliases"));
    await act(awaitPendingEditorWrites);
    expect(useCodexStore.getState().update).toHaveBeenCalledExactlyOnceWith(
      entry.id,
      { aliases: '["local-alias"]' },
      { baseVersion: entry.version },
    );
    expect(
      matchesDetail.current?.({ ...entry, aliases: '["local-alias"]' }),
    ).toBe(true);
  });

  it("別名の詳細編集: 再読込でも両欄を表示用に変換し、元の値を保つ", async () => {
    const latest = {
      ...INITIAL_ENTRY,
      aliases: '["別名",1,null,{"toString":0}]',
      excludedAliases: "{}",
    };
    mockGetCodexEntry.mockResolvedValue(latest);
    const { matchesDetail } = openAliasDetail(INITIAL_ENTRY);
    await act(async () => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "codex",
        id: latest.id,
        phaseId: null,
      });
    });
    expect(screen.getByTestId("aliases-remove-1")).toHaveAccessibleName(
      "Remove 1",
    );
    expect(screen.getByTestId("aliases-remove-2")).toHaveAccessibleName(
      "Remove null",
    );
    expect(screen.getByTestId("aliases-remove-3")).toHaveAccessibleName(
      'Remove {"toString":0}',
    );
    expect(screen.queryByTestId("excluded-aliases-remove-0")).toBeNull();
    expect(matchesDetail.current?.(latest)).toBe(true);
  });

  it("詳細タブの『タイムラインを開く』は timeline タブへの切り替えを通知する（DR-MP4-46、Q-G3）", () => {
    const onTabChange = vi.fn();
    render(
      <CodexDetailContent
        entry={INITIAL_ENTRY}
        onDelete={vi.fn()}
        onTabChange={onTabChange}
      />,
    );
    fireEvent.click(screen.getByTestId("open-timeline"));
    expect(onTabChange).toHaveBeenCalledWith("timeline");
  });

  it("does not estimate readings automatically when a name is committed", async () => {
    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);

    fireEvent.change(screen.getByTestId("draft-name"), {
      target: { value: "刹那" },
    });
    fireEvent.click(screen.getByTestId("commit-name"));
    await act(async () => {
      await awaitPendingEditorWrites();
      await Promise.resolve();
    });

    expect(mockInferReadings).not.toHaveBeenCalled();
  });

  it("does not estimate readings automatically when an alias is added", async () => {
    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);

    fireEvent.click(screen.getByTestId("change-kanji-aliases"));
    await act(async () => {
      await awaitPendingEditorWrites();
      await Promise.resolve();
    });

    expect(mockInferReadings).not.toHaveBeenCalled();
  });

  it("estimates missing readings when the AI estimate button is used", async () => {
    render(
      <CodexDetailContent
        entry={{ ...INITIAL_ENTRY, name: "刹那" }}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );

    fireEvent.click(screen.getByTestId("estimate-readings"));

    await waitFor(() => expect(mockInferReadings).toHaveBeenCalledTimes(1));
    expect(mockInferReadings).toHaveBeenCalledWith([
      expect.objectContaining({
        id: INITIAL_ENTRY.id,
        surfaces: ["刹那"],
      }),
    ]);
  });

  it("does not send a hidden entry's names to AI and flags the estimate as blocked", async () => {
    render(
      <CodexDetailContent
        entry={{ ...INITIAL_ENTRY, name: "刹那", contextMode: "hidden" }}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );

    const button = screen.getByTestId("estimate-readings");
    expect(button).toHaveAttribute("data-blocked-hidden", "true");
    fireEvent.click(button);
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockInferReadings).not.toHaveBeenCalled();
  });

  it("shows the hidden notice and does not call the AI when only a phase hides the entry (DR-MP4-41)", async () => {
    // base は mentioned でボタンは有効。Phase だけが hidden にする項目は、送信前の判定で hidden に倒れる。
    const entry: CodexEntry = { ...INITIAL_ENTRY, name: "刹那" };
    useCodexStore.setState({ entries: [entry], selectedEntry: entry });
    mockListYomiHiddenIds.mockResolvedValueOnce(new Set([entry.id]));

    render(
      <CodexDetailContent
        entry={entry}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    const button = screen.getByTestId("estimate-readings");
    expect(button).toHaveAttribute("data-blocked-hidden", "false");
    fireEvent.click(button);

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "AI に秘匿（hidden）の項目は推定できません。読みは手で入力してください。",
      ),
    );
    // 手元の項目の projectId を明示して渡す（既定の tree store の projectId に頼らない）。
    expect(mockListYomiHiddenIds).toHaveBeenCalledWith(
      [entry.id],
      entry.projectId,
    );
    expect(mockInferReadings).not.toHaveBeenCalled();
    // 「モデル設定を確認して再試行」の警告は出さない。
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("reports a failed hidden check, sends nothing to the AI and does not stay busy (fail closed)", async () => {
    const entry: CodexEntry = { ...INITIAL_ENTRY, name: "刹那" };
    useCodexStore.setState({ entries: [entry], selectedEntry: entry });
    mockListYomiHiddenIds.mockRejectedValueOnce(new Error("hidden check down"));

    render(
      <CodexDetailContent
        entry={entry}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    fireEvent.click(screen.getByTestId("estimate-readings"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "読みの推定に失敗しました",
        expect.objectContaining({ description: "hidden check down" }),
      ),
    );
    expect(mockInferReadings).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId("estimate-readings")).toHaveAttribute(
        "data-estimating",
        "false",
      ),
    );
  });

  it("warns instead of ending silently when the estimate returns no readings", async () => {
    const entry: CodexEntry = { ...INITIAL_ENTRY, name: "刹那" };
    useCodexStore.setState({ entries: [entry], selectedEntry: entry });
    mockInferReadings.mockResolvedValueOnce(new Map());

    render(
      <CodexDetailContent
        entry={entry}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    fireEvent.click(screen.getByTestId("estimate-readings"));

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        "AIから有効な読みを取得できませんでした。モデル設定を確認して再試行してください。",
      ),
    );
  });

  it("reports an AI reading transport failure instead of failing silently", async () => {
    const entry: CodexEntry = { ...INITIAL_ENTRY, name: "刹那" };
    useCodexStore.setState({ entries: [entry], selectedEntry: entry });
    mockInferReadings.mockRejectedValueOnce(
      new Error("single-shot transport unavailable"),
    );

    render(
      <CodexDetailContent
        entry={entry}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    fireEvent.click(screen.getByTestId("estimate-readings"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "読みの推定に失敗しました",
        expect.objectContaining({
          description: "single-shot transport unavailable",
        }),
      ),
    );
  });

  it("saves a hero reading edit while preserving alternate and alias readings", async () => {
    const entry: CodexEntry = {
      ...INITIAL_ENTRY,
      name: "刹那",
      aliases: '["剣聖"]',
      readings: '{"刹那":["せつな","せちな"],"剣聖":["けんせい"]}',
    };
    const update = vi.fn(async () => ({ persisted: true, version: 2 }));
    useCodexStore.setState({ entries: [entry], selectedEntry: entry, update });

    render(<CodexDetailContent entry={entry} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByTestId("commit-primary-reading"));

    await act(async () => {
      await awaitPendingEditorWrites();
    });

    expect(screen.getByTestId("draft-primary-reading")).toHaveTextContent(
      "せつなあらた",
    );
    expect(update).toHaveBeenCalledWith(
      entry.id,
      {
        readings: '{"刹那":["せつなあらた","せちな"],"剣聖":["けんせい"]}',
      },
      { baseVersion: 1 },
    );
  });

  it("promotes an alternate when the hero representative reading is cleared", async () => {
    const entry: CodexEntry = {
      ...INITIAL_ENTRY,
      name: "刹那",
      readings: '{"刹那":["せつな","せちな"]}',
    };
    const update = vi.fn(async () => ({ persisted: true, version: 2 }));
    useCodexStore.setState({ entries: [entry], selectedEntry: entry, update });

    render(<CodexDetailContent entry={entry} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByTestId("clear-primary-reading"));

    await act(async () => {
      await awaitPendingEditorWrites();
    });

    expect(screen.getByTestId("draft-primary-reading")).toHaveTextContent(
      "せちな",
    );
    expect(update).toHaveBeenCalledWith(
      entry.id,
      { readings: '{"刹那":["せちな"]}' },
      { baseVersion: 1 },
    );
  });

  afterEach(async () => {
    await flushAllAutoSaves().catch(() => {});
    useCodexStore.setState({
      update: originalUpdate,
      updateText: originalUpdateText,
    });
    useEditorSessionStore.getState().resetForProject();
    useExternalWriteStore.getState().clear();
  });

  it("does not replace dirty drafts when the store refreshes the same id", async () => {
    const { rerender } = render(
      <CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />,
    );

    fireEvent.change(screen.getByTestId("draft-name"), {
      target: { value: "Local name" },
    });
    fireEvent.change(screen.getByTestId("draft-summary"), {
      target: { value: "Local summary" },
    });
    fireEvent.click(screen.getByTestId("change-type"));
    fireEvent.click(screen.getByTestId("change-aliases"));

    const refreshed: CodexEntry = {
      ...INITIAL_ENTRY,
      name: "Store name",
      summary: "Store summary",
      type: "item",
      aliases: JSON.stringify(["store-alias"]),
      content: "store-content",
      version: 8,
    };
    rerender(<CodexDetailContent entry={refreshed} onDelete={vi.fn()} />);

    expect(screen.getByTestId("draft-name")).toHaveValue("Local name");
    expect(screen.getByTestId("draft-summary")).toHaveValue("Local summary");
    expect(screen.getByTestId("draft-type")).toHaveTextContent("location");
    expect(screen.getByTestId("draft-aliases")).toHaveTextContent(
      "local-alias",
    );
    expect(screen.getByTestId("draft-content")).toHaveTextContent(
      "initial-content",
    );
    expect(hasUnresolvedEditorChanges()).toBe(true);
  });

  it("AI への出し方の表示は、他の場所の変更に追従する", () => {
    const view = render(
      <CodexDetailContent
        entry={INITIAL_ENTRY}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    const shown = () =>
      screen.getByTestId("estimate-readings").getAttribute("data-context-mode");
    expect(shown()).toBe("mentioned");
    view.rerender(
      <CodexDetailContent
        entry={{ ...INITIAL_ENTRY, contextMode: "hidden", version: 2 }}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    expect(shown()).toBe("hidden");
  });

  it("initializes a fresh draft when the document identity changes", async () => {
    const { rerender } = render(
      <CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId("draft-name"), {
      target: { value: "Local name" },
    });

    const nextEntry: CodexEntry = {
      ...INITIAL_ENTRY,
      id: "codex-2",
      name: "Next entry",
      summary: summaryDocFromPlain("Next summary"),
      content: "next-content",
      aliases: JSON.stringify(["next-alias"]),
      version: 4,
    };
    rerender(<CodexDetailContent entry={nextEntry} onDelete={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByTestId("draft-name")).toHaveValue("Next entry"),
    );
    expect(screen.getByTestId("draft-summary")).toHaveValue("Next summary");
    expect(screen.getByTestId("stored-summary").textContent).toBe(
      nextEntry.summary,
    );
    expect(screen.getByTestId("draft-content")).toHaveTextContent(
      "next-content",
    );
    expect(screen.getByTestId("draft-aliases")).toHaveTextContent("next-alias");
  });

  it("読み直した概要の改行と文書形式だけが変わっても下書きの復元で競合しない", async () => {
    const entry = { ...INITIAL_ENTRY, id: "base-summary-reload" };
    const open = () =>
      render(<CodexDetailContent entry={entry} onDelete={vi.fn()} />);
    const view = open();
    mockGetCodexEntry.mockResolvedValue({ ...entry, summary: "甲\r\n乙" });
    await act(async () => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "codex",
        id: entry.id,
        phaseId: null,
      });
    });
    const field = screen.getByTestId("draft-summary");
    expect(field).toHaveValue("甲\n乙");
    fireEvent.change(field, { target: { value: "下書き" } });
    const write = vi.mocked(useCodexStore.getState().updateText);
    write.mockResolvedValueOnce({ persisted: false });
    await act(async () => view.unmount());
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));

    mockGetCodexEntry.mockResolvedValue({
      ...entry,
      summary: summaryDocFromPlain("甲\n乙"),
    });
    open();
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("draft-summary")).toHaveValue("下書き");
    expect(write.mock.calls[1][1]).toEqual({
      summary: summaryDocFromPlain("下書き"),
    });
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
  });

  it("土台は送った文書風の文字列も下書きの形で比べる", async () => {
    const plain = '{"type":"doc"}';
    const entry = { ...INITIAL_ENTRY, summary: summaryDocFromPlain(plain) };
    const base = createCodexDraftBase(entry, {
      kind: "codex",
      id: entry.id,
      phaseId: null,
    });
    expect(base.saved.summary).toBe(entry.summary);
    base.load({ summary: "甲\r\n乙" }, ["summary"]);
    expect(base.saved.summary).toBe(summaryDocFromPlain("甲\n乙"));
    expect(base.same("summary", summaryDraftFromPlain("甲\r乙"))).toBe(true);
    base.restored.add("summary");
    mockGetCodexEntry.mockResolvedValue(entry);
    await expect(
      base.assertStillBased({ summary: entry.summary }),
    ).resolves.toBeUndefined();
    base.wrote({ summary: entry.summary });
    expect(base.saved.summary).toBe(entry.summary);
    expect(base.same("summary", entry.summary)).toBe(true);
    expect(base.restored.has("summary")).toBe(false);
  });

  it("文書に見える文を保存してもタイムラインへは平文のまま渡す", async () => {
    const plain = '{"type":"doc"}';
    const entry = { ...INITIAL_ENTRY, summary: summaryDocFromPlain(plain) };
    const view = render(
      <CodexDetailContent entry={entry} onDelete={vi.fn()} />,
    );
    const field = screen.getByTestId("draft-summary");
    fireEvent.change(field, { target: { value: "途中" } });
    fireEvent.change(field, { target: { value: plain } });
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(field).toHaveValue(plain);
    view.rerender(
      <CodexDetailContent
        entry={entry}
        activeTab="timeline"
        onDelete={vi.fn()}
      />,
    );
    expect(screen.getByTestId("timeline-base").textContent).toBe(plain);
  });

  it("CRLF の概要を LF の入力に戻して保持しても手元の変更に数えない", async () => {
    const entry = { ...INITIAL_ENTRY, summary: "甲\r\n乙" };
    mockGetCodexEntry.mockResolvedValue({
      ...entry,
      summary: "外の変更",
      version: 2,
    });
    render(<CodexDetailContent entry={entry} onDelete={vi.fn()} />);
    const field = screen.getByTestId("draft-summary");
    fireEvent.change(field, { target: { value: "途中" } });
    fireEvent.change(field, { target: { value: "甲\n乙" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("keep-mine"));
    });
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(mockGetCodexEntry).toHaveBeenCalledOnce();
    expect(useCodexStore.getState().updateText).not.toHaveBeenCalled();
  });

  it("「保持」で入力前に戻した概要を、他の版へのローカル変更に数えない", async () => {
    const entry = {
      ...INITIAL_ENTRY,
      summary: summaryDocFromPlain('{"type":"doc"}'),
    };
    mockGetCodexEntry.mockResolvedValue({
      ...entry,
      summary: "外の変更",
      version: 2,
    });
    render(<CodexDetailContent entry={entry} onDelete={vi.fn()} />);
    const field = screen.getByTestId<HTMLTextAreaElement>("draft-summary");
    const initial = field.value;
    fireEvent.change(field, { target: { value: `${initial}甲` } });
    fireEvent.change(field, { target: { value: initial } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("keep-mine"));
    });
    expect(mockGetCodexEntry).toHaveBeenCalledOnce();
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(useCodexStore.getState().updateText).not.toHaveBeenCalled();
  });

  it("keeps a failed structural patch dirty after a text save and rebases it on Keep Mine", async () => {
    const update = vi
      .fn()
      .mockResolvedValueOnce({ persisted: false, version: 0 })
      .mockResolvedValueOnce({ persisted: true, version: 11 });
    let textVersion = 11;
    const updateText = vi.fn(async () => ({
      persisted: true,
      version: ++textVersion,
    }));
    useCodexStore.setState({ update, updateText });
    mockGetCodexEntry.mockResolvedValue({ ...INITIAL_ENTRY, version: 10 });

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);

    fireEvent.click(screen.getByTestId("change-type"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByTestId("draft-summary"), {
      target: { value: "Local summary" },
    });
    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(updateText).toHaveBeenCalled();
    expect(hasUnresolvedEditorChanges()).toBe(true);

    fireEvent.click(screen.getByTestId("keep-mine"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]).toEqual([
      INITIAL_ENTRY.id,
      { type: "location" },
      { baseVersion: 10 },
    ]);
  });

  it("carries a store quarantine cause on the text save error and stops retrying", async () => {
    const quarantined = Object.assign(
      new Error("WORKSPACE_QUARANTINED: fenced"),
      { code: "WORKSPACE_QUARANTINED" },
    );
    const updateText = vi
      .fn()
      .mockResolvedValue({ persisted: false, cause: quarantined });
    useCodexStore.setState({ updateText });

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.change(screen.getByTestId("draft-summary"), {
      target: { value: "Local summary" },
    });

    let reason: unknown;
    await act(async () => {
      reason = await flushAllAutoSaves().catch((e: unknown) => e);
    });
    const first = reason instanceof AggregateError ? reason.errors[0] : reason;
    expect(first).toBeInstanceOf(AlreadyNotifiedSaveError);
    expect((first as AlreadyNotifiedSaveError).cause).toBe(quarantined);
    expect(isWorkspaceQuarantinedError(first)).toBe(true);

    const calls = updateText.mock.calls.length;
    await act(async () => {
      await flushAllAutoSaves().catch(() => undefined);
    });
    expect(updateText).toHaveBeenCalledTimes(calls);
    discardAllAutoSaves();
  });

  it.each(["読取前", "読取中"])(
    "%sの場所切替で旧下書きに別の場所の本文を取り込まない",
    async (when) => {
      setCurrentWorkspaceIdentity({ path: "/a", openRevision: 1 });
      onTestFinished(() => setCurrentWorkspaceIdentity(null));
      const switchWorkspace = () =>
        setCurrentWorkspaceIdentity({ path: "/b", openRevision: 2 });
      mockGetCodexEntry.mockImplementation(async () => {
        if (when === "読取中") switchWorkspace();
        return { ...INITIAL_ENTRY, content: "other-content" };
      });
      render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
      if (when === "読取前") switchWorkspace();
      await act(async () => {
        useExternalWriteStore.getState().bumpReloadNonce({
          kind: "codex",
          id: INITIAL_ENTRY.id,
          phaseId: null,
        });
      });
      expect(mockGetCodexEntry).toHaveBeenCalledTimes(
        when === "読取前" ? 0 : 1,
      );
      expect(screen.getByTestId("draft-content")).toHaveTextContent(
        "initial-content",
      );
    },
  );

  it("discards a pending structural patch only after persisted reload succeeds", async () => {
    const update = vi.fn(async () => ({ persisted: false, version: 0 }));
    useCodexStore.setState({ update });
    const reloaded: CodexEntry = {
      ...INITIAL_ENTRY,
      type: "lore",
      name: "Persisted winner",
      summary: "Persisted summary",
      content: "persisted-content",
      version: 7,
    };
    mockGetCodexEntry.mockResolvedValue(reloaded);

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByTestId("change-type"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));

    // 実際の帯は、衝突が登録されている時だけ出る（差し替えた帯は常に出るので足す）。
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: { kind: "codex", id: INITIAL_ENTRY.id, phaseId: null },
        sceneId: INITIAL_ENTRY.id,
        domain: "codex",
        opType: "codex.update",
        entityId: INITIAL_ENTRY.id,
      });
    });
    fireEvent.click(screen.getByTestId("reload"));
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "codex",
        id: INITIAL_ENTRY.id,
        phaseId: null,
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("draft-name")).toHaveValue("Persisted winner"),
    );
    expect(screen.getByTestId("draft-content")).toHaveTextContent(
      "persisted-content",
    );

    fireEvent.click(screen.getByTestId("keep-mine"));
    await waitFor(() => expect(mockGetCodexEntry).toHaveBeenCalledTimes(2));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("読み直しの読みを待つ間に読みを確定しても、読み直しの後に一回目の読みが残り、二回目の保存は両方の読みを残す", async () => {
    const entry: CodexEntry = {
      ...INITIAL_ENTRY,
      name: "刹那",
      readings: null,
      version: 1,
    };
    function deferredValue<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const firstSave = deferredValue<{ persisted: boolean; version: number }>();
    const update = vi
      .fn()
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementation(async () => ({ persisted: true, version: 3 }));
    useCodexStore.setState({ entries: [entry], selectedEntry: entry, update });
    // 読み直しの読みだけを、返すまで保留する（それ以外の読みは直ちに返す）。
    const reloadRead = deferredValue<CodexEntry>();
    let holdReload = false;
    mockGetCodexEntry.mockImplementation(() =>
      holdReload ? reloadRead.promise : Promise.resolve(entry),
    );

    render(
      <CodexDetailContent
        entry={entry}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: { kind: "codex", id: entry.id, phaseId: null },
        sceneId: entry.id,
        domain: "codex",
        opType: "codex.update",
        entityId: entry.id,
      });
    });
    holdReload = true;
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "codex",
        id: entry.id,
        phaseId: null,
      });
    });

    // 読み直しの読みが返る前に、一回目の読みを確定する（この保存は、まだ決着しない）。
    fireEvent.click(screen.getByTestId("commit-primary-reading"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));

    // 読み直しの読みを、確定の前の行として返す。
    await act(async () => {
      reloadRead.resolve(entry);
      await new Promise((done) => setTimeout(done, 0));
    });

    // 読み直しの後に、二回目の読み（別の表記）を確定する。
    fireEvent.click(screen.getByTestId("add-alias-reading"));

    // 一回目の保存が決着する（版 2）。
    await act(async () => {
      firstSave.resolve({ persisted: true, version: 2 });
    });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));

    // 二回目の保存は、一回目の読みを含み、決着した版（2）を基準にする。
    const secondPatch = update.mock.calls[1]?.[1] as
      | { readings?: string }
      | undefined;
    expect(JSON.parse(secondPatch?.readings ?? "{}")).toEqual({
      刹那: ["せつなあらた"],
      剣聖: ["けんせい"],
    });
    expect(update.mock.calls[1]?.[2]).toEqual({ baseVersion: 2 });
  });

  it("保留の読みがある時に、一括の保存の知らせを受けても、次の保存に一括の読みが残る", async () => {
    const entry: CodexEntry = {
      ...INITIAL_ENTRY,
      name: "刹那",
      readings: null,
      version: 1,
    };
    // 一回目の読みは版の不一致で拒まれ、保留に残る。
    const update = vi
      .fn()
      .mockResolvedValueOnce({ persisted: false, version: 0 })
      .mockResolvedValue({ persisted: true, version: 3 });
    useCodexStore.setState({ entries: [entry], selectedEntry: entry, update });

    render(
      <CodexDetailContent
        entry={entry}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    fireEvent.click(screen.getByTestId("commit-primary-reading"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));

    // 一括の推定が版 2 を書き、その行（霧雨の読み）を知らせる。
    const bulk: CodexEntry = {
      ...entry,
      version: 2,
      readings: JSON.stringify({ 霧雨: ["きりさめ"] }),
    };
    act(() => {
      useCodexStore.setState({ entries: [bulk], selectedEntry: bulk });
      announceOwnWrite("codex", entry.id, 2);
    });

    // 保留の読みを残したまま、次の読みを確定する。一括の読みを含み、版 2 を基準にする。
    fireEvent.click(screen.getByTestId("add-alias-reading"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    const secondPatch = update.mock.calls[1]?.[1] as
      | { readings?: string }
      | undefined;
    expect(JSON.parse(secondPatch?.readings ?? "{}")).toEqual({
      霧雨: ["きりさめ"],
      刹那: ["せつなあらた"],
      剣聖: ["けんせい"],
    });
    expect(update.mock.calls[1]?.[2]).toEqual({ baseVersion: 2 });
  });

  it("tracks structural writes until workspace quiescence can observe completion", async () => {
    let resolveWrite:
      | ((value: { persisted: true; version: number }) => void)
      | undefined;
    const update = vi.fn(
      () =>
        new Promise<{ persisted: true; version: number }>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    useCodexStore.setState({ update });

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByTestId("change-type"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));

    let settled = false;
    const quiesce = awaitPendingEditorWrites().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveWrite?.({ persisted: true, version: 2 });
    await quiesce;
    expect(settled).toBe(true);
  });

  it("保存中の指定は、保存が終わってから項目の複製に読まれる", async () => {
    let storedMode = "mentioned";
    let finishWrite: (() => void) | undefined;
    const update = vi.fn(
      () =>
        new Promise<{ persisted: true; version: number }>((resolve) => {
          finishWrite = () => {
            storedMode = "hidden";
            resolve({ persisted: true, version: 2 });
          };
        }),
    );
    useCodexStore.setState({ update });
    mockGetCodexEntry.mockImplementation(async () => ({
      ...INITIAL_ENTRY,
      contextMode: storedMode,
    }));

    render(
      <CodexDetailContent
        entry={INITIAL_ENTRY}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    fireEvent.click(screen.getByTestId("set-context-mode-hidden"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));

    let built: unknown;
    const duplicate = buildDuplicateCodexEntry(
      INITIAL_ENTRY.projectId,
      INITIAL_ENTRY.id,
    ).then((data) => {
      built = data;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(built).toBeUndefined();

    finishWrite?.();
    await duplicate;
    expect(built).toMatchObject({ contextMode: "hidden" });
  });

  it("AI への指定が保存されなかった項目は、後の指定が保存されるまで複製されない", async () => {
    const update = vi.fn(async () => ({ persisted: false, version: 0 }));
    useCodexStore.setState({ update });

    render(
      <CodexDetailContent
        entry={INITIAL_ENTRY}
        onDelete={vi.fn()}
        initialTab="tracking"
      />,
    );
    fireEvent.click(screen.getByTestId("set-context-mode-hidden"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await expect(
      buildDuplicateCodexEntry(INITIAL_ENTRY.projectId, INITIAL_ENTRY.id),
    ).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);

    update.mockImplementation(async () => ({ persisted: true, version: 3 }));
    fireEvent.click(screen.getByTestId("set-context-mode-hidden"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    await expect(
      buildDuplicateCodexEntry(INITIAL_ENTRY.projectId, INITIAL_ENTRY.id),
    ).resolves.toMatchObject({ type: INITIAL_ENTRY.type });
  });
});

describe("CodexDetailContent の複製元", () => {
  // 概要は文書の形で保存・複製する（出典の印を保つ）。
  const docText = (text: string) => summaryDocFromPlain(text);
  /** DB の行。保存の mock は、通った値をここに書く。 */
  let row: CodexEntry;
  const keyOf = () => ({ kind: "codex", id: row.id, phaseId: null }) as const;
  const build = () => buildDuplicateCodexEntry(row.projectId, row.id);
  const later = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  const type = (testId: string, value: string) =>
    fireEvent.change(screen.getByTestId(testId), { target: { value } });
  const failUpdate = () => {
    const update = vi.fn(async () => ({ persisted: false, version: 0 }));
    useCodexStore.setState({ update });
    return update;
  };
  const show = (initialTab?: "tracking" | "relations") =>
    render(
      <CodexDetailContent
        entry={row}
        onDelete={vi.fn()}
        initialTab={initialTab}
      />,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    useEditorSessionStore.getState().resetForProject();
    useExternalWriteStore.getState().clear();
    row = { ...INITIAL_ENTRY, id: `copy-detail-${Math.random()}` };
    useCodexStore.setState({
      entries: [row],
      selectedEntry: row,
      update: vi.fn(async () => ({ persisted: true, version: 2 })),
      updateText: vi.fn(
        async (_id: string, data: { summary?: string | null }) => {
          if (data.summary !== undefined)
            row = { ...row, summary: data.summary };
          return { persisted: true, version: 2 };
        },
      ),
    });
    mockGetCodexEntry.mockImplementation(async () => row);
  });
  afterEach(() => {
    discardAllAutoSaves();
    useCodexStore.setState({
      update: originalUpdate,
      updateText: originalUpdateText,
    });
    useExternalWriteStore.getState().clear();
  });

  it("打った直後の概要を保存してから写しの値を作る", async () => {
    show();
    type("draft-summary", "新しい概要");
    await expect(build()).resolves.toMatchObject({
      summary: docText("新しい概要"),
    });
    expect(useCodexStore.getState().updateText).toHaveBeenCalledWith(
      row.id,
      { summary: docText("新しい概要") },
      expect.anything(),
    );
  });
  it("概要の保存が通らない時は準備が失敗する", async () => {
    useCodexStore.setState({
      updateText: vi.fn(async () => ({ persisted: false, version: 0 })),
    });
    show();
    type("draft-summary", "新しい概要");
    await expect(build()).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("通らなかった別名がある時は準備が失敗する", async () => {
    failUpdate();
    show();
    fireEvent.click(screen.getByTestId("change-aliases"));
    await expect(build()).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("確定前の名前がある時は準備が失敗する", async () => {
    show();
    type("draft-name", "新しい名前");
    await expect(build()).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("本文だけが未保存でも準備は通る", async () => {
    show();
    fireEvent.click(screen.getByTestId("change-content"));
    await expect(build()).resolves.toMatchObject({ type: row.type });
    expect(useCodexStore.getState().updateText).not.toHaveBeenCalled();
  });

  it("概要を送る間に打った続きは、写しを止めない", async () => {
    let finish!: () => void;
    const updateText = vi.fn(
      (_id: string, data: { summary?: string | null }) =>
        new Promise<{ persisted: boolean; version: number }>((resolve) => {
          finish = () => {
            row = { ...row, summary: data.summary ?? row.summary };
            resolve({ persisted: true, version: 2 });
          };
        }),
    );
    useCodexStore.setState({ updateText });
    show();
    type("draft-summary", "一");
    const copy = build();
    await waitFor(() => expect(updateText).toHaveBeenCalledTimes(1));
    type("draft-summary", "一二");
    await act(async () => finish());
    await expect(copy).resolves.toMatchObject({ summary: docText("一") });
    expect(screen.getByTestId("draft-summary")).toHaveValue("一二");
  });

  it("押した後に打ち始めた名前は、写しを止めない", async () => {
    show();
    const copy = build();
    type("draft-name", "打ち始めた名前");
    await expect(copy).resolves.toMatchObject({ name: "Initial (copy)" });
  });

  it.each([
    {
      field: "種類",
      tab: undefined,
      edit: () => fireEvent.click(screen.getByTestId("change-type")),
    },
    {
      field: "確定した名前",
      tab: undefined,
      edit: () => {
        type("draft-name", "別の名前");
        fireEvent.click(screen.getByTestId("commit-name"));
      },
    },
    {
      field: "除外する別名",
      tab: "tracking" as const,
      edit: () => fireEvent.click(screen.getByTestId("change-excluded")),
    },
    {
      field: "子の量",
      tab: "relations" as const,
      edit: () => fireEvent.click(screen.getByTestId("change-children-budget")),
    },
  ])("保存できなかった$fieldがある時は断る", async ({ tab, edit }) => {
    const update = failUpdate();
    show(tab);
    edit();
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await expect(build()).rejects.toMatchObject({ reason: "updateFailed" });
  });

  it("名前を保存済みの値にして確定すると、保存の印を外して写せる", async () => {
    const update = failUpdate();
    show();
    type("draft-name", "別の名前");
    fireEvent.click(screen.getByTestId("commit-name"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await later();
    expect(useEditorSessionStore.getState().isDocumentDirty(keyOf())).toBe(
      true,
    );

    type("draft-name", "Initial");
    fireEvent.click(screen.getByTestId("commit-name"));
    await expect(build()).resolves.toMatchObject({ name: "Initial (copy)" });
    expect(useEditorSessionStore.getState().isDocumentDirty(keyOf())).toBe(
      false,
    );
  });

  it.each([
    {
      field: "種類",
      tab: undefined,
      edit: () => fireEvent.click(screen.getByTestId("change-type")),
      stored: { type: "location" },
    },
    {
      field: "名前",
      tab: undefined,
      edit: () => {
        type("draft-name", "別の名前");
        fireEvent.click(screen.getByTestId("commit-name"));
      },
      stored: { name: "別の名前" },
    },
    {
      field: "別名",
      tab: undefined,
      edit: () => fireEvent.click(screen.getByTestId("change-aliases")),
      stored: { aliases: '["local-alias"]' },
    },
    {
      field: "除外する別名",
      tab: "tracking" as const,
      edit: () => fireEvent.click(screen.getByTestId("change-excluded")),
      stored: { excludedAliases: '["x"]' },
    },
    {
      field: "子の量",
      tab: "relations" as const,
      edit: () => fireEvent.click(screen.getByTestId("change-children-budget")),
      stored: { childrenBudget: "none" },
    },
  ])(
    "保存先が画面の$fieldと同じになった時は、保存の印を外す",
    async ({ tab, edit, stored }) => {
      const update = failUpdate();
      const view = show(tab);
      edit();
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      await later();
      const dirty = () =>
        useEditorSessionStore.getState().isDocumentDirty(keyOf());
      expect(dirty()).toBe(true);

      row = { ...row, ...stored };
      act(() => {
        useCodexStore.setState({ entries: [row], selectedEntry: row });
      });
      view.rerender(
        <CodexDetailContent entry={row} onDelete={vi.fn()} initialTab={tab} />,
      );
      expect(dirty()).toBe(false);
      await expect(build()).resolves.toMatchObject({ type: row.type });
    },
  );

  it("保存先と同じ値の保存が通らなくても、保存の印は残らない", async () => {
    row = { ...row, type: "location" };
    useCodexStore.setState({ entries: [row], selectedEntry: row });
    const update = failUpdate();
    show();
    fireEvent.click(screen.getByTestId("change-type"));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await later();
    expect(useEditorSessionStore.getState().isDocumentDirty(keyOf())).toBe(
      false,
    );
  });

  it("一覧などの書込みを待ってから概要を送る", async () => {
    show();
    type("draft-summary", "新しい概要");
    let finish!: () => void;
    void trackPendingEditorWrite(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const copy = build();
    await later();
    const { updateText } = useCodexStore.getState();
    expect(updateText).not.toHaveBeenCalled();
    act(() => {
      announcePersistedBinding(
        keyOf(),
        createEditorInstanceId("copy-list-write"),
        { kind: "codex", id: row.id, phaseId: null, loadedVersion: 2 },
        undefined,
        undefined,
        undefined,
        1,
      );
    });
    finish();
    await expect(copy).resolves.toMatchObject({
      summary: docText("新しい概要"),
    });
    expect(updateText).toHaveBeenCalledWith(
      row.id,
      { summary: docText("新しい概要") },
      expect.objectContaining({ baseVersion: 2 }),
    );
  });

  it("外れた欄の概要が保存できない時は断る", async () => {
    const updateText = vi.fn(async () => ({ persisted: false, version: 0 }));
    useCodexStore.setState({ updateText });
    const view = show();
    type("draft-summary", "新しい概要");
    await act(async () => view.unmount());
    await expect(build()).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });

  it("衝突の帯がある概要は、送らずに断る", async () => {
    show();
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: keyOf(),
        sceneId: row.id,
        domain: "codex",
        opType: "codex.update",
        entityId: row.id,
      });
    });
    type("draft-summary", "手元の概要");
    row = { ...row, summary: "別の概要" };
    await expect(build()).rejects.toMatchObject({ reason: "editConflict" });
    expect(useCodexStore.getState().updateText).not.toHaveBeenCalled();
  });
});

describe("CodexDetailContent の本文 autosave の capture hold（EAR-12）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({ projectLanguage: "ja" });
    useEditorSessionStore.getState().resetForProject();
    useExternalWriteStore.getState().clear();
    mockGetCodexEntry.mockResolvedValue(INITIAL_ENTRY);
  });

  afterEach(() => {
    discardAllAutoSaves();
  });

  it("content の保存では hold を開いて updateText に渡し、保存の後は残らない", async () => {
    let seenCapture: unknown;
    let activeDuringSave = -1;
    const updateText = vi.fn(
      async (
        _id: string,
        _data: unknown,
        options?: { ownSaveCapture?: unknown },
      ) => {
        seenCapture = options?.ownSaveCapture;
        activeDuringSave = _inspectOwnSaveCapturesForTests().activeCaptures;
        return { persisted: true as const, version: 2 };
      },
    );
    useCodexStore.setState({
      entries: [INITIAL_ENTRY],
      selectedEntry: INITIAL_ENTRY,
      update: vi.fn(async () => ({ persisted: true, version: 2 })),
      updateText,
    });

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByTestId("change-content"));
    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(updateText).toHaveBeenCalledTimes(1);
    expect(seenCapture).toEqual(
      expect.objectContaining({ commit: expect.any(Function) }),
    );
    expect(activeDuringSave).toBe(1);
    // store が api に届かず返った経路でも、呼び手が release して残らない。
    expect(_inspectOwnSaveCapturesForTests().activeCaptures).toBe(0);
  });

  it("updateText が失敗しても hold を release する", async () => {
    const updateText = vi.fn(async () => {
      throw new Error("boom");
    });
    useCodexStore.setState({
      entries: [INITIAL_ENTRY],
      selectedEntry: INITIAL_ENTRY,
      updateText,
    });

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByTestId("change-content"));
    await act(async () => {
      await flushAllAutoSaves().catch(() => undefined);
    });

    expect(updateText).toHaveBeenCalledTimes(1);
    expect(_inspectOwnSaveCapturesForTests().activeCaptures).toBe(0);
  });

  it("summary だけの保存では hold を開かず ownSaveCapture も渡さない", async () => {
    const updateText = vi.fn(
      async (_id: string, _data: unknown, _options?: unknown) => ({
        persisted: true as const,
        version: 2,
      }),
    );
    useCodexStore.setState({
      entries: [INITIAL_ENTRY],
      selectedEntry: INITIAL_ENTRY,
      updateText,
    });

    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.change(screen.getByTestId("draft-summary"), {
      target: { value: "Local summary" },
    });
    await act(async () => {
      await flushAllAutoSaves();
    });

    expect(updateText).toHaveBeenCalledTimes(1);
    expect(updateText.mock.calls[0]?.[2]).not.toHaveProperty("ownSaveCapture");
  });
});

describe("CodexDetailContent の改名（名前の確定）の順序", () => {
  const key: DocumentKey = {
    kind: "codex",
    id: INITIAL_ENTRY.id,
    phaseId: null,
  };
  const mockPrepare = vi.mocked(prepareRenamePropagation);
  const mockSaveDocument = vi.mocked(saveDocument);

  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({ projectLanguage: "ja" });
    useEditorSessionStore.getState().resetForProject();
    useExternalWriteStore.getState().clear();
    mockGetCodexEntry.mockResolvedValue(INITIAL_ENTRY);
  });

  afterEach(() => {
    discardAllAutoSaves();
  });

  /** 要約を打ち（未保存の下書き）、名前を変えて確定する。 */
  async function renameWithSummaryDraft() {
    render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
    fireEvent.change(screen.getByTestId("draft-summary"), {
      target: { value: "Local summary" },
    });
    fireEvent.change(screen.getByTestId("draft-name"), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByTestId("commit-name"));
    await act(async () => {
      // 名前の保存が例外で終わる試験では、この待ちも reject する。
      await awaitPendingEditorWrites().catch(() => undefined);
      await Promise.resolve();
    });
  }

  it("名前の保存 → 詳細欄の下書き → 中央の保存 → 波及の準備、の順に進む", async () => {
    const order: string[] = [];
    useCodexStore.setState({
      update: vi.fn(async () => {
        order.push("name");
        return { persisted: true as const, version: 2 };
      }),
      updateText: vi.fn(async () => {
        order.push("draft");
        return { persisted: true as const, version: 3 };
      }),
    });
    mockSaveDocument.mockImplementationOnce(async () => {
      order.push("center");
    });
    mockPrepare.mockImplementationOnce(async () => {
      order.push("prepare");
      return { occurrences: [], ambiguous: false };
    });

    await renameWithSummaryDraft();

    await waitFor(() => expect(mockPrepare).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["name", "draft", "center", "prepare"]);
    expect(mockSaveDocument).toHaveBeenCalledWith(key, expect.any(Function));
    // 下書きの保存は、名前の保存が進めた版の上に載る。
    expect(vi.mocked(useCodexStore.getState().updateText)).toHaveBeenCalledWith(
      INITIAL_ENTRY.id,
      { summary: summaryDocFromPlain("Local summary") },
      expect.objectContaining({ baseVersion: 2 }),
    );
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("名前の保存は、保存前の版を付けて、中央など同じ文書の別の面に知らせる", async () => {
    const seen: Array<{ to: number; from: number | undefined }> = [];
    const instance = createEditorInstanceId("test-center");
    const handler = (
      binding: { loadedVersion: number },
      _content?: object,
      _context?: unknown,
      from?: number,
    ) => seen.push({ to: binding.loadedVersion, from });
    registerPersistedBindingHandler(key, instance, handler as never);
    try {
      render(<CodexDetailContent entry={INITIAL_ENTRY} onDelete={vi.fn()} />);
      fireEvent.change(screen.getByTestId("draft-name"), {
        target: { value: "Renamed" },
      });
      fireEvent.click(screen.getByTestId("commit-name"));
      await waitFor(() => expect(mockPrepare).toHaveBeenCalledTimes(1));
      expect(seen).toEqual([{ to: 2, from: INITIAL_ENTRY.version }]);
    } finally {
      unregisterPersistedBindingHandler(key, instance, handler as never);
    }
  });

  it("名前の保存が拒まれたら、下書きも中央も保存せず、波及の準備もしない", async () => {
    const update = vi.fn(async () => ({
      persisted: false as const,
      version: 0,
    }));
    const updateText = vi.fn(async () => ({
      persisted: true as const,
      version: 3,
    }));
    useCodexStore.setState({ update, updateText });

    await renameWithSummaryDraft();

    expect(update).toHaveBeenCalledTimes(1);
    expect(updateText).not.toHaveBeenCalled();
    expect(mockSaveDocument).not.toHaveBeenCalled();
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("名前の保存が例外で終わっても、例外を外へ出さず、波及の準備をしない", async () => {
    const update = vi.fn(async () => {
      throw new Error("update exploded");
    });
    useCodexStore.setState({ update });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await renameWithSummaryDraft();

    expect(mockPrepare).not.toHaveBeenCalled();
    expect(mockSaveDocument).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("詳細欄の下書きが保存できなければ、中央の保存も波及の準備もせず、警告を 1 回出す", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    useCodexStore.setState({
      update: vi.fn(async () => ({ persisted: true as const, version: 2 })),
      // 版の拒否（保存の失敗の通知は保存した側が出す）。
      updateText: vi.fn(async () => ({
        persisted: false as const,
        version: 0,
      })),
    });

    await renameWithSummaryDraft();

    expect(mockSaveDocument).not.toHaveBeenCalled();
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith(
      i18next.t("codex.rename.draftSaveFailed"),
    );
    consoleError.mockRestore();
  });

  it("中央の保存が失敗したら、波及の準備をせず、警告を 1 回出す", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    useCodexStore.setState({
      update: vi.fn(async () => ({ persisted: true as const, version: 2 })),
      updateText: vi.fn(async () => ({ persisted: true as const, version: 3 })),
    });
    mockSaveDocument.mockRejectedValueOnce(new Error("center save failed"));

    await renameWithSummaryDraft();

    expect(mockSaveDocument).toHaveBeenCalledWith(key, expect.any(Function));
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith(
      i18next.t("codex.rename.draftSaveFailed"),
    );
    consoleError.mockRestore();
  });
});
