// @vitest-environment happy-dom
// タグの保存が「足す・外す」を DB の今の集合に当てはめることを、実物の詳細欄・store・
// 履歴で固定する。IPC と DB は差し替え（`entity_tags_set` は版の照合の無い全件置換）。
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { Editor } from "@tiptap/core";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "i18next";
import { changeEvents, codexEntries, codexTags, snippets } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { HistoryButtons } from "@/features/history/HistoryButtons";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { SnippetDetailContent } from "@/features/snippets/SnippetDetailContent";
import { SnippetPanel } from "@/features/snippets/SnippetPanel";
import { CodexManagementPanel } from "../CodexManagementPanel";
import "@/application/composition/runtimeStoreComposition";
import {
  pollExternalWritesForTest,
  processExternalEventsForTest,
  startExternalWriteFeed,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import {
  awaitPendingEditorWrites,
  hasUnresolvedEditorChanges,
} from "@/lib/editorQuiescence";
import * as api from "../api";
import { useCodexStore } from "../codexStore";
import {
  externalDocumentStateKey,
  registerExternalWriteTarget,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import { CodexDetailContent } from "./CodexDetailContent";
import { TagsChip } from "./TagsChip";
import { replaceSummary, summaryText } from "./summaryField.testSupport";

// 混んだ機械では画面の読込みと保存の反映が既定の 1 秒と 5 秒を超えるので、
// 待ちと試験の上限を延ばす。固定の時間だけ待つ箇所の長さは変わらない。
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 60_000 });

// happy-dom の試験では、静的な import だと Node 22（CI）の vite が `node:sqlite` を
// 束ねようとして失敗する。
const sqlite = process.getBuiltinModule("node:sqlite");

const projectId = "project-1";
const timestamp = "2026-01-01T00:00:00.000Z";
const entry = {
  id: "entry-1",
  projectId,
  type: "character",
  name: "Entry One",
  content: '{"type":"doc","content":[{"type":"paragraph"}]}',
  summary: "",
  version: 0,
  contextMode: "always",
  tagsCache: "[]",
  createdAt: timestamp,
  updatedAt: timestamp,
} as typeof codexEntries.$inferSelect;
const snippet = {
  id: "snippet-1",
  projectId,
  title: "Snippet One",
  content: "",
  contentSource: "unknown",
  tagsCache: "[]",
  version: 0,
  createdAt: timestamp,
  updatedAt: timestamp,
} as typeof snippets.$inferSelect;

let db: DatabaseSync;
let calls: {
  command: string;
  payload: Record<string, SQLInputValue>;
  ok: boolean;
}[];
const ok = (value: unknown = null) => ({ ok: true, value });
const conflict = { ok: false, error: "version conflict" };
/** 1 件目の `codex_update` を止める。`started` は届いた数。 */
let codexUpdate: {
  gate: Promise<void> | null;
  started: number;
  afterCommit?: Promise<void>;
  nativeMismatch?: boolean;
};
let failTagWrites: boolean;
let failEntryReads: boolean;
/** 次の `entity_tags_set` を止める。 */
let tagWriteGate: Promise<void> | null;
let toastStart: number;
const relation = {
  codex: ["codex_entry_tags", "entry_id", "codex_entries"],
  snippet: ["snippet_entry_tags", "snippet_id", "snippets"],
} as const;
type Kind = keyof typeof relation;

