// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { toast } from "sonner";
import { CodexManagementPanel } from "./CodexManagementPanel";
import { ReadingsBackfillSection } from "@/features/settings/categories/ReadingsBackfillSection";
import { useCodexStore } from "./codexStore";
import { inferReadings } from "./codexYomi";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import {
  replaceSummary,
  summaryText,
} from "./components/summaryField.testSupport";
import { listCodexMatchTargets, type CodexEntry } from "./api";
import {
  clearEntryUnverified,
  isEntryUnverified,
  markEntryUnverified,
} from "./entryExclusion";
import { projectCodexWrite } from "@/features/agent-writes/codex";
import { announceOwnWrite } from "./announceOwnWrite";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useTabStore } from "@/features/editor/tabStore";
import { claimCenterBody } from "@/features/editor/centerBodyClaims";
import { captureCodexDeletion } from "@/features/trash-bin/captureHooks";
import {
  getLoadedProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";

const PROJECT_ID = "proj-1";
const ENTRY_ID = "codex-1";
const OLD_NAME = "アリス";
const NEW_NAME = "アリス（改名後）";
const TYPED_NAME = "アリス（入力）";

const { listEntriesMock, invokeMock } = vi.hoisted(() => ({
  listEntriesMock: vi.fn(),
  invokeMock: vi.fn(),
}));

vi.unmock("@tanstack/react-virtual");
vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () =>
            table === codexEntries
              ? Object.assign(exists ? [readEntry()] : [], {
                  limit: () => [{ ...row }],
                })
              : Object.assign([], { orderBy: async () => [] }),
        }),
      }),
    },
  };
});
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: invokeMock,
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  listCodexEntries: listEntriesMock,
  listCodexMatchTargets: vi.fn(async () => []),
}));
vi.mock("@/features/ai-policy/policyGuard", async (original) => ({
  ...(await original<typeof import("@/features/ai-policy/policyGuard")>()),
  blockIfPolicyOff: () => false,
}));
vi.mock("./codexYomi", () => ({
  YOMI_MAX_ENTRIES: 20,
  listYomiHiddenIds: async () => new Set(),
  inferReadings: vi.fn(
    async () => new Map([[ENTRY_ID, [{ surface: "霧雨", yomi: "きりさめ" }]]]),
  ),
}));
vi.mock("./typeApi", async (original) => ({
  ...(await original<typeof import("./typeApi")>()),
  ensureBuiltinTypes: vi.fn(async () => {}),
  listCodexTypes: vi.fn(async () => [
    { slug: "location", label: "場所" },
    { slug: "character", label: "人物" },
  ]),
}));
vi.mock("./components/CodexContentEditor", () => ({
  CodexContentEditor: ({
    onContentChange,
  }: {
    onContentChange: (value: string) => void;
  }) => (
    <textarea
      data-testid="draft-editor"
      onChange={(e) => onContentChange(e.target.value)}
    />
  ),
}));
vi.mock("./components/DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("./components/CodexTypedRelationsSection", () => ({
  CodexTypedRelationsSection: () => null,
}));
vi.mock("./tagApi", async (original) => ({
  ...(await original<typeof import("./tagApi")>()),
  listEntryTags: async () => [],
}));
vi.mock("./rename/renameEngine", () => ({
  prepareRenamePropagation: async () => ({ occurrences: [] }),
}));
vi.mock("./mentionRescanQueue", () => ({ enqueueRescan: vi.fn() }));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("@/features/trash-bin/captureHooks", async (original) => ({
  ...(await original<typeof import("@/features/trash-bin/captureHooks")>()),
  captureCodexDeletion: vi.fn(),
}));
const captureStickies = vi.hoisted(() => vi.fn());
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({
    capture: captureStickies,
    captured: vi.fn(),
  }),
}));

function entryRow(name: string, version: number): CodexEntry {
  return {
    id: ENTRY_ID,
    projectId: PROJECT_ID,
    parentId: null,
    type: "character",
    name,
    summary: "主人公",
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    version,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };
}

let row: CodexEntry;
let readEntry: () => CodexEntry;
let exists: boolean;
let previousProjectId: string | null;
const listed = entryRow(OLD_NAME, 3);
const card = () => screen.findByTestId(`codex-entry-${ENTRY_ID}`);
const writes = () =>
  invokeMock.mock.calls
    .filter(([cmd]) => cmd === "codex_update")
    .map(([, args]) => args.payload);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(toast, "error").mockReturnValue(0);
  row = entryRow(NEW_NAME, 4);
  readEntry = () => ({ ...row });
  exists = true;
  useGlobalHistoryStore.getState().clear();
  listEntriesMock.mockResolvedValue([listed]);
  invokeMock.mockImplementation(async (command, args) => {
    if (command === "agent_apply_undo_journal") {
      row = entryRow(OLD_NAME, row.version + 1);
      return;
    }
    if (command !== "codex_update" && command !== "codex_delete") return;
    const { baseVersion, name, parentId, typeSlug } = args.payload;
    if (baseVersion !== row.version) {
      throw new Error(
        `Codex entry '${row.id}' version conflict: expected ${baseVersion} but database has ${row.version}`,
      );
    }
    if (name) row.name = name;
    if (parentId !== undefined) row.parentId = parentId || null;
    if (typeSlug) row.type = typeSlug;
    for (const field of ["summary", "content", "notes", "readings"] as const) {
      if (args.payload[field] !== undefined) row[field] = args.payload[field];
    }
    if (command === "codex_delete") exists = false;
    row.version++;
    return {
      version: row.version,
      relatedForeshadows: [],
      changeEventUid: "change",
      maintenanceTransactionId: "maintenance",
      undoJournalId: "undo",
    };
  });
  previousProjectId = getLoadedProjectId();
  publishCurrentProjectId(PROJECT_ID);
  useCodexStore.getState().resetForProject();
  useCodexStore.getState().setSort("category");
  useTabStore.setState(useTabStore.getInitialState());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  publishCurrentProjectId(previousProjectId);
});

