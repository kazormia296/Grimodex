// @vitest-environment happy-dom
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { isVersionConflictError } from "@/lib/versionConflict";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import "@/features/concurrency/historyConflictSurface";
import { HISTORY_DROPPED_TOAST_ID } from "@/features/concurrency/notifyHistoryDropped";
import type { CodexEntry } from "../api";
import { setParentRelation } from "../relationApi";
import { RelationSection } from "./RelationSection";

const parent = { id: "parent", name: "親", type: "character" } as CodexEntry;
const child = { ...parent, id: "child", name: "子", parentId: parent.id };
const target = { ...parent, id: "target", name: "追加先" };
const store = {
  entries: [child, parent, target],
  loadEntries: vi.fn(async () => {}),
};
const history = useGlobalHistoryStore.getState;

vi.mock("../codexStore", () => ({
  useCodexStore: (select: (state: typeof store) => unknown) => select(store),
}));
vi.mock("../rustMatcher", () => ({
  findMentionedEntriesAsync: async () => [child],
}));
vi.mock("sonner", () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));

let db: DatabaseSync;
type Payload = Record<string, SQLInputValue>;
const update = vi.fn((payload: Payload) => {
  const result = db
    .prepare(
      `UPDATE codex_entries SET parent_id = NULLIF(?, ''), version = version + 1
       WHERE id = ? AND project_id = ? AND version = ?`,
    )
    .run(
      payload.parentId,
      payload.entryId,
      payload.projectId,
      payload.baseVersion,
    );
  if (!result.changes) throw new Error("version conflict");
  return { version: Number(payload.baseVersion) + 1 };
});

vi.mock("@/lib/tauri", () => ({
  invoke: async (
    command: string,
    args: { sql: string; params: SQLInputValue[] } | { payload: Payload },
  ) => {
    if (command === "db_execute" && "sql" in args)
      return { rows: db.prepare(args.sql).all(...args.params) };
    if (command === "codex_update" && "payload" in args)
      return update(args.payload);
    throw new Error(command);
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  const sqlite = process.getBuiltinModule("node:sqlite");
  db = new sqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE codex_dismissed_relations(entry_id, dismissed_id);
    CREATE TABLE codex_entries(id, project_id, parent_id, name, version);
    INSERT INTO codex_entries VALUES ('child', 'project', 'parent', '子', 1);
  `);
});

afterEach(() => {
  history().clear();
  db.close();
});

const saved = () =>
  db.prepare("SELECT parent_id, name, version FROM codex_entries").get();

async function changeParent(action: "解除" | "検索" | "候補") {
  const user = userEvent.setup();
  render(<RelationSection entry={action === "解除" ? child : target} />);
  if (action === "解除") {
    await user.click(
      screen.getByTitle(i18next.t("codex.relation.removeParent")),
    );
  } else if (action === "検索") {
    await user.click(screen.getByText(i18next.t("codex.relation.addChild")));
    await user.type(screen.getByRole("textbox"), child.name);
    await user.click(screen.getByRole("button", { name: /子$/ }));
  } else {
    await user.click(
      await screen.findByTitle(i18next.t("codex.relation.addAsChild")),
    );
  }
  await waitFor(() => expect(history().past).toHaveLength(1));
  expect(saved()?.parent_id).toBe(action === "解除" ? null : target.id);
}

it.each([
  ["undo", "解除"],
  ["redo", "解除"],
  ["undo", "検索"],
  ["redo", "検索"],
] as const)(
  "%s（%s）は親の不一致を版衝突として扱い、段を外して知らせる",
  async (direction, action) => {
    if (action === "検索") db.exec("UPDATE codex_entries SET parent_id = NULL");
    await changeParent(action);
    const step = history().past[0];
    if (direction === "redo") await history().undo();
    const replay = vi.spyOn(step, direction);
    update.mockClear();
    store.loadEntries.mockClear();
    db.exec(
      "UPDATE codex_entries SET parent_id = 'other', version = version + 1",
    );
    const other = saved();

    await history()[direction]();

    expect(saved()).toEqual(other);
    expect(update).not.toHaveBeenCalled();
    expect(store.loadEntries).toHaveBeenCalledOnce();
    await expect(replay.mock.results[0].value).rejects.toSatisfy(
      isVersionConflictError,
    );
    expect(history().past).toEqual([]);
    expect(history().future).toEqual([]);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      i18next.t("history.droppedByConflict", { label: step.label }),
      { id: HISTORY_DROPPED_TOAST_ID },
    );
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it("親が一致すれば現在の版で取り消し・やり直しができる", async () => {
  await changeParent("解除");
  db.exec("UPDATE codex_entries SET name = '新名', version = version + 1");
  await history().undo();
  expect(saved()).toEqual({ parent_id: parent.id, name: "新名", version: 4 });
  await history().redo();
  expect(saved()).toEqual({ parent_id: null, name: "新名", version: 5 });
});

it.each(["解除", "検索", "候補"] as const)(
  "%s の取り消しは書込み直前の親を復元する",
  async (action) => {
    db.exec(
      "UPDATE codex_entries SET parent_id = 'stored', version = version + 1",
    );
    await changeParent(action);
    await history().undo();
    expect(saved()?.parent_id).toBe("stored");
  },
);

it("書込み時の版衝突でも項目を読み直し、同じエラーを返す", async () => {
  await changeParent("検索");
  store.loadEntries.mockClear();
  const conflict = new Error("version conflict");
  update.mockImplementationOnce(() => {
    throw conflict;
  });
  await expect(history().past[0].undo()).rejects.toBe(conflict);
  expect(store.loadEntries).toHaveBeenCalledOnce();
});

it("項目が無ければ書かずに null を返す", async () => {
  await expect(setParentRelation("missing", target.id)).resolves.toBeNull();
  expect(update).not.toHaveBeenCalled();
});
