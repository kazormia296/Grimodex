// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { toast } from "sonner";
import { CodexManagementPanel } from "./CodexManagementPanel";
import { useCodexStore } from "./codexStore";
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
              ? [{ ...row }]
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
vi.mock("./components/CodexDetailContent", () => ({
  CodexDetailContent: () => null,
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

function entryRow(name: string, version: number) {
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

let row: ReturnType<typeof entryRow>;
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
  listEntriesMock.mockResolvedValue([listed]);
  invokeMock.mockImplementation(async (command, args) => {
    if (command !== "codex_update" && command !== "codex_delete") return;
    const { baseVersion, name } = args.payload;
    if (baseVersion !== row.version) {
      throw new Error(
        `Codex entry '${ENTRY_ID}' version conflict: expected ${baseVersion} but database has ${row.version}`,
      );
    }
    if (name) row.name = name;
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
  expect(screen.getByDisplayValue(next.name)).toHaveFocus();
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