async function startRenameFromRow(contextMenu = false) {
  const user = userEvent.setup();
  render(<CodexManagementPanel />);
  if (contextMenu) {
    fireEvent.contextMenu(await card());
    await user.click(screen.getByTestId("entry-context-menu-rename"));
  } else {
    await user.click(await card());
    fireEvent.keyDown(document, { key: "F2" });
  }
  const input = document.activeElement as HTMLInputElement;
  expect(input).toBeInstanceOf(HTMLInputElement);
  return input;
}

it("一覧が最新なら入力した名前を保存する", async () => {
  listEntriesMock.mockResolvedValue([{ ...row }]);
  const input = await startRenameFromRow();
  expect(input).toHaveValue(NEW_NAME);
  fireEvent.change(input, { target: { value: TYPED_NAME } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 4 }]);
  expect(row.name).toBe(TYPED_NAME);
});

it.each([false, true])(
  "古い版での改名は競合を知らせる（入力中の一覧更新 %s）",
  async (refresh) => {
    const input = await startRenameFromRow();
    expect(input).toHaveValue(OLD_NAME);
    fireEvent.change(input, { target: { value: TYPED_NAME } });
    if (refresh) act(() => useCodexStore.setState({ entries: [{ ...row }] }));
    expect(input).toHaveValue(TYPED_NAME);
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 3 }]);
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.store.editConflict"),
    );
    expect(row.name).toBe(NEW_NAME);
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(TYPED_NAME);
  },
);

it("入力中に一覧を読み直しても改名欄の入力と開始時の版を保つ", async () => {
  const input = await startRenameFromRow(true);
  fireEvent.change(input, { target: { value: TYPED_NAME } });
  listEntriesMock.mockResolvedValue([{ ...row }]);
  let reload!: Promise<void>;
  act(() => {
    reload = useCodexStore.getState().loadEntries();
  });
  await act(async () => {
    await reload;
  });
  expect(input).toHaveFocus();
  expect(input).toHaveValue(TYPED_NAME);
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 3 }]);
  expect(row.name).toBe(NEW_NAME);
});

it("改名中の行が一覧から外れたら次の行の改名を始められる", async () => {
  const input = await startRenameFromRow();
  const next = { ...listed, id: "other", name: "別の項目" };
  act(() => useCodexStore.setState({ entries: [next] }));
  expect(input).not.toBeInTheDocument();
  await userEvent.click(screen.getByTestId(`codex-entry-${next.id}`));
  fireEvent.keyDown(document, { key: "F2" });
  expect(
    within(screen.getByTestId("codex-list-panel")).getByDisplayValue(next.name),
  ).toHaveFocus();
  expect(writes()).toEqual([]);
});