function insert(
  table:
    | typeof changeEvents
    | typeof codexEntries
    | typeof codexTags
    | typeof snippets,
  values: Record<string, SQLInputValue>,
) {
  const cols = getTableColumns(table);
  const keys = Object.keys(values);
  db.prepare(
    `INSERT INTO ${getTableName(table)} (${keys.map((key) => cols[key as keyof typeof cols].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
  ).run(...Object.values(values));
}

function replaceTags(
  kind: Kind,
  id: SQLInputValue,
  ids: string[],
  updatedAt?: SQLInputValue,
) {
  // domain_writes.rs:499–576. Agent/MCP uses the same link/cache columns
  // after its separate OCC row update (agent_writes.rs:2107–2161, 2580–2621).
  const [links, key, table] = relation[kind];
  const tag = db.prepare(
    "SELECT name, color FROM codex_tags WHERE id = ? AND project_id = ?",
  );
  const cache = ids
    .map((tagId) => {
      const row = tag.get(tagId, projectId);
      if (!row) throw new Error("tag project mismatch");
      return row;
    })
    .sort((left, right) => String(left.name).localeCompare(String(right.name)));
  db.prepare(`DELETE FROM ${links} WHERE ${key} = ?`).run(id);
  const add = db.prepare(`INSERT INTO ${links} VALUES (?, ?)`);
  for (const tagId of ids) add.run(id, tagId);
  if (kind === "codex" && updatedAt !== undefined) {
    db.prepare(
      `UPDATE ${table} SET tags_cache = ?, updated_at = ? WHERE id = ? AND project_id = ?`,
    ).run(JSON.stringify(cache), updatedAt, id, projectId);
  } else {
    db.prepare(
      `UPDATE ${table} SET tags_cache = ? WHERE id = ? AND project_id = ?`,
    ).run(JSON.stringify(cache), id, projectId);
  }
}

function tagState(kind: Kind) {
  const [links, key, table] = relation[kind];
  const id = kind === "codex" ? entry.id : snippet.id;
  const row = db
    .prepare(`SELECT tags_cache, version FROM ${table} WHERE id = ?`)
    .get(id)!;
  return {
    links: db
      .prepare(`SELECT tag_id FROM ${links} WHERE ${key} = ? ORDER BY tag_id`)
      .all(id)
      .map((link) => link.tag_id),
    cache: JSON.parse(String(row.tags_cache ?? "[]")).map(
      ({ name }: { name: string }) => name,
    ),
    version: row.version,
  };
}

function updateCodexRow(payload: Record<string, SQLInputValue>) {
  // agent_writes.rs:2549–2553, 2580–2621. This row writer alone never changes links.
  const hasCache = Object.hasOwn(payload, "tagsCache");
  const result = db
    .prepare(
      `UPDATE codex_entries
      SET ${hasCache ? "tags_cache=?, " : ""}name=COALESCE(?, name), content=COALESCE(?, content),
          summary=COALESCE(?, summary), version=version+1, updated_at=?
      WHERE id=? AND project_id=? AND version=?`,
    )
    .run(
      ...(hasCache ? [payload.tagsCache || null] : []),
      payload.name ?? null,
      payload.content ?? null,
      payload.summary ?? null,
      new Date().toISOString(),
      payload.entryId,
      payload.projectId,
      payload.baseVersion,
    );
  if (result.changes !== 1) return conflict;
  return ok({
    entityId: payload.entryId,
    version: Number(payload.baseVersion) + 1,
    changeEventUid: "event",
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  });
}

beforeEach(() => {
  db = new sqlite.DatabaseSync(":memory:");
  calls = [];
  codexUpdate = { gate: null, started: 0 };
  failTagWrites = false;
  failEntryReads = false;
  tagWriteGate = null;
  toastStart = toast.getHistory().length;
  for (const table of [
    changeEvents,
    codexEntries,
    codexTags,
    snippets,
  ] as const) {
    db.exec(
      `CREATE TABLE ${getTableName(table)} (${Object.values(
        getTableColumns(table),
      )
        .map((col) => '"' + col.name + '"')
        .join(",")})`,
    );
  }
  db.exec(`CREATE TABLE codex_entry_tags(entry_id, tag_id, PRIMARY KEY(entry_id, tag_id));
    CREATE TABLE snippet_entry_tags(snippet_id, tag_id, PRIMARY KEY(snippet_id, tag_id));`);
  insert(codexEntries, entry);
  insert(codexEntries, { ...entry, id: "entry-2", name: "Entry Two" });
  insert(snippets, snippet);
  insert(snippets, { ...snippet, id: "snippet-2", title: "Snippet Two" });
  for (const name of ["A", "B", "C"])
    insert(codexTags, {
      id: name,
      projectId,
      name,
      color: "#123456",
      createdAt: timestamp,
    });

  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      emit: async () => {},
      listen: async () => () => {},
      invoke: async (
        command: string,
        args?: {
          sql?: string;
          params?: SQLInputValue[];
          payload?: Record<string, SQLInputValue>;
        },
      ) => {
        if (command === "db_execute") {
          const sql = args?.sql ?? "";
          try {
            if (failEntryReads && sql.includes('from "codex_entries"')) {
              return { ok: false, error: "read failed" };
            }
            const statement = db.prepare(sql);
            const params = args?.params ?? [];
            if (statement.columns().length)
              return ok({ rows: statement.all(...params) });
            statement.run(...params);
          } catch (error) {
            if (!String(error).includes("no such table")) throw error;
          }
          return ok({ rows: [] });
        }
        if (["extract_codex_candidates", "codex_match_text"].includes(command))
          return ok([]);
        const payload = args?.payload ?? {};
        let result;
        if (command === "entity_tags_set" && failTagWrites) {
          result = conflict;
        } else if (command === "entity_tags_set") {
          const gate = tagWriteGate;
          tagWriteGate = null;
          if (gate) await gate;
          expect(payload.projectId).toBe(projectId);
          expect(payload).not.toHaveProperty("baseVersion");
          const ids = payload.tagIds as unknown as string[];
          const changed =
            payload.entityKind === "codex" &&
            JSON.stringify([...ids].sort()) !==
              JSON.stringify(tagState("codex").links);
          replaceTags(
            payload.entityKind as Kind,
            payload.entityId,
            ids,
            payload.updatedAt,
          );
          const row =
            changed &&
            db
              .prepare(
                "UPDATE codex_entries SET version=version+1 WHERE id=? RETURNING version",
              )
              .get(payload.entityId);
          result = ok(row ? row.version : null);
        } else if (command === "codex_update") {
          codexUpdate.started += 1;
          const gate = codexUpdate.gate;
          codexUpdate.gate = null;
          if (gate) await gate;
          result = updateCodexRow(payload);
          if (result.ok && codexUpdate.afterCommit)
            await codexUpdate.afterCommit;
          if (!result.ok && codexUpdate.nativeMismatch) {
            result = {
              ok: false,
              error: `Codex entry '${payload.entryId}' version conflict: expected ${payload.baseVersion} but database has ${tagState("codex").version}`,
            };
          }
        } else {
          return ok();
        }
        calls.push({ command, payload, ok: result.ok });
        return result;
      },
    },
  });
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/tag-test.gdx", openRevision: 1 });
  stopExternalWriteFeed();
  useEditorSessionStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  useCodexStore.setState({ entries: [], selectedEntry: null });
  useSnippetStore.setState({ entries: [], selectedSnippet: null });
});

afterEach(() => {
  // 時計を止めた試験が途中で落ちても、次の試験へ持ち越さない。
  vi.useRealTimers();
  // 帯を残して終える試験の下書きを、次の試験で開く同じ ID に戻さない。
  discardAllAutoSaves();
  cleanup();
  stopExternalWriteFeed();
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

function renderTags(kind: Kind) {
  return render(
    <>
      <HistoryButtons />
      {kind === "codex" ? <CodexManagementPanel /> : <SnippetPanel />}
    </>,
  );
}

async function selectTagEntry(kind: Kind, index: 1 | 2) {
  const row =
    kind === "codex"
      ? `codex-entry-entry-${index}`
      : `snippet-item-snippet-${index}`;
  fireEvent.click(await screen.findByTestId(row));
}

async function addTag(
  name: string,
  from: Pick<typeof screen, "findByRole"> = screen,
) {
  fireEvent.click(
    await from.findByRole("button", { name: /タグ追加|タグを追加|Add Tag/i }),
  );
  fireEvent.click(await from.findByRole("button", { name }));
}

const removeButton = (name: string) =>
  new RegExp(`${name}.*削除|Remove.*${name}`, "i");

async function undoOnce() {
  const before = useGlobalHistoryStore.getState().past.length;
  expect(before).toBeGreaterThan(0);
  fireEvent.click(screen.getByTestId("history-undo"));
  await waitFor(() => {
    expect(useGlobalHistoryStore.getState().past).toHaveLength(before - 1);
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
  });
}

/** 関連と一覧は一度に保存し、履歴も 1 件だけ積む。 */
async function addAndSettle(kind: Kind) {
  await addTag("A");
  await waitFor(() => expect(tagState(kind).links).toEqual(["A"]));
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1),
  );
}

const codexUpdates = () =>
  calls.filter(({ command }) => command === "codex_update");
function rename(name: string) {
  const input = screen.getByTestId("codex-detail-name");
  fireEvent.change(input, { target: { value: name } });
  fireEvent.blur(input);
}

function savedName() {
  return db.prepare("SELECT name FROM codex_entries WHERE id=?").get(entry.id)
    ?.name;
}
const toasts = () =>
  toast
    .getHistory()
    .slice(toastStart)
    .map((item) => ("title" in item ? item.title : null));

it.each(["タグ", "名前"])(
  "codex: %sを保存中にもう一方を変更しても両方残る",
  async (first) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderTags("codex");
    await selectTagEntry("codex", 1);
    await screen.findByTestId("codex-detail-name");
    if (first === "タグ") {
      tagWriteGate = gate;
      await addTag("A");
      await waitFor(() => expect(tagWriteGate).toBeNull());
      rename("Renamed");
    } else {
      codexUpdate.gate = gate;
      rename("Renamed");
      await waitFor(() => expect(codexUpdate.started).toBe(1));
      await addTag("A");
    }
    await act(async () => release());
    await waitFor(() =>
      expect(useGlobalHistoryStore.getState().past).toHaveLength(2),
    );
    expect(calls.map(({ command }) => command)).toEqual(
      first === "タグ"
        ? ["entity_tags_set", "codex_update"]
        : ["codex_update", "entity_tags_set"],
    );
    expect(codexUpdates()[0].payload.baseVersion).toBe(
      first === "タグ" ? 1 : 0,
    );
    expect(savedName()).toBe("Renamed");
    expect(tagState("codex")).toEqual({
      links: ["A"],
      cache: ["A"],
      version: 2,
    });
    expect(useCodexStore.getState().selectedEntry?.version).toBe(2);
    await undoOnce();
    await undoOnce();
    expect(savedName()).toBe(entry.name);
    expect(tagState("codex")).toEqual({ links: [], cache: [], version: 4 });
    await act(async () => useGlobalHistoryStore.getState().redo());
    await act(async () => useGlobalHistoryStore.getState().redo());
    expect(savedName()).toBe("Renamed");
    expect(tagState("codex")).toEqual({
      links: ["A"],
      cache: ["A"],
      version: 6,
    });
    expect(toasts()).toEqual([]);
  },
);

it("codex: タグを付けた直後に本文を保存できる", async () => {
  renderTags("codex");
  await selectTagEntry("codex", 1);
  await addAndSettle("codex");
  const body = await screen.findByTestId("codex-content-editor");
  const editor = body.querySelector<HTMLElement & { editor: Editor }>(
    ".ProseMirror",
  )!.editor;
  act(() => {
    editor.commands.insertContentAt(1, "追記");
  });
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([1]);
  expect(
    db.prepare("SELECT content FROM codex_entries WHERE id=?").get(entry.id)
      ?.content,
  ).toContain("追記");
  expect(tagState("codex")).toEqual({ links: ["A"], cache: ["A"], version: 2 });
  expect(toasts()).toEqual([]);
});

it("codex: 保存待ちの間にタグを続けて操作しても古い一覧を書き戻さない", async () => {
  let release!: () => void;
  tagWriteGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  renderTags("codex");
  await selectTagEntry("codex", 1);
  await addTag("C");
  await waitFor(() => expect(tagWriteGate).toBeNull());
  for (const name of ["A", "B", "C"])
    fireEvent.click(screen.getByRole("button", { name }));
  await act(async () => release());
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().past).toHaveLength(4),
  );
  expect(codexUpdates()).toEqual([]);
  expect(tagState("codex")).toEqual({
    links: ["A", "B"],
    cache: ["A", "B"],
    version: 4,
  });
  expect(useCodexStore.getState().selectedEntry?.version).toBe(4);
  expect(toasts()).toEqual([]);
});

it("codex: 「自分の変更を残す」は、保存待ちに残った古いタグの一覧を送り直さない", async () => {
  renderTags("codex");
  await selectTagEntry("codex", 1);
  await act(async () => {
    await startExternalWriteFeed(projectId);
  });
  // 欄の知らない版を作る。タグの保存を理由にその版を読み飛ばさない。
  expect(
    updateCodexRow({ entryId: entry.id, projectId, baseVersion: 0 }).ok,
  ).toBe(true);
  await addAndSettle("codex");
  expect(useCodexStore.getState().selectedEntry?.version).toBe(0);
  rename("Stale");
  await waitFor(() => expect(codexUpdates()[0]?.ok).toBe(false));
  expect(savedName()).toBe(entry.name);
  // その後、外（MCP 相当）が B を足す。
  await act(async () => {
    replaceTags("codex", entry.id, ["A", "B"]);
    insert(changeEvents, {
      id: 1,
      projectId,
      sessionId: "mcp",
      sequence: 1,
      eventUid: "external-tags-keep-mine",
      sceneId: null,
      domain: "codex",
      opType: "entry.update",
      entityType: "codex_entry",
      entityId: entry.id,
      payload: JSON.stringify({ fields: ["tags"] }),
      timestamp: Date.now(),
    });
    await pollExternalWritesForTest();
  });
  const before = codexUpdates().length;
  fireEvent.click(
    await screen.findByRole("button", {
      name: i18next.t("externalWrite.keepMine"),
    }),
  );
  // 明示した保持は名前だけを書き、古い一覧を送らない。
  await waitFor(
    () =>
      expect(
        screen.queryByRole("button", {
          name: i18next.t("externalWrite.keepMine"),
        }),
      ).toBeNull(),
    { timeout: 3000 },
  );
  await awaitPendingEditorWrites();
  expect(
    codexUpdates()
      .slice(before)
      .map(({ payload }) => payload.name),
  ).toEqual(["Stale"]);
  expect(codexUpdates().at(-1)?.payload).not.toHaveProperty("tagsCache");
  expect(tagState("codex").cache).toEqual(["A", "B"]);
});

it("snippet: Redo が何も足さなかった後の Undo は、他所が付けたタグを外さない", async () => {
  renderTags("snippet");
  await selectTagEntry("snippet", 1);
  await addAndSettle("snippet");
  await undoOnce();
  expect(tagState("snippet").links).toEqual([]);
  replaceTags("snippet", snippet.id, ["A"]);
  fireEvent.click(screen.getByTestId("history-redo"));
  await waitFor(() => {
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
  });
  await undoOnce();
  expect(tagState("snippet").links).toEqual(["A"]);
});

it("snippet: 書いている間に切替の lease が立っても、失敗にせず、切替の待ちも落とさない", async () => {
  let release!: () => void;
  tagWriteGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  renderTags("snippet");
  await selectTagEntry("snippet", 1);
  await addTag("A");
  await waitFor(() => expect(tagWriteGate).toBeNull());
  const lease = acquireQuiescenceLease("project-load");
  try {
    let drained = false;
    const drain = awaitPendingEditorWrites().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 書き込みを止めている間は、待ちが終わらない。
    expect(drained).toBe(false);
    await act(async () => release());
    await expect(drain).resolves.toBeUndefined();
    expect(tagState("snippet").links).toEqual(["A"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toasts()).toEqual([]);
  } finally {
    lease.release();
  }
});

it("snippet: 切替が始まった後に順番が来た操作は書かず、知らせる（切替の待ちは落とさない）", async () => {
  let release!: () => void;
  tagWriteGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  renderTags("snippet");
  await selectTagEntry("snippet", 1);
  await addTag("A");
  await waitFor(() => expect(tagWriteGate).toBeNull());
  // 最初の追加で開いた一覧は開いたままなので、そのまま選ぶ。
  fireEvent.click(screen.getByRole("button", { name: "B" }));
  const lease = acquireQuiescenceLease("project-load");
  try {
    let drained = false;
    const drain = awaitPendingEditorWrites().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 書き込みを止めている間は、待ちが終わらない。
    expect(drained).toBe(false);
    await act(async () => release());
    await expect(drain).resolves.toBeUndefined();
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(tagState("snippet").links).toEqual(["A"]);
  } finally {
    lease.release();
  }
});

it("snippet: 続けて 2 件失敗したら、表示は DB の集合に戻る", async () => {
  failTagWrites = true;
  renderTags("snippet");
  await selectTagEntry("snippet", 1);
  await addTag("A");
  fireEvent.click(screen.getByRole("button", { name: "B" }));
  await waitFor(() => expect(toasts()).toHaveLength(2));
  await waitFor(() => {
    for (const name of ["A", "B"])
      expect(
        screen.queryByRole("button", { name: removeButton(name) }),
      ).toBeNull();
  });
});

it.each(["snippet", "codex"] as const)(
  "%s: 開き直した後の Undo で外れたタグを、次の追加が戻さない",
  async (kind) => {
    renderTags(kind);
    await selectTagEntry(kind, 1);
    await addAndSettle(kind);
    await selectTagEntry(kind, 2);
    await selectTagEntry(kind, 1);
    await screen.findByRole("button", { name: removeButton("A") });
    while (useGlobalHistoryStore.getState().past.length > 0) await undoOnce();
    expect(tagState(kind).links).toEqual([]);

    // この詳細欄は A を表示したまま（Undo は前の詳細欄の履歴）。
    await addTag("B");
    await waitFor(() =>
      expect(tagState(kind)).toMatchObject({ links: ["B"], cache: ["B"] }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: removeButton("A") }),
      ).toBeNull(),
    );
  },
);

it("codex: 取り消し・やり直し各 1 回で関連と一覧が揃い、次の名前はその版で保存する", async () => {
  renderTags("codex");
  await selectTagEntry("codex", 1);
  await addAndSettle("codex");
  await undoOnce();
  expect(tagState("codex")).toEqual({ links: [], cache: [], version: 2 });
  await act(async () => useGlobalHistoryStore.getState().redo());
  expect(tagState("codex")).toEqual({ links: ["A"], cache: ["A"], version: 3 });
  rename("After redo");
  await waitFor(() => expect(savedName()).toBe("After redo"));
  expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([3]);
  expect(toasts()).toEqual([]);
});

async function openForExternalTags() {
  renderTags("codex");
  await selectTagEntry("codex", 1);
  const input =
    await screen.findByTestId<HTMLInputElement>("codex-detail-name");
  await act(async () => startExternalWriteFeed(projectId));
  return input;
}

async function sendExternalTags(renameTo?: string, source = "別窓") {
  await act(async () => {
    const change = {
      projectId,
      sessionId: source === "MCP" ? "mcp" : "other-window",
      sceneId: null,
      domain: "codex",
      entityId: entry.id,
      timestamp: Date.now(),
    };
    const baseVersion = Number(tagState("codex").version);
    replaceTags("codex", entry.id, ["A"], timestamp);
    expect(
      updateCodexRow({ entryId: entry.id, projectId, baseVersion }).ok,
    ).toBe(true);
    insert(changeEvents, {
      ...change,
      id: 1,
      sequence: 1,
      eventUid: "other-tags",
      opType: source === "MCP" ? "entry.update" : "codex.tags.set",
      entityType: source === "MCP" ? "codex_entry" : "codex_tags",
      payload: JSON.stringify(
        source === "MCP"
          ? { fields: ["tags"] }
          : { requestId: "tags", tagCount: 1 },
      ),
    });
    if (renameTo) {
      expect(
        updateCodexRow({
          entryId: entry.id,
          projectId,
          baseVersion: baseVersion + 1,
          name: renameTo,
        }).ok,
      ).toBe(true);
      insert(changeEvents, {
        ...change,
        id: 2,
        sequence: 2,
        eventUid: "other-name",
        opType: "entry.update",
        entityType: "codex_entry",
        payload: JSON.stringify({ fields: ["name"] }),
      });
    }
    await pollExternalWritesForTest();
  });
}

it.each([false, true])(
  "codex: 別窓のタグだけの変更は欄を作り直さず次の保存に版を渡す（名前の入力中: %s）",
  async (typing) => {
    const input = await openForExternalTags();
    const body = await screen.findByTestId("codex-content-editor");
    if (typing) fireEvent.change(input, { target: { value: "Draft" } });
    act(() => {
      useGlobalHistoryStore.getState().push({
        kind: "codex",
        entityId: entry.id,
        label: "改名",
        undo: async () => {},
        redo: async () => {},
      });
    });
    await sendExternalTags();
    expect(useCodexStore.getState().selectedEntry?.version).toBe(1);
    expect(useGlobalHistoryStore.getState().past).toEqual([]);
    expect(screen.getByTestId("codex-content-editor")).toBe(body);
    expect(input.value).toBe(typing ? "Draft" : entry.name);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    await screen.findByRole("button", { name: removeButton("A") });
    if (typing) fireEvent.blur(input);
    else rename("Draft");
    await waitFor(() => expect(savedName()).toBe("Draft"));
    expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([
      1,
    ]);
    expect(tagState("codex")).toEqual({
      links: ["A"],
      cache: ["A"],
      version: 2,
    });
    expect(toasts()).toEqual([]);
  },
);

it("codex: 自分の保存の後の別窓のタグ変更も、次の名前の下書きに版だけを渡す", async () => {
  const input = await openForExternalTags();
  rename("First");
  await waitFor(() => expect(savedName()).toBe("First"));
  fireEvent.change(input, { target: { value: "Second" } });
  await sendExternalTags();
  expect(input.value).toBe("Second");
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  fireEvent.blur(input);
  await waitFor(() => expect(savedName()).toBe("Second"));
  expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([
    0, 2,
  ]);
  expect(tagState("codex")).toEqual({ links: ["A"], cache: ["A"], version: 3 });
  expect(toasts()).toEqual([]);
});

async function draftSummary(beforeTyping?: () => void) {
  await openForExternalTags();
  const field = await screen.findByTestId("codex-detail-summary");
  beforeTyping?.();
  replaceSummary(field, "手元の概要");
  return field;
}

const entryKey = { kind: "codex", id: entry.id, phaseId: null } as const;
const entryNonce = () =>
  useExternalWriteStore.getState().reloadNonce[
    externalDocumentStateKey(entryKey)
  ];

function externalRow(sequence: number, opType: string, entityId = entry.id) {
  const tags = opType === "codex.tags.set";
  return {
    id: sequence,
    projectId,
    sessionId: "other-window",
    sequence,
    eventUid: `external-${sequence}`,
    sceneId: null,
    domain: "codex",
    opType,
    entityType: tags ? "codex_tags" : "codex_entry",
    entityId,
    payload: opType === "entry.update" ? '{"fields":["tags"]}' : "{}",
    timestamp: Date.now(),
    prevHash: "0",
    hash: "1",
  };
}

function tagRow(sequence: number, opType = "codex.tags.set") {
  replaceTags("codex", entry.id, ["A"], timestamp);
  expect(
    updateCodexRow({ entryId: entry.id, projectId, baseVersion: 0 }).ok,
  ).toBe(true);
  return externalRow(sequence, opType);
}

const deliver = (...rows: ReturnType<typeof externalRow>[]) =>
  act(() => processExternalEventsForTest(rows, projectId));

function expectSharedConflict() {
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "手元の概要",
  );
  expect(useEditorSessionStore.getState().isDocumentDirty(entryKey)).toBe(true);
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  expect(
    useExternalWriteStore.getState().conflicts.map((c) => c.documentKey),
  ).toEqual([entryKey]);
  expect(codexUpdates()).toEqual([]);
}

it.each([
  ["codex.tags.set", entry.id],
  ["codex.tags.set", "entry-2"],
  ["entry.update", "entry-2"],
])(
  "codex: 同じ poll の %s と %s の改名の波及は概要と共有の帯を残す",
  async (op, id) => {
    await draftSummary();
    await deliver(tagRow(1, op), externalRow(2, "codex.renamePropagate", id));
    expectSharedConflict();
    expect(entryNonce()).toBeUndefined();
  },
);

it("codex: 同じ poll で改名の波及が先、項目のタグが後でも概要と共有の帯を残す", async () => {
  await draftSummary();
  await deliver(externalRow(1, "codex.renamePropagate", "entry-2"), tagRow(2));
  expectSharedConflict();
  expect(entryNonce()).toBeUndefined();
});

it.each(["タグが先", "改名の取消が先"])(
  "codex: 同じ poll のタグと改名の取消は共有の帯を出し、自動照合を送らない（%s）",
  async (order) => {
    await draftSummary();
    const tagsFirst = order === "タグが先";
    insert(changeEvents, tagRow(tagsFirst ? 1 : 2));
    insert(changeEvents, {
      ...externalRow(tagsFirst ? 2 : 1, "codex.renameUndo", "rename-1"),
      entityType: "codex_rename",
    });
    await act(() => pollExternalWritesForTest());
    expect(entryNonce()).toBeUndefined();
    expectSharedConflict();
    expect(useExternalWriteStore.getState().conflicts[0].opType).toBe(
      "codex.renameUndo",
    );
  },
);

it("codex: 同じ poll のタグと項目更新で概要を一度だけ照合し、最新の版を採る", async () => {
  const field = await draftSummary();
  insert(changeEvents, tagRow(1));
  replaceTags("codex", entry.id, ["B"], timestamp);
  expect(
    updateCodexRow({ entryId: entry.id, projectId, baseVersion: 1 }).ok,
  ).toBe(true);
  insert(changeEvents, externalRow(2, "entry.update"));
  await act(() => pollExternalWritesForTest());
  expect(entryNonce()).toBe(1);
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(summaryText(field)).toBe("手元の概要");
  await screen.findByRole("button", { name: removeButton("B") });
  await act(async () => flushAllAutoSaves());
  expect(codexUpdates()).toMatchObject([
    { ok: true, payload: { baseVersion: 2 } },
  ]);
});

async function holdCleanDetail() {
  const name = await openForExternalTags();
  act(() => useInlineAiStore.setState({ status: "diffShown" }));
  try {
    await deliver(tagRow(1));
  } finally {
    act(() => useInlineAiStore.getState().reset());
  }
  expect(useEditorSessionStore.getState().isDocumentDirty(entryKey)).toBe(
    false,
  );
  expect(entryNonce()).toBeUndefined();
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  expect(
    useExternalWriteStore.getState().conflicts.map((c) => c.documentKey),
  ).toEqual([entryKey]);
  return name;
}

function deliverSummary() {
  expect(
    updateCodexRow({
      entryId: entry.id,
      projectId,
      baseVersion: 1,
      summary: "外の概要",
    }).ok,
  ).toBe(true);
  return deliver({
    ...externalRow(2, "entry.update"),
    payload: '{"fields":["summary"]}',
  });
}

it("codex: インライン AI の保留後、未編集の詳細は次の項目の行で読み直して共有の帯を外す", async () => {
  await holdCleanDetail();
  await deliverSummary();
  expect(entryNonce()).toBe(1);
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe(
    "外の概要",
  );
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(codexUpdates()).toEqual([]);
});

it("codex: インライン AI の保留後、読み直し中に打った概要と共有の帯を残す", async () => {
  await holdCleanDetail();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = api.getCodexEntry;
  const pending = vi
    .spyOn(api, "getCodexEntry")
    .mockImplementationOnce(async (...args) => {
      const row = await read(...args);
      await gate;
      return row;
    });
  try {
    await deliverSummary();
    expect(pending).toHaveBeenCalledOnce();
    replaceSummary(screen.getByTestId("codex-detail-summary"), "手元の概要");
  } finally {
    await act(async () => release());
    pending.mockRestore();
  }
  expectSharedConflict();
});

it.each(["なし", "概要", "名前", "変換中"])(
  "codex: 共有の帯があっても未編集ならタグを読み直し、入力があれば中断する（%s）",
  async (edit) => {
    const name = await holdCleanDetail();
    const summary = screen.getByTestId("codex-detail-summary");
    if (edit === "概要") replaceSummary(summary, "手元の概要");
    if (edit === "名前")
      fireEvent.change(name, { target: { value: "手元の名前" } });
    if (edit === "変換中") fireEvent.compositionStart(summary);
    // feed 側の抑止を通さず、詳細欄の読み始めの判定を確かめる。
    const read = vi.spyOn(api, "getCodexEntry");
    try {
      await act(async () =>
        useExternalWriteStore.getState().bumpReloadNonce(entryKey),
      );
      expect(read).toHaveBeenCalledTimes(edit === "なし" ? 1 : 0);
    } finally {
      read.mockRestore();
    }
    if (edit === "なし") {
      await screen.findByRole("button", { name: removeButton("A") });
      expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    } else {
      expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
      if (edit === "概要") expectSharedConflict();
      if (edit === "名前") expect(name.value).toBe("手元の名前");
      if (edit === "変換中") fireEvent.compositionEnd(summary);
    }
  },
);

it("codex: タグの照合を読んでいる間に次の poll で出た共有の帯と概要を残す", async () => {
  await draftSummary();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = api.getCodexEntry;
  const pending = vi
    .spyOn(api, "getCodexEntry")
    .mockImplementationOnce(async (...args) => {
      const row = await read(...args);
      await gate;
      return row;
    });
  try {
    await deliver(tagRow(1));
    expect(pending).toHaveBeenCalledOnce();
    await deliver(externalRow(2, "codex.renamePropagate", "entry-2"));
    expectSharedConflict();
  } finally {
    await act(async () => release());
    pending.mockRestore();
  }
  expectSharedConflict();
  expect(entryNonce()).toBe(1);
});

it("codex: タグの照合通知から effect までに出た帯を再読み込みと取り違えない", async () => {
  await draftSummary();
  const unsubscribe = useExternalWriteStore.subscribe((state, previous) => {
    if (state.reloadNonce === previous.reloadNonce) return;
    state.pushConflict({
      documentKey: entryKey,
      sceneId: entry.id,
      domain: "codex",
      opType: "codex.renamePropagate",
      entityId: "entry-2",
    });
  });
  try {
    await deliver(tagRow(1));
  } finally {
    unsubscribe();
  }
  expectSharedConflict();
});

it("codex: 共有の帯の後の poll でタグが届いても、再読み込みを押すまで概要を残す", async () => {
  await draftSummary();
  await deliver(externalRow(1, "codex.renamePropagate", "entry-2"));
  expectSharedConflict();
  await deliver(tagRow(2));
  expectSharedConflict();
  expect(entryNonce()).toBeUndefined();
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-reload"));
  });
  expect(summaryText(screen.getByTestId("codex-detail-summary"))).toBe("");
  expect(useEditorSessionStore.getState().isDocumentDirty(entryKey)).toBe(
    false,
  );
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(codexUpdates()).toEqual([]);
});

it("codex: 同じ項目を中央でも開いていればタグの照合ではなく共有の帯を出す", async () => {
  await draftSummary();
  // 広い表示・タブの EditorPane は照合用の instance を渡さずに登録する。
  const close = registerExternalWriteTarget({ ...entryKey });
  try {
    await deliver(tagRow(1));
    expectSharedConflict();
    expect(entryNonce()).toBeUndefined();
  } finally {
    close();
  }
});

it.each([false, true])(
  "codex: 保存に失敗した名前が画面に残る間だけタグの照合を止める（元に戻す: %s）",
  async (revert) => {
    const input = await openForExternalTags();
    failEntryReads = true;
    rename("Draft");
    await waitFor(() =>
      expect(toasts()).toContain(i18next.t("codex.store.updateFailed")),
    );
    failEntryReads = false;
    expect(input.value).toBe("Draft");
    expect(useEditorSessionStore.getState().isDocumentDirty(entryKey)).toBe(
      true,
    );
    if (revert) rename(entry.name);
    await deliver(tagRow(1));
    expect(input.value).toBe(revert ? entry.name : "Draft");
    expect(useEditorSessionStore.getState().isDocumentDirty(entryKey)).toBe(
      !revert,
    );
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(
      revert ? 0 : 1,
    );
  },
);

it("codex: 版の拒否後にタグの再読が失敗しても版の不一致を知らせる", async () => {
  const input = await openForExternalTags();
  codexUpdate.nativeMismatch = true;
  const release = blockWrite("gate");
  rename("Draft");
  await waitFor(() => expect(codexUpdate.started).toBe(1));
  tagRow(1);
  failEntryReads = true;
  await release();
  await waitFor(() => expect(toasts()).toHaveLength(1));
  failEntryReads = false;
  expect(toasts()).toEqual([i18next.t("codex.store.editConflict")]);
  expect(input.value).toBe("Draft");
  expect(codexUpdates()).toMatchObject([{ ok: false }]);
});

function expectSavedSummary(version = 2) {
  expect(
    db.prepare("SELECT summary FROM codex_entries WHERE id=?").get(entry.id)
      ?.summary,
  ).toContain("手元の概要");
  expect(tagState("codex")).toEqual({ links: ["A"], cache: ["A"], version });
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(toasts()).toEqual([]);
}

it.each(["別窓", "MCP"])(
  "codex: 概要の保存待ちに%sのタグ変更が届いても帯を出さず自動保存する",
  async (source) => {
    // 混んだ機械では、タグ変更が届く前に概要の自動保存（1 秒）が走る。入力の直前に
    // 時計を止め、届いた時点で未保存なのを見てから進める。自動保存は Date.now() で
    // 期限を比べるので Date も差し替える。止めている間は findBy* と waitFor が
    // 返らないので使わない。
    const field = await draftSummary(() =>
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }),
    );
    const conflicts: string[] = [];
    const unsubscribe = useExternalWriteStore.subscribe((state) => {
      for (const conflict of state.conflicts) conflicts.push(conflict.opType);
    });
    try {
      await sendExternalTags(undefined, source);
      expect(conflicts).toEqual([]);
      expect(screen.getByTestId("codex-detail-summary")).toBe(field);
      expect(summaryText(field)).toBe("手元の概要");
      expect(
        useEditorSessionStore.getState().dirtyDocumentIds.has(entry.id),
      ).toBe(true);
      expect(codexUpdates()).toEqual([]);
      // 自動保存の間隔（1 秒）より十分に長く進める。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      vi.useRealTimers();
      await screen.findByRole("button", { name: removeButton("A") });
      await waitFor(() => expect(codexUpdates()).toHaveLength(1));
      expect(codexUpdates()[0]).toMatchObject({
        ok: true,
        payload: { baseVersion: 1 },
      });
      expect(conflicts).toEqual([]);
      expectSavedSummary();
    } finally {
      vi.useRealTimers();
      unsubscribe();
    }
  },
);

it.each(["終了", "別の項目"])(
  "codex: タグ変更後の概要の保存待ちを%sの前に保存する",
  async (action) => {
    await draftSummary();
    await sendExternalTags();
    if (action === "終了") {
      const lease = acquireQuiescenceLease("window-close");
      try {
        await act(async () => flushStrictQuiescence());
        expect(hasUnresolvedEditorChanges()).toBe(false);
      } finally {
        lease.release();
      }
    } else {
      await selectTagEntry("codex", 2);
      await waitFor(() =>
        expect(useCodexStore.getState().selectedEntry?.id).toBe("entry-2"),
      );
      await waitFor(() => expect(codexUpdates()).toHaveLength(1));
    }
    expectSavedSummary();
  },
);

function blockWrite(when: "gate" | "afterCommit") {
  let release!: () => void;
  codexUpdate[when] = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => act(async () => release());
}

it("codex: 保存応答待ちに届いた自動照合の番号で、応答後にタグと版を採る", async () => {
  const field = await draftSummary();
  const release = blockWrite("afterCommit");
  const save = flushAllAutoSaves();
  try {
    await waitFor(() => expect(tagState("codex").version).toBe(1));
    await sendExternalTags(undefined, "MCP");
    expect(entryNonce()).toBe(1);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(
      screen.queryByRole("button", { name: removeButton("A") }),
    ).toBeNull();
  } finally {
    await release();
    await act(async () => save);
  }
  await screen.findByRole("button", { name: removeButton("A") });
  expect(summaryText(field)).toBe("手元の概要");
  expectSavedSummary(2);
  replaceSummary(field, "応答後の概要");
  await act(async () => flushAllAutoSaves());
  expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([
    0, 2,
  ]);
  expect(entryNonce()).toBe(1);
});

it("codex: 送信が通った後で、その結果を土台に別窓のタグ変更を比べる", async () => {
  const field = await draftSummary();
  const release = blockWrite("afterCommit");
  const save = flushAllAutoSaves().catch((error: unknown) => error);
  await waitFor(() => expect(tagState("codex").version).toBe(1));
  replaceSummary(field, "手元の概要の続き");
  await sendExternalTags();
  const during = useExternalWriteStore.getState().conflicts;
  const adopted = screen.queryByRole("button", { name: removeButton("A") });
  await release();
  await act(async () => {
    expect(await save).toBeUndefined();
  });
  expect(during).toEqual([]);
  expect(adopted).toBeNull();
  await screen.findByRole("button", { name: removeButton("A") });
  expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([
    0, 2,
  ]);
  expect(codexUpdates()[1].payload.summary).toContain("手元の概要の続き");
  expectSavedSummary(3);
});

it.each([false, true])(
  "codex: 送信中の別窓のタグ変更で版が合わなければ一度だけ送り直す（再度の拒否: %s）",
  async (twice) => {
    const field = await draftSummary();
    codexUpdate.nativeMismatch = true;
    const release = blockWrite("gate");
    const save = flushAllAutoSaves().catch((error: unknown) => error);
    await waitFor(() => expect(codexUpdate.started).toBe(1));
    await sendExternalTags();
    const during = useExternalWriteStore.getState().conflicts;
    const second = twice && blockWrite("gate");
    await release();
    if (second) {
      await waitFor(() => expect(codexUpdate.started).toBe(2));
      replaceTags("codex", entry.id, ["B"]);
      expect(
        updateCodexRow({ entryId: entry.id, projectId, baseVersion: 1 }).ok,
      ).toBe(true);
      await second();
    }
    const failure = await save;
    expect(during).toEqual([]);
    expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([
      0, 1,
    ]);
    expect(codexUpdates()[1].payload.summary).toBe(
      codexUpdates()[0].payload.summary,
    );
    if (twice) {
      expect(failure).toBeInstanceOf(Error);
      expect(summaryText(field)).toBe("手元の概要");
      expect(tagState("codex")).toEqual({
        links: ["B"],
        cache: ["B"],
        version: 2,
      });
      fireEvent.click(await screen.findByTestId("external-edit-reload"));
      await waitFor(() =>
        expect(useExternalWriteStore.getState().conflicts).toEqual([]),
      );
    } else {
      expect(failure).toBeUndefined();
      expectSavedSummary();
    }
  },
);

it("codex: 別窓のタグ変更で編集中の概要には帯を出し、保持した下書きを保存できる", async () => {
  await openForExternalTags();
  const summary = await screen.findByTestId("codex-detail-summary");
  replaceSummary(summary, "手元の概要");
  // 別窓が同じ版でタグと概要の両方を変更した場合は、保持の選択が必要。
  db.prepare("UPDATE codex_entries SET summary=? WHERE id=?").run(
    "外の概要",
    entry.id,
  );
  await sendExternalTags();
  expect(screen.getByTestId("external-edit-conflict")).toBeInTheDocument();
  expect(summaryText(summary)).toBe("手元の概要");
  expect(codexUpdates()).toEqual([]);
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-keep"));
  });
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(codexUpdates()).toMatchObject([
    { ok: true, payload: { baseVersion: 1 } },
  ]);
  expect(
    db.prepare("SELECT summary FROM codex_entries WHERE id=?").get(entry.id)
      ?.summary,
  ).toContain("手元の概要");
  expect(tagState("codex")).toEqual({ links: ["A"], cache: ["A"], version: 2 });
  expect(toasts()).toEqual([]);
});

it("codex: 送信中にタグと名前が変われば概要を送り直さない", async () => {
  const field = await draftSummary();
  codexUpdate.nativeMismatch = true;
  const release = blockWrite("gate");
  const save = flushAllAutoSaves().catch((error: unknown) => error);
  await waitFor(() => expect(codexUpdate.started).toBe(1));
  await sendExternalTags("Outside");
  await release();
  expect(await save).toBeInstanceOf(Error);
  expect(codexUpdates()).toMatchObject([
    { ok: false, payload: { baseVersion: 0 } },
  ]);
  expect(savedName()).toBe("Outside");
  expect(summaryText(field)).toBe("手元の概要");
  fireEvent.click(await screen.findByTestId("external-edit-reload"));
  await waitFor(() =>
    expect(useExternalWriteStore.getState().conflicts).toEqual([]),
  );
});

it("codex: 名前の送信中のタグ変更も同じ版照合で一度だけ送り直す", async () => {
  await openForExternalTags();
  codexUpdate.nativeMismatch = true;
  const release = blockWrite("gate");
  rename("Renamed");
  await waitFor(() => expect(codexUpdate.started).toBe(1));
  await sendExternalTags();
  await release();
  await waitFor(() => expect(savedName()).toBe("Renamed"));
  expect(codexUpdates().map(({ payload }) => payload.baseVersion)).toEqual([
    0, 1,
  ]);
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  expect(tagState("codex")).toEqual({ links: ["A"], cache: ["A"], version: 2 });
  expect(toasts()).toEqual([]);
});

it("codex: タグ自体を編集中なら別窓のタグ変更も衝突にする", async () => {
  await openForExternalTags();
  let release!: () => void;
  tagWriteGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await addTag("B");
  await waitFor(() => expect(tagWriteGate).toBeNull());
  await sendExternalTags();
  const banner = screen.queryByTestId("external-edit-conflict");
  await act(async () => {
    release();
    await awaitPendingEditorWrites();
  });
  expect(banner).not.toBeNull();
});

it("codex: 別窓のタグと名前が一緒に変わったら入力中の名前は競合のまま残す", async () => {
  const input = await openForExternalTags();
  fireEvent.change(input, { target: { value: "Draft" } });
  await sendExternalTags("Other");
  expect(screen.getByTestId("external-edit-conflict")).toBeInTheDocument();
  expect(input.value).toBe("Draft");
  await act(async () => {
    fireEvent.blur(input);
    await awaitPendingEditorWrites();
  });
  expect(codexUpdates().some(({ ok }) => ok)).toBe(false);
  expect(savedName()).toBe("Other");
  expect(tagState("codex").version).toBe(2);
});

it("codex: 外部（MCP 相当）の更新の後の追加は、外部の分を残す", async () => {
  replaceTags("codex", entry.id, ["A"], timestamp);
  renderTags("codex");
  await selectTagEntry("codex", 1);
  await screen.findByRole("button", { name: removeButton("A") });
  await act(async () => {
    await startExternalWriteFeed(projectId);
    expect(
      updateCodexRow({ entryId: entry.id, projectId, baseVersion: 0 }).ok,
    ).toBe(true);
    replaceTags("codex", entry.id, ["A", "B"]);
    insert(changeEvents, {
      id: 1,
      projectId,
      sessionId: "mcp",
      sequence: 1,
      eventUid: "external-tags",
      sceneId: null,
      domain: "codex",
      opType: "entry.update",
      entityType: "codex_entry",
      entityId: entry.id,
      payload: JSON.stringify({ fields: ["tags"] }),
      timestamp: Date.now(),
    });
    await pollExternalWritesForTest();
  });
  await waitFor(() =>
    expect(useCodexStore.getState().selectedEntry?.version).toBe(1),
  );

  await addTag("C");
  await waitFor(() =>
    expect(tagState("codex")).toMatchObject({
      links: ["A", "B", "C"],
      cache: ["A", "B", "C"],
    }),
  );
  await screen.findByRole("button", { name: removeButton("B") });
  expect(codexUpdates()).toEqual([]);
  expect(tagState("codex").version).toBe(2);
});

it.each(["snippet", "codex"] as const)(
  "%s: 2 つの詳細欄の片方で足し、もう片方で外しても、両方の操作が残る",
  async (kind) => {
    const id = kind === "codex" ? entry.id : snippet.id;
    replaceTags(kind, id, ["A"], timestamp);
    useCodexStore.setState({ entries: [entry], selectedEntry: entry });
    useSnippetStore.setState({ entries: [snippet], selectedSnippet: snippet });
    const detail = (readOnly: boolean) =>
      kind === "codex" ? (
        <CodexDetailContent
          entry={entry}
          readOnly={readOnly}
          onDelete={() => {}}
        />
      ) : (
        <SnippetDetailContent
          snippet={snippet}
          onSave={useSnippetStore.getState().update}
          onDelete={() => {}}
        />
      );
    const firstView = within(render(detail(false)).container);
    const secondView = within(render(detail(true)).container);
    await firstView.findByRole("button", { name: removeButton("A") });
    await secondView.findByRole("button", { name: removeButton("A") });

    await addTag("B", firstView);
    await waitFor(() => expect(tagState(kind).links).toEqual(["A", "B"]));
    const removeA = secondView.getByRole("button", { name: removeButton("A") });
    fireEvent.mouseDown(removeA);
    fireEvent.click(removeA);
    await waitFor(() => expect(tagState(kind).links).toEqual(["B"]));
    await secondView.findByRole("button", { name: removeButton("B") });
  },
);

it("断片の折りたたみ表示（TagsChip）は、断片のタグとして保存する", async () => {
  render(
    <TagsChip
      entityKind="snippet"
      entryId={snippet.id}
      entryType="snippet"
      selectedTags={[]}
      onTagsChange={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button"));
  await addTag("A");
  await waitFor(() => expect(tagState("snippet").links).toEqual(["A"]));
  expect(
    calls
      .filter(({ command }) => command === "entity_tags_set")
      .map(({ payload }) => [payload.entityKind, payload.entityId]),
  ).toEqual([["snippet", snippet.id]]);
});

it.each([false, true])(
  "codex: タグの保存中に閉じても、未保存の印が残らず終了が通る（名前の保存待ち: %s）",
  async (queued) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderTags("codex");
    await selectTagEntry("codex", 1);
    if (queued) {
      codexUpdate.gate = gate;
      await screen.findByTestId("codex-detail-name");
      rename("Before close");
      await waitFor(() => expect(codexUpdate.started).toBe(1));
    } else {
      tagWriteGate = gate;
    }
    await addTag("A");
    if (!queued) await waitFor(() => expect(tagWriteGate).toBeNull());
    const lease = acquireQuiescenceLease("window-close");
    try {
      const closing = flushStrictQuiescence();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await act(async () => release());
      await expect(closing).resolves.toBeUndefined();
      expect(hasUnresolvedEditorChanges()).toBe(false);
      expect(tagState("codex")).toEqual({
        links: ["A"],
        cache: ["A"],
        version: queued ? 2 : 1,
      });
      expect(codexUpdates()).toHaveLength(queued ? 1 : 0);
      expect(savedName()).toBe(queued ? "Before close" : entry.name);
      expect(toasts()).toEqual([]);
    } finally {
      lease.release();
    }
  },
);

it("codex: 未読の外部変更後にタグを足して読み直しに失敗しても、下書きの帯を出さない", async () => {
  renderTags("codex");
  await selectTagEntry("codex", 1);
  await screen.findByRole("button", { name: /タグ追加|タグを追加|Add Tag/i });
  // 外部の書込みで版が進んだ後も、控えを二重に送らない。
  expect(
    updateCodexRow({ entryId: entry.id, projectId, baseVersion: 0 }).ok,
  ).toBe(true);
  await addAndSettle("codex");
  expect(codexUpdates()).toEqual([]);
  expect(tagState("codex").links).toEqual(["A"]);
  const before = toasts().length;
  failEntryReads = true;
  await act(async () => {
    useExternalWriteStore
      .getState()
      .bumpReloadNonce({ kind: "codex", id: entry.id, phaseId: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await waitFor(() => expect(toasts().length).toBeGreaterThan(before));
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
});
