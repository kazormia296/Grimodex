// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
import { useCodexStore } from "./codexStore";
import type { CodexEntry } from "./api";
import { projectCodexWrite } from "@/features/agent-writes/codex";
import { announceOwnWrite } from "./announceOwnWrite";
import { flushAllAutoSaves } from "@/hooks/useAutoSave";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { readCodexPhasesForTrash } from "@/features/trash-bin/codexPhaseSnapshot";
import { useTabStore } from "@/features/editor/tabStore";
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

vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () =>
            table === codexEntries
              ? Object.assign(exists ? [{ ...row }] : [], {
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
vi.mock("@/features/trash-bin/codexPhaseSnapshot", () => ({
  readCodexPhasesForTrash: vi.fn(async () => []),
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture: vi.fn(), captured: vi.fn() }),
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
    for (const field of ["summary", "content", "notes"] as const) {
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
  render(<CodexManagementPanel />);
  await userEvent.click(await card());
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
  },
);

it("更新の取り消しを一覧に反映した後、詳細欄から削除する", async () => {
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
  fireEvent.change(
    screen.getByTestId(
      field === "summary" ? "codex-detail-summary" : "draft-editor",
    ),
    {
      target: { value: "編集" },
    },
  );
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
  expect(writes()).toMatchObject([{ baseVersion: 4, [field]: "編集" }]);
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
  fireEvent.change(screen.getByTestId("codex-detail-summary"), {
    target: { value: "要約" },
  });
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

it("既に無い項目は選択とタブを閉じ、控えと履歴を作らない", async () => {
  useTabStore.getState().openCodexTab(ENTRY_ID);
  await selectCurrent();
  fireEvent.keyDown(document, { key: "Delete" });
  exists = false;
  await userEvent.click(confirm());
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
  vi.mocked(readCodexPhasesForTrash).mockImplementationOnce(async () => {
    await useGlobalHistoryStore.getState().undo();
    return [];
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