it.each(["Enter", "blur", "右クリック", "最新"])(
  "無変更での確定は更新を呼ばない（%s）",
  async (route) => {
    if (route === "最新") listEntriesMock.mockResolvedValue([{ ...row }]);
    const update = vi.spyOn(useCodexStore.getState(), "update");
    const input = await startRenameFromRow(route === "右クリック");
    expect(input).toHaveValue(route === "最新" ? NEW_NAME : OLD_NAME);
    await act(async () => {
      if (route === "blur") screen.getByTestId("codex-search-input").focus();
      else fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(input).not.toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(row.name).toBe(NEW_NAME);
  },
);

it("種類の変更はメニューを開いた行の版で照合する", async () => {
  render(<CodexManagementPanel />);
  fireEvent.contextMenu(await card());
  fireEvent.click(screen.getByTestId("entry-context-menu-change-type"));
  act(() => useCodexStore.setState({ entries: [{ ...row }] }));
  await act(async () => {
    fireEvent.click(screen.getByTestId("entry-context-menu-type-location"));
  });
  expect(writes()).toMatchObject([{ typeSlug: "location", baseVersion: 3 }]);
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
});

async function selectCurrent() {
  listEntriesMock.mockImplementation(async () => (exists ? [{ ...row }] : []));
  const panel = render(<CodexManagementPanel />);
  await userEvent.click(await card());
  return panel;
}

function startRename() {
  fireEvent.keyDown(document, { key: "F2" });
  const input = document.activeElement as HTMLInputElement;
  expect(input).toBeInstanceOf(HTMLInputElement);
  return input;
}

async function enterName(input: HTMLInputElement, name: string) {
  fireEvent.change(input, { target: { value: name } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
}

const confirm = () => screen.getByRole("button", { name: "削除する" });

it.each(["親の解除", "取り消し", "やり直し"])(
  "%sの後、選択行の版で削除する",
  async (step) => {
    const parent = { ...listed, id: "parent", name: "親" };
    row.parentId = parent.id;
    listEntriesMock.mockImplementation(async () => [{ ...row }, parent]);
    render(<CodexManagementPanel />);
    await userEvent.click(await card());
    await userEvent.click(screen.getByTestId("detail-tab-relations"));
    await userEvent.click(
      screen.getByTitle(i18next.t("codex.relation.removeParent")),
    );
    expect(row.parentId).toBeNull();
    if (step !== "親の解除")
      await act(() => useGlobalHistoryStore.getState().undo());
    if (step === "やり直し")
      await act(() => useGlobalHistoryStore.getState().redo());
    expect(row.parentId).toBe(step === "取り消し" ? parent.id : null);
    expect(
      !!screen.queryByTitle(i18next.t("codex.relation.removeParent")),
    ).toBe(step === "取り消し");
    const version = row.version;
    if (step === "取り消し") {
      await userEvent.click(screen.getByTestId("codex-detail-delete"));
    } else {
      screen.getByTestId("detail-tab-relations").focus();
      fireEvent.keyDown(document, { key: "Delete" });
    }
    await userEvent.click(confirm());
    expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
      payload: expect.objectContaining({ baseVersion: version }),
    });
    expect(useCodexStore.getState().selectedEntry).toBeNull();
    expect(captureCodexDeletion).toHaveBeenCalledOnce();
    const [captured] = vi.mocked(captureCodexDeletion).mock.calls[0];
    expect(captured.entry).toMatchObject({ parentId: row.parentId, version });
  },
);

describe.each(["詳細欄の削除", "キーでの削除", "種類変更", "詳細欄の種類変更"])(
  "%s",
  (action) => {
    it.each([
      ["自分の版を使う", false, true],
      ["一覧の更新と区別する", true, false],
      ["連続しない版を断る", true, true],
    ] as const)("%s", async (_, external, removeParent) => {
      const parent = { ...listed, id: "parent", name: "親" };
      row.parentId = parent.id;
      listEntriesMock.mockImplementation(async () => [{ ...row }, parent]);
      render(<CodexManagementPanel />);
      await userEvent.click(await card());
      await userEvent.click(screen.getByTestId("detail-tab-relations"));
      if (external) row = { ...row, name: "外の名前", version: 5 };
      if (removeParent) {
        await userEvent.click(
          screen.getByTitle(i18next.t("codex.relation.removeParent")),
        );
        expect(writes()).toMatchObject([
          { parentId: "", baseVersion: external ? 5 : 4 },
        ]);
        expect(row.parentId).toBeNull();
      } else {
        await act(() => useCodexStore.getState().loadEntries());
      }
      expect(useCodexStore.getState().entries[0]).toEqual(row);
      const baseVersion = external ? 4 : 5;
      if (action.endsWith("種類変更")) {
        if (action === "種類変更") {
          fireEvent.contextMenu(await card());
          fireEvent.click(screen.getByTestId("entry-context-menu-change-type"));
          await userEvent.click(
            screen.getByTestId("entry-context-menu-type-location"),
          );
        } else {
          await userEvent.click(screen.getByTestId("codex-detail-type"));
          await userEvent.click(
            within(screen.getByRole("listbox")).getByText(
              i18next.t("codex.location"),
            ),
          );
        }
        expect(writes().filter((write) => write.typeSlug)).toMatchObject([
          { typeSlug: "location", baseVersion },
        ]);
        expect(row.type).toBe(external ? "character" : "location");
      } else {
        if (action === "詳細欄の削除") {
          await userEvent.click(screen.getByTestId("codex-detail-delete"));
        } else {
          screen.getByTestId("detail-tab-relations").focus();
          fireEvent.keyDown(document, { key: "Delete" });
        }
        await userEvent.click(confirm());
        expect(
          invokeMock.mock.calls.filter(([cmd]) => cmd === "codex_delete"),
        ).toMatchObject([["codex_delete", { payload: { baseVersion } }]]);
        expect(exists).toBe(external);
        expect(captureCodexDeletion).toHaveBeenCalledTimes(external ? 0 : 1);
      }
      if (external) {
        expect(toast.error).toHaveBeenCalledWith(
          i18next.t("codex.store.editConflict"),
        );
        expect(useCodexStore.getState().selectedEntry?.id).toBe(ENTRY_ID);
        expect(row.name).toBe("外の名前");
      } else {
        expect(toast.error).not.toHaveBeenCalled();
      }
    });
  },
);

it.each(["作品", "作業場所"])("%sの異なる通知を区別する", async (scope) => {
  await selectCurrent();
  const workspace = getCurrentWorkspaceIdentity();
  const name = screen.getByTestId("codex-detail-name");
  fireEvent.change(name, { target: { value: TYPED_NAME } });
  row = entryRow("外の名前", 5);
  try {
    if (scope === "作品") publishCurrentProjectId("other");
    else setCurrentWorkspaceIdentity({ path: "/other", openRevision: 2 });
    act(() => announceOwnWrite("codex", ENTRY_ID, row.version));
  } finally {
    publishCurrentProjectId(PROJECT_ID);
    setCurrentWorkspaceIdentity(workspace);
  }
  await act(() => useCodexStore.getState().loadEntries());
  expect(name).toHaveValue(TYPED_NAME);
  fireEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 4 }),
  });
  expect(name).toHaveValue(TYPED_NAME);
  expect(exists).toBe(true);
});

it.each(["キー", "右クリック"])(
  "%sで一覧の行を改名し、選択時の版で削除を照合する",
  async (route) => {
    await selectCurrent();
    row = entryRow("外の名前", 5);
    await act(() => useCodexStore.getState().loadEntries());
    if (route === "キー") {
      (await card()).focus();
      startRename();
    } else {
      fireEvent.contextMenu(await card());
      fireEvent.click(screen.getByTestId("entry-context-menu-rename"));
    }
    const input = document.activeElement as HTMLInputElement;
    expect(input).toHaveValue("外の名前");
    await enterName(input, TYPED_NAME);
    expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 5 }]);
    expect(row.name).toBe(TYPED_NAME);
    await userEvent.click(screen.getByTestId("codex-detail-delete"));
    await userEvent.click(confirm());
    expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
      payload: expect.objectContaining({ baseVersion: 4 }),
    });
    expect(exists).toBe(true);
    expect(captureCodexDeletion).not.toHaveBeenCalled();
  },
);

it.each([
  ["選択時の版で削除を断る", true],
  ["補完した版で削除する", false],
] as const)("読みの一括補完後に%s", async (_, external) => {
  row = entryRow("霧雨", 4);
  await selectCurrent();
  if (external) row = { ...row, summary: "外の要約", version: 5 };
  render(<ReadingsBackfillSection />);
  await userEvent.click(screen.getByTestId("readings-backfill-run"));
  expect(writes()).toMatchObject([
    {
      baseVersion: external ? 5 : 4,
      readings: expect.stringContaining("きりさめ"),
    },
  ]);
  expect(useCodexStore.getState().selectedEntry?.readings).toBe(row.readings);
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "主人公",
  );
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(
    invokeMock.mock.calls.filter(([cmd]) => cmd === "codex_delete"),
  ).toMatchObject([
    ["codex_delete", { payload: { baseVersion: external ? 4 : 5 } }],
  ]);
  expect(exists).toBe(external);
  expect(captureCodexDeletion).toHaveBeenCalledTimes(external ? 0 : 1);
  if (external) {
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.store.editConflict"),
    );
    expect(row.summary).toBe("外の要約");
  }
});

it.each([
  ["一覧内", false, false],
  ["絞り込みの外", true, false],
  ["絞り込みの外で入力中", true, true],
] as const)(
  "読みの一括補完後の確認に失敗しても、開いたままの詳細欄で補完した版から代表読みを保存する（%s）",
  async (_, filtered, typing) => {
    row = entryRow("霧雨", 1);
    await selectCurrent();
    const input = screen.getByTestId("codex-hero-reading-input");
    if (filtered) {
      listEntriesMock.mockResolvedValue([]);
      await act(() => useCodexStore.getState().setFilterType("location"));
      vi.mocked(listCodexMatchTargets).mockImplementationOnce(async () => [
        { ...row },
      ]);
    }
    let failures = 0;
    readEntry = () => {
      // 書込み後の API の読み直し 2 回と、一括補完の確認 1 回だけ失敗させる。
      if (row.version === 2 && failures < 3) {
        failures++;
        throw new Error("read after write failed");
      }
      return { ...row };
    };
    render(<ReadingsBackfillSection />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("readings-backfill-run"));
      if (typing) {
        input.focus();
        fireEvent.change(input, { target: { value: "きりあ" } });
      }
    });
    expect(failures).toBe(3);
    expect(useCodexStore.getState().entries).toEqual(filtered ? [] : [row]);
    expect(useCodexStore.getState().selectedEntry).toEqual(row);
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(typing ? "きりあ" : "きりさめ");

    fireEvent.change(input, { target: { value: "きりあめ" } });
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(inferReadings).toHaveBeenCalledOnce();
    expect(writes()).toMatchObject([
      { baseVersion: 1, readings: '{"霧雨":["きりさめ"]}' },
      { baseVersion: 2, readings: '{"霧雨":["きりあめ"]}' },
    ]);
    expect(row).toMatchObject({
      version: 3,
      readings: '{"霧雨":["きりあめ"]}',
    });
  },
);

it("同じ項目の選び直しでは表示中の要約の版で削除を照合する", async () => {
  await selectCurrent();
  row = { ...row, summary: "外の要約", version: 5 };
  await act(() => useCodexStore.getState().loadEntries());
  await userEvent.click(await card());
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "主人公",
  );
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 4 }),
  });
  expect(exists).toBe(true);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
});

it("開き直した詳細欄の要約と選び直した行を照合する", async () => {
  const panel = await selectCurrent();
  panel.unmount();
  row = { ...row, summary: "開き直した要約", version: 5 };
  await useCodexStore.getState().loadEntries();
  await act(async () => {
    render(<CodexManagementPanel />);
  });
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    row.summary,
  );
  row = entryRow(NEW_NAME, 6);
  await act(() => useCodexStore.getState().loadEntries());
  expect(await card()).toHaveTextContent("主人公");
  await userEvent.click(await card());
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "開き直した要約",
  );
  expect(useCodexStore.getState().selectedActionBase?.version).toBe(4);
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 4 }),
  });
  expect(exists).toBe(true);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
});

it("中央で本文を開いている間の選び直しは選択時の版を保つ", async () => {
  const claim = claimCenterBody("codex", ENTRY_ID);
  try {
    await selectCurrent();
    row = entryRow("外の名前", 5);
    await act(() => useCodexStore.getState().loadEntries());
    expect(screen.getByTestId("codex-detail-name")).toHaveValue(row.name);
    await userEvent.click(await card());
    expect(useCodexStore.getState().selectedActionBase?.version).toBe(4);
  } finally {
    act(() => claim.release());
  }
});

it("概要のある項目を版の違う行で選び直すと、その版で削除を照合する", async () => {
  await selectCurrent();
  row = entryRow("外の名前", 5);
  await act(() => useCodexStore.getState().loadEntries());
  await userEvent.click(await card());
  expect(useCodexStore.getState().selectedActionBase?.version).toBe(5);
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 5 }),
  });
  expect(exists).toBe(false);
});

it("打った概要がある間の選び直しは、下書きと選択時の版を保つ", async ({
  onTestFinished,
}) => {
  // 保存できなかった下書きは詳細欄が預かるので、次の試験へ持ち越さない。
  onTestFinished(() => {
    discardDetachedDrafts(`codex:${ENTRY_ID}:summary`);
    discardAllAutoSaves();
  });
  await selectCurrent();
  replaceSummary(screen.getByTestId("codex-detail-summary"), "打った概要");
  row = entryRow("外の名前", 5);
  await act(() => useCodexStore.getState().loadEntries());
  await userEvent.click(await card());
  expect(useCodexStore.getState().selectedActionBase?.version).toBe(4);
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "打った概要",
  );
  await act(() => flushAllAutoSaves().catch(() => {}));
  expect(writes()).toMatchObject([
    { baseVersion: 4, summary: summaryDocFromPlain("打った概要") },
  ]);
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  expect(row.summary).toBe("主人公");
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "打った概要",
  );
});

it("選び直した未確認の項目を一覧と照合行で再確認する", async () => {
  await selectCurrent();
  row = { ...row, summary: "保存した要約", version: 5 };
  markEntryUnverified(ENTRY_ID);
  try {
    act(() =>
      useCodexStore.setState({
        entries: [{ ...row }],
        selectedEntry: { ...row },
      }),
    );
    vi.mocked(listCodexMatchTargets).mockResolvedValueOnce([{ ...row }]);
    listEntriesMock.mockClear();
    await userEvent.click(await card());
    expect(listEntriesMock).toHaveBeenCalledOnce();
    expect(isEntryUnverified(ENTRY_ID)).toBe(false);
    expect(useCodexStore.getState().selectedActionBase?.version).toBe(4);
  } finally {
    clearEntryUnverified(ENTRY_ID);
  }
});

it("名前の入力中に同じ項目を開く要求では選択時の版を保つ", async () => {
  await selectCurrent();
  const name = screen.getByTestId("codex-detail-name");
  fireEvent.change(name, { target: { value: TYPED_NAME } });
  row = entryRow("外の名前", 5);
  await act(() => useCodexStore.getState().loadEntries());
  act(() => useCodexStore.getState().requestSelectEntry(ENTRY_ID));
  expect(name).toHaveValue(TYPED_NAME);
  expect(useCodexStore.getState().pendingEntryId).toBeNull();
  expect(useCodexStore.getState().selectedActionBase?.version).toBe(4);
});

it("要約の保存が返した版で削除を照合する", async () => {
  await selectCurrent();
  replaceSummary(screen.getByTestId("codex-detail-summary"), "入力中");
  const invoke = invokeMock.getMockImplementation()!;
  invokeMock.mockImplementation(async (command, args) => {
    const result = await invoke(command, args);
    if (command === "codex_update") row = entryRow("外の名前", 6);
    return result;
  });
  await act(() => flushAllAutoSaves());
  expect(writes()).toMatchObject([
    { summary: summaryDocFromPlain("入力中"), baseVersion: 4 },
  ]);
  expect(useCodexStore.getState().entries[0].version).toBe(6);
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 5 }),
  });
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  expect(exists).toBe(true);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
});

it.each(["保存前", "保存後"])("%sの外部更新を区別する", async (when) => {
  const panel = await selectCurrent();
  panel.unmount();
  const store = useCodexStore.getState();
  const beforeSave = when === "保存前";
  if (beforeSave) {
    row = entryRow("外の名前", 5);
    await store.loadEntries();
  } else {
    const invoke = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command, args) => {
      const result = await invoke(command, args);
      if (command === "codex_update") row = entryRow("外の名前", 6);
      return result;
    });
  }
  await store.update(ENTRY_ID, { name: TYPED_NAME });
  expect(writes()).toMatchObject([{ baseVersion: beforeSave ? 5 : 4 }]);
  render(<CodexManagementPanel />);
  (await card()).focus();
  expect(screen.getByTestId("codex-detail-name")).toHaveValue(row.name);
  fireEvent.keyDown(document, { key: "Delete" });
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: beforeSave ? 4 : 5 }),
  });
  expect(exists).toBe(true);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
});

it("自分の要約を残して新しい名前と親を表示する", async () => {
  const parent = { ...listed, id: "parent", name: "親" };
  listEntriesMock.mockImplementation(async () => [{ ...row }, parent]);
  render(<CodexManagementPanel />);
  await userEvent.click(await card());
  const summary = screen.getByTestId("codex-detail-summary");
  replaceSummary(summary, "自分の要約");
  row = { ...entryRow("外の名前", 5), parentId: parent.id };
  act(() =>
    useExternalWriteStore.getState().pushConflict({
      documentKey: { kind: "codex", id: ENTRY_ID, phaseId: null },
      sceneId: ENTRY_ID,
      domain: "codex",
      opType: "codex.update",
      entityId: ENTRY_ID,
    }),
  );
  await userEvent.click(screen.getByTestId("external-edit-keep"));
  await act(() => flushAllAutoSaves());
  expect(writes()).toMatchObject([
    { baseVersion: 5, summary: summaryDocFromPlain("自分の要約") },
  ]);
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "自分の要約",
  );
  expect(screen.getByTestId("codex-detail-name")).toHaveValue(row.name);
  await userEvent.click(screen.getByTestId("detail-tab-relations"));
  expect(
    screen.getByTitle(i18next.t("codex.relation.removeParent")),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 4 }),
  });
  expect(exists).toBe(true);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
});

it("更新を取り消した項目を選び直して削除する", async () => {
  await projectCodexWrite(
    "update_codex_entry",
    PROJECT_ID,
    ENTRY_ID,
    "journal",
    false,
    () => true,
  );
  await selectCurrent();
  await act(() => useGlobalHistoryStore.getState().undo());
  expect(await card()).toHaveTextContent(OLD_NAME);
  expect(screen.getByTestId("codex-detail-name")).toHaveValue(OLD_NAME);
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 4 }),
  });
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  expect(exists).toBe(true);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
  await userEvent.click(await card());
  expect(screen.getByTestId("codex-detail-name")).toHaveValue(OLD_NAME);
  await userEvent.click(screen.getByTestId("codex-detail-delete"));
  await userEvent.click(confirm());
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 5 }),
  });
  expect(captureCodexDeletion).toHaveBeenCalledOnce();
});

it.each([
  ["要約", "改名", "summary"],
  ["本文", "右クリックから改名", "content"],
  ["メモ", "種類変更", "notes"],
  ["要約", "削除", "summary"],
])("%sの保存が通った版で%sを確定する", async (_, action, field) => {
  await selectCurrent();
  if (field === "notes")
    await userEvent.click(screen.getByTestId("detail-tab-research"));
  if (field === "summary")
    replaceSummary(screen.getByTestId("codex-detail-summary"), "編集");
  else
    fireEvent.change(screen.getByTestId("draft-editor"), {
      target: { value: "編集" },
    });
  if (action === "改名") startRename();
  else if (action === "削除")
    fireEvent.click(screen.getByTestId("codex-detail-delete"));
  else {
    fireEvent.contextMenu(await card());
    fireEvent.click(
      screen.getByTestId(
        action === "種類変更"
          ? "entry-context-menu-change-type"
          : "entry-context-menu-rename",
      ),
    );
  }
  expect(writes()).toEqual([]);
  await act(() => flushAllAutoSaves());
  expect(writes()).toMatchObject([
    {
      baseVersion: 4,
      [field]: field === "summary" ? summaryDocFromPlain("編集") : "編集",
    },
  ]);
  if (action === "削除") {
    await userEvent.click(confirm());
    expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
      payload: expect.objectContaining({ baseVersion: 5 }),
    });
    expect(captureCodexDeletion).toHaveBeenCalledOnce();
  } else if (action === "種類変更") {
    await userEvent.click(
      screen.getByTestId("entry-context-menu-type-location"),
    );
    expect(writes()[1]).toMatchObject({ baseVersion: 5, typeSlug: "location" });
    expect(row.type).toBe("location");
  } else {
    await enterName(document.activeElement as HTMLInputElement, TYPED_NAME);
    expect(writes()[1]).toMatchObject({ baseVersion: 5, name: TYPED_NAME });
    expect(row.name).toBe(TYPED_NAME);
  }
  expect(toast.error).not.toHaveBeenCalled();
});

it("要約と本文を続けて保存した後の外部更新は改名時に競合を知らせる", async () => {
  await selectCurrent();
  replaceSummary(screen.getByTestId("codex-detail-summary"), "要約");
  fireEvent.change(screen.getByTestId("draft-editor"), {
    target: { value: "本文" },
  });
  const input = startRename();
  await act(() => flushAllAutoSaves());
  expect(row.version).toBe(6);
  row = entryRow("外の名前", 7);
  await act(() =>
    useCodexStore.getState().loadEntries({ afterWrite: () => true }),
  );
  fireEvent.change(input, { target: { value: TYPED_NAME } });
  await act(async () => screen.getByTestId("codex-search-input").focus());
  expect(writes()[2]).toMatchObject({ baseVersion: 6, name: TYPED_NAME });
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  expect(input).toBeInTheDocument();
  expect(input).toHaveValue(TYPED_NAME);
  expect(row.name).toBe("外の名前");
});

it("改名の確定中に欄を離れても同じ名前は一度だけ送る", async () => {
  await selectCurrent();
  const input = startRename();
  fireEvent.change(input, { target: { value: TYPED_NAME } });
  fireEvent.keyDown(input, { key: "Enter" });
  await act(async () => screen.getByTestId("codex-search-input").focus());
  expect(writes()).toMatchObject([{ baseVersion: 4, name: TYPED_NAME }]);
  expect(input).not.toBeInTheDocument();
});

it("詳細欄の名前の保存後に改名し、取り消すと詳細欄の名前になる", async () => {
  await selectCurrent();
  const detail = screen.getByTestId("codex-detail-name");
  detail.focus();
  fireEvent.change(detail, { target: { value: "詳細の名前" } });
  const input = startRename();
  fireEvent.change(input, { target: { value: TYPED_NAME } });
  await act(async () => {});
  expect(row.name).toBe("詳細の名前");
  expect(input).toHaveValue(TYPED_NAME);
  await enterName(input, TYPED_NAME);
  expect(row.name).toBe(TYPED_NAME);
  await act(() => useGlobalHistoryStore.getState().undo());
  expect(row.name).toBe("詳細の名前");
});

it("別の版を照合した保存の後は改名の競合を知らせる", async () => {
  const input = await startRenameFromRow();
  row.version++;
  act(() => announceOwnWrite("codex", ENTRY_ID, row.version));
  await enterName(input, TYPED_NAME);
  expect(writes()).toMatchObject([{ baseVersion: 3, name: TYPED_NAME }]);
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  expect(input).toHaveValue(TYPED_NAME);
  expect(input).toBeInTheDocument();
});

it.each(["改名", "削除"])(
  "右クリック中の外部更新は%sの競合を知らせる",
  async (action) => {
    await selectCurrent();
    fireEvent.contextMenu(await card());
    row = entryRow("外の名前", 5);
    act(() => useCodexStore.setState({ entries: [{ ...row }] }));
    if (action === "改名") {
      fireEvent.click(screen.getByTestId("entry-context-menu-rename"));
      await enterName(document.activeElement as HTMLInputElement, TYPED_NAME);
      expect(writes()).toMatchObject([{ baseVersion: 4, name: TYPED_NAME }]);
    } else {
      fireEvent.click(screen.getByTestId("entry-context-menu-delete"));
      await userEvent.click(confirm());
      expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
        payload: expect.objectContaining({ baseVersion: 4 }),
      });
    }
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.store.editConflict"),
    );
    expect(exists).toBe(true);
    expect(row.name).toBe("外の名前");
  },
);

it("削除済みを知らせて選択とタブを閉じる", async () => {
  const info = vi.spyOn(toast, "info").mockReturnValue(0);
  useTabStore.getState().openCodexTab(ENTRY_ID);
  await selectCurrent();
  fireEvent.keyDown(document, { key: "Delete" });
  exists = false;
  await userEvent.click(confirm());
  expect(info).toHaveBeenCalledWith(
    i18next.t("editor.semanticLink.deletedEntry"),
  );
  expect(toast.error).not.toHaveBeenCalled();
  expect(useCodexStore.getState().selectedEntry).toBeNull();
  expect(useTabStore.getState().tabs.map((tab) => tab.nodeId)).not.toContain(
    ENTRY_ID,
  );
  expect(captureCodexDeletion).not.toHaveBeenCalled();
  expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
  expect(invokeMock.mock.calls.some(([cmd]) => cmd === "codex_delete")).toBe(
    false,
  );
});

it("削除の競合後も改名を続けて取り消せる", async () => {
  row.id = "history";
  listEntriesMock.mockImplementation(async () => [{ ...row }]);
  render(<CodexManagementPanel />);
  for (const name of ["朝", "夜"]) {
    await userEvent.click(await screen.findByTestId("codex-entry-history"));
    await enterName(startRename(), name);
    expect(row.name).toBe(name);
  }
  fireEvent.click(screen.getByTestId("codex-detail-delete"));
  captureStickies.mockImplementationOnce(async () => {
    await useGlobalHistoryStore.getState().undo();
  });
  await userEvent.click(confirm());
  expect(row.name).toBe("朝");
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  await act(() => useGlobalHistoryStore.getState().undo());
  expect(row.name).toBe(NEW_NAME);
});

it.each(["折りたたみ", "絞り込み"])(
  "%sで隠れた行の後も別の行で改名を始められる",
  async (mode) => {
    const next = {
      ...listed,
      id: "other",
      type: "location",
      name: "別の項目",
      tagsCache: '["街"]',
    };
    listEntriesMock.mockResolvedValue([listed, next]);
    render(<CodexManagementPanel />);
    await userEvent.click(await card());
    const toggle = screen.getByTestId(
      mode === "折りたたみ"
        ? "codex-category-group-character"
        : "codex-tag-filter-街",
    );
    await userEvent.click(toggle);
    expect(screen.queryByTestId(`codex-entry-${ENTRY_ID}`)).toBeNull();
    fireEvent.keyDown(document, { key: "F2" });
    if (mode === "絞り込み") await userEvent.click(toggle);
    await userEvent.click(screen.getByTestId(`codex-entry-${next.id}`));
    expect(startRename()).toHaveValue(next.name);
    expect(writes()).toEqual([]);
  },
);

it.each(["折りたたみ", "絞り込み", "分類変更"])(
  "%sで改名を閉じて別の行を操作する",
  async (mode) => {
    const next = {
      ...listed,
      id: "other",
      type: "location",
      name: "別の項目",
      tagsCache: '["街"]',
    };
    listEntriesMock.mockResolvedValue([listed, next]);
    const input = await startRenameFromRow();
    await enterName(input, TYPED_NAME);
    expect(input).toHaveValue(TYPED_NAME);
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.store.editConflict"),
    );
    if (mode === "分類変更") row.type = "location";
    act(() => useCodexStore.setState({ entries: [{ ...row }, next] }));
    const toggle = screen.getByTestId(
      mode === "絞り込み"
        ? "codex-tag-filter-街"
        : "codex-category-group-character",
    );
    await userEvent.click(toggle);
    expect(input).not.toBeInTheDocument();
    if (mode === "絞り込み") await userEvent.click(toggle);
    const other = screen.getByTestId(`codex-entry-${next.id}`);
    await userEvent.click(other);
    fireEvent.keyDown(document, { key: "Delete" });
    expect(confirm()).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: i18next.t("common.cancel") }),
    );
    other.focus();
    const otherInput = startRename();
    expect(otherInput).toHaveValue(next.name);
    fireEvent.keyDown(otherInput, { key: "Escape" });
    if (mode === "折りたたみ") await userEvent.click(toggle);
    await userEvent.click(await card());
    const reopened = startRename();
    expect(reopened).toHaveValue(TYPED_NAME);
    expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 3 }]);
    await enterName(reopened, "別の入力");
    expect(writes()[1]).toMatchObject({ name: "別の入力", baseVersion: 3 });
    expect(row.name).toBe(NEW_NAME);
  },
);

it("改名の控えに編集中の名前と照合する版を保つ", async () => {
  const input = await startRenameFromRow();
  await enterName(input, TYPED_NAME);
  const edited = "アリス（編集中）";
  fireEvent.change(input, { target: { value: edited } });
  const toggle = screen.getByTestId("codex-category-group-character");
  fireEvent.click(toggle);
  expect(input).not.toBeInTheDocument();
  act(() => useCodexStore.setState({ entries: [{ ...row }] }));
  fireEvent.click(toggle);
  await userEvent.click(await card());
  const reopened = startRename();
  expect(reopened).toHaveValue(edited);
  expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 3 }]);
  await enterName(reopened, edited);
  expect(writes()[1]).toMatchObject({ name: edited, baseVersion: 3 });
  fireEvent.change(reopened, { target: { value: "別の入力" } });
  fireEvent.keyDown(reopened, { key: "Escape" });
  await userEvent.click(await card());
  expect(startRename()).toHaveValue(NEW_NAME);
  expect(writes()).toHaveLength(2);
});

it.each(["未送信", "送信済み", "競合"])(
  "改名の控えを開き直して欄を離れると未送信の名前だけを送る（%s）",
  async (mode) => {
    const input = await startRenameFromRow();
    if (mode === "未送信") {
      row = { ...listed };
      invokeMock.mockRejectedValueOnce(new Error("保存を中断"));
    }
    await enterName(input, TYPED_NAME);
    const edit = mode !== "送信済み";
    const value = edit ? "別の入力" : TYPED_NAME;
    if (edit) fireEvent.change(input, { target: { value } });
    const toggle = screen.getByTestId("codex-category-group-character");
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await userEvent.click(await card());
    const reopened = startRename();
    expect(reopened).toHaveValue(value);
    await act(async () => screen.getByTestId("codex-search-input").focus());
    expect(reopened).not.toHaveFocus();
    expect(writes()).toMatchObject([
      { name: TYPED_NAME, baseVersion: 3 },
      ...(edit ? [{ name: value, baseVersion: 3 }] : []),
    ]);
    expect(row.name).toBe(mode === "未送信" ? value : NEW_NAME);
  },
);

it("通常の改名は一覧の名前で開き直す", async () => {
  const input = await startRenameFromRow();
  fireEvent.change(input, { target: { value: TYPED_NAME } });
  const toggle = screen.getByTestId("codex-category-group-character");
  fireEvent.click(toggle);
  expect(input).not.toBeInTheDocument();
  fireEvent.click(toggle);
  await userEvent.click(await card());
  expect(startRename()).toHaveValue(OLD_NAME);
  expect(writes()).toEqual([]);
});

it("スクロールで改名を閉じて次の行を改名する", async () => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(104);
  useCodexStore.getState().setSort("created");
  const others = Array.from({ length: 20 }, (_, i) => ({
    ...listed,
    id: `other-${i}`,
    name: `項目${i}`,
  }));
  listEntriesMock.mockResolvedValue([listed, ...others]);
  const input = await startRenameFromRow();
  await enterName(input, TYPED_NAME);
  const scroller = input.closest(".overflow-y-auto")!;
  fireEvent.scroll(scroller, { target: { scrollTop: 52 * 18 } });
  expect(input).not.toBeInTheDocument();
  await userEvent.click(screen.getByTestId("codex-entry-other-18"));
  expect(startRename()).toHaveValue(others[18].name);
  expect(writes()).toMatchObject([{ name: TYPED_NAME, baseVersion: 3 }]);
});

it("複製には保存済みの名前と概要を使う", async () => {
  row.summary = "新しい概要";
  const create = vi
    .spyOn(useCodexStore.getState(), "create")
    .mockResolvedValue({ ...row, id: "copy" });
  render(<CodexManagementPanel />);
  fireEvent.contextMenu(await card());
  await act(async () => {
    fireEvent.click(screen.getByTestId("entry-context-menu-duplicate"));
  });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      name: `${NEW_NAME} (copy)`,
      summary: row.summary,
    }),
    { summaryForm: "stored" },
  );
});

it("削除確認の後の競合では選択とタブを保ち、ゴミ箱には記録しない", async () => {
  const user = userEvent.setup();
  useTabStore.getState().openCodexTab(ENTRY_ID);
  render(<CodexManagementPanel />);
  await user.click(await card());
  fireEvent.keyDown(document, { key: "Delete" });
  const confirm = screen.getByRole("button", { name: "削除する" });
  act(() => useCodexStore.setState({ entries: [{ ...row }] }));
  await user.click(confirm);
  expect(invokeMock).toHaveBeenCalledWith("codex_delete", {
    payload: expect.objectContaining({ baseVersion: 3 }),
  });
  expect(toast.error).toHaveBeenCalledWith(
    i18next.t("codex.store.editConflict"),
  );
  expect(useCodexStore.getState().selectedEntry?.id).toBe(ENTRY_ID);
  expect(useTabStore.getState().tabs.map((tab) => tab.nodeId)).toContain(
    ENTRY_ID,
  );
  expect(captureCodexDeletion).not.toHaveBeenCalled();
});
