// @vitest-environment happy-dom
// 読みの一括推定の保存（ReadingsBackfillSection）と、詳細欄と同じ版つきの保存を、
// 実の Drizzle・実の codexStore・実の api で動かす。境界の差し替えは次だけ:
// - native の codex_update は、版を照合する in-memory SQLite の fixture で代える。
//   native の意味の出所（本文の file:line）: electron/native/grimodex-node/src/lib.rs:15731
//   → src-tauri/crates/grimodex-db/src/agent_writes.rs:4347（renderer_codex_update_wire_impl）
//   → :4499（patch_codex_entry）。版の照合は :2673-2677、version + 1 は :2724、
//   SQL の `AND version = ?` は :2797。送られた欄だけを SET する（:2724 の前後）。
// - 外の書込みの feed は実物（poll 周期 POLL_MS = 750）。同じ session の行は除く
//   （src/features/concurrency/externalWriteFeedRead.ts の fetchExternalRows）。
// - 推定（AI）は inferReadings だけ差し替える。reject の型は実物の YomiNoValidResultError
//   （src/features/codex/codexYomi.ts:183 の経路と同じ）。
// 詳細欄の画面は描かない。詳細欄の保存は store.update(id, patch, { baseVersion }) を
// 通る（src/features/codex/components/CodexDetailContent.tsx:788）ので、同じ呼び出しで代える。
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import "@/application/composition/runtimeStoreComposition";
import {
  changeEvents,
  codexEntries,
  codexTypes,
  projects,
  projectSettings,
} from "@/db/schema";
import {
  startExternalWriteFeed,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  inferReadings,
  listYomiHiddenIds,
  YomiNoValidResultError,
} from "@/features/codex/codexYomi";
import { parseReadings, serializeReadings } from "@/features/codex/reading";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { ReadingsBackfillSection } from "./ReadingsBackfillSection";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: object) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/features/ai-policy/policyGuard", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/ai-policy/policyGuard")
  >()),
  blockIfPolicyOff: () => false,
}));

vi.mock("@/features/license/gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/license/gate")>()),
  blockIfUnlicensed: () => false,
}));

// AI への送信だけを止める。上限（YOMI_MAX_ENTRIES）・エラーの型は実物のまま。
vi.mock("@/features/codex/codexYomi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/codexYomi")>()),
  inferReadings: vi.fn(),
  listYomiHiddenIds: vi.fn(),
}));

// node:sqlite は happy-dom の試験では静的 import できないので、組み込みとして取り出す
// （centralCodexSaveConflict.test.tsx と同じ）。
const sqlite = process.getBuiltinModule("node:sqlite");

const projectId = "project-1";
const workspacePath = "/readings-partial.gdx";
const timestamp = "2026-01-01T00:00:00.000Z";
const yomi = "きりさめ";
const inferReadingsMock = vi.mocked(inferReadings);

type CodexUpdateLog = {
  id: string;
  base: number;
  ok: boolean;
  sent: Record<string, unknown>;
};
let db: DatabaseSync;
let log: CodexUpdateLog[];
// 読み直し（codex_entries の取得）の直後に一度だけ、作者の書込みを差し込む（版の照合の試験用）。
let afterRead: { id: string; write: () => void } | null = null;
// 書込み後の codex_entries 読み直しを指定回数だけ失敗させる（書込みは済んでいる）。試験用。
let breakEntryReadAfterWrite = false;
let brokenReadArmed = false;
let remainingReadFailures = 0;
let injectedReadFailures = 0;
let failWriteResponseAfterCommit = false;

const ok = (value: unknown = null) => ({ ok: true, value });

function insert(table: SQLiteTable, values: Record<string, SQLInputValue>) {
  const cols = getTableColumns(table);
  const keys = Object.keys(values);
  db.prepare(
    `INSERT INTO ${getTableName(table)} (${keys.map((key) => cols[key].name).join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
  ).run(...Object.values(values));
}

// native の patch_codex_entry と同じ規則: 送られた欄だけを SET し、版が一致した時だけ 1 進める。
const WIRE_TO_FIELD = {
  typeSlug: "type",
  name: "name",
  summary: "summary",
  content: "content",
  aliases: "aliases",
  excludedAliases: "excludedAliases",
  readings: "readings",
  tagsCache: "tagsCache",
  parentId: "parentId",
  contextMode: "contextMode",
  icon: "icon",
  childrenBudget: "childrenBudget",
  notes: "notes",
} as const;

function codexUpdate(payload: Record<string, unknown>) {
  const cols = getTableColumns(codexEntries);
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  const sent: Record<string, unknown> = {};
  for (const [wire, field] of Object.entries(WIRE_TO_FIELD)) {
    if (!Object.hasOwn(payload, wire)) continue;
    sets.push(`"${cols[field].name}"=?`);
    values.push(payload[wire] as SQLInputValue);
    sent[field] = payload[wire];
  }
  const result = db
    .prepare(
      `UPDATE codex_entries SET ${[...sets, "version=version+1"].join(",")} WHERE id=? AND project_id=? AND version=?`,
    )
    .run(
      ...values,
      payload.entryId as SQLInputValue,
      payload.projectId as SQLInputValue,
      payload.baseVersion as SQLInputValue,
    );
  const written = result.changes === 1;
  log.push({
    id: String(payload.entryId),
    base: payload.baseVersion as number,
    ok: written,
    sent,
  });
  if (!written) {
    const actual = db
      .prepare(
        "SELECT version FROM codex_entries WHERE id = ? AND project_id = ?",
      )
      .get(
        payload.entryId as SQLInputValue,
        payload.projectId as SQLInputValue,
      )?.version;
    return {
      ok: false,
      error: `Codex entry '${payload.entryId}' version conflict: expected ${payload.baseVersion} but database has ${actual}`,
    };
  }
  if (breakEntryReadAfterWrite) {
    breakEntryReadAfterWrite = false;
    brokenReadArmed = true;
  }
  // 同じ session の行。外の書込みの feed はこの行を運ばない（externalWriteFeedRead.ts の fetchExternalRows）。
  db.prepare(
    "INSERT INTO change_events(sequence, event_uid, project_id, session_id, domain, op_type, entity_type, entity_id, payload) VALUES (?, ?, ?, ?, 'codex', 'entry.update', 'codex_entry', ?, ?)",
  ).run(
    log.length,
    payload.eventUid as string,
    payload.projectId as string,
    payload.sessionId as string,
    payload.entryId as string,
    JSON.stringify(payload.canonicalPayload ?? sent),
  );
  if (failWriteResponseAfterCommit) {
    failWriteResponseAfterCommit = false;
    return { ok: false, error: "write response failed after commit (fixture)" };
  }
  return ok({
    entityId: payload.entryId,
    version: Number(payload.baseVersion) + 1,
    changeEventUid: payload.eventUid,
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  });
}

function seedEntry(values: {
  id: string;
  name: string;
  aliases?: string;
  readings?: string;
  version?: number;
}) {
  insert(codexEntries, {
    id: values.id,
    projectId,
    type: "character",
    name: values.name,
    content: "{}",
    summary: "",
    notes: "",
    aliases: values.aliases ?? "[]",
    excludedAliases: "[]",
    readings: values.readings ?? "{}",
    tagsCache: "[]",
    contextMode: "always",
    version: values.version ?? 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

// 「霧0」〜「霧(count-1)」。漢字を含むので AI の読み推定の対象になる。
function seedMany(count: number) {
  for (let i = 0; i < count; i++) {
    seedEntry({ id: `entry-${i}`, name: `霧${i}` });
  }
}

const row = (id: string) =>
  db
    .prepare(
      "SELECT name, summary, readings, version FROM codex_entries WHERE id = ?",
    )
    .get(id) as {
    name: string;
    summary: string;
    readings: string;
    version: number;
  };

const storeEntry = (id: string) =>
  useCodexStore.getState().entries.find((entry) => entry.id === id);

const answerAll = (
  entries: ReadonlyArray<{ id: string; surfaces: string[] }>,
) =>
  new Map(
    entries.map((entry) => [
      entry.id,
      entry.surfaces.map((surface) => ({ surface, yomi })),
    ]),
  );

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runBackfill() {
  render(<ReadingsBackfillSection />);
  await act(async () => {
    fireEvent.click(screen.getByTestId("readings-backfill-run"));
  });
}

// 101 件は既定の上限（100）で 2 塊に分かれる。1 塊目は成功し、2 塊目は実物の型で reject する。
async function runWithSecondChunkRejected() {
  inferReadingsMock
    .mockImplementationOnce(async (entries) => answerAll(entries))
    .mockRejectedValueOnce(new YomiNoValidResultError());
  await runBackfill();
  await waitFor(() => expect(toast.error).toHaveBeenCalled(), {
    timeout: 15000,
  });
}

beforeEach(async () => {
  db = new sqlite.DatabaseSync(":memory:");
  log = [];
  for (const table of [
    changeEvents,
    codexEntries,
    codexTypes,
    projects,
    projectSettings,
  ] as const) {
    db.exec(
      `CREATE TABLE ${getTableName(table)} (${Object.values(
        getTableColumns(table),
      )
        .map((col) => '"' + col.name + '"')
        .join(",")})`,
    );
  }
  insert(projects, {
    id: projectId,
    title: "Current work",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  insert(codexTypes, {
    id: "character",
    slug: "character",
    label: "character",
    color: "#444444",
    sortOrder: 0,
    projectId,
    createdAt: timestamp,
  });
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      emit: async () => {},
      listen: () => () => {},
      invoke: async (
        command: string,
        args?: {
          sql?: string;
          params?: SQLInputValue[];
          payload?: Record<string, unknown>;
        },
      ) => {
        if (command === "db_execute") {
          const sql = args?.sql ?? "";
          if (
            brokenReadArmed &&
            remainingReadFailures > 0 &&
            /^\s*select\b/i.test(sql) &&
            sql.includes("codex_entries")
          ) {
            remainingReadFailures -= 1;
            if (remainingReadFailures === 0) brokenReadArmed = false;
            injectedReadFailures += 1;
            throw new Error("read after write failed (fixture)");
          }
          try {
            const statement = db.prepare(args?.sql ?? "");
            const params = args?.params ?? [];
            if (statement.columns().length) {
              const rows = statement.all(...params);
              const hook = afterRead;
              if (
                hook &&
                (args?.sql ?? "").includes("codex_entries") &&
                params.includes(hook.id)
              ) {
                afterRead = null;
                hook.write();
              }
              return ok({ rows });
            }
            statement.run(...params);
          } catch (error) {
            if (!String(error).includes("no such table")) throw error;
          }
          return ok({ rows: [] });
        }
        if (
          [
            "codex_match_text",
            "editor_sticky_list",
            "extract_codex_candidates",
          ].includes(command)
        )
          return ok([]);
        if (command === "narrative_extraction_capture_workspace_binding")
          return ok({ authorityInstanceId: "readings-partial-fixture" });
        if (command === "timelapse_append_batch")
          return ok({ tailSequence: 0 });
        if (command === "get_global_settings")
          return ok({ recentWorkspaces: [] });
        if (command === "codex_update") return codexUpdate(args!.payload!);
        return ok();
      },
    },
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({ projectId });
  useWorkspaceStore.setState({
    activeWorkspacePath: workspacePath,
    workspaceOpenRevision: 1,
  });
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  useExternalWriteStore.getState().clear();
  useCodexStore.setState({ entries: [], selectedEntry: null });
  useSettingsStore.setState({ projectLanguage: "ja" });
  inferReadingsMock.mockReset();
  breakEntryReadAfterWrite = false;
  brokenReadArmed = false;
  remainingReadFailures = 0;
  injectedReadFailures = 0;
  failWriteResponseAfterCommit = false;
  vi.mocked(listYomiHiddenIds).mockReset();
  vi.mocked(listYomiHiddenIds).mockResolvedValue(new Set<string>());
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.warning).mockClear();
  await startExternalWriteFeed(projectId);
});

afterEach(() => {
  stopExternalWriteFeed();
  cleanup();
  db.close();
  Reflect.deleteProperty(window, "grimodex");
});

describe("読みの一括推定の保存と、版つきの保存（実の DB・実の store）", () => {
  it("対照：全部の塊が成功すると、画面の読みと DB の読みが一致する", async () => {
    seedMany(2);
    await useCodexStore.getState().loadEntries();
    inferReadingsMock.mockImplementation(async (entries) => answerAll(entries));

    await runBackfill();
    await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
      timeout: 15000,
    });

    expect(row("entry-0").readings).toBe(serializeReadings({ 霧0: [yomi] }));
    expect(storeEntry("entry-0")?.readings).toBe(row("entry-0").readings);
  });

  it("一部の塊の後に失敗しても、保存できた分を画面に映す", async () => {
    seedMany(101);
    await useCodexStore.getState().loadEntries();

    await runWithSecondChunkRejected();

    // 前提：1 塊目は DB に保存されている。
    expect(row("entry-0").readings).toBe(serializeReadings({ 霧0: [yomi] }));
    // 保存できた分を画面に映す。
    expect(storeEntry("entry-0")?.readings).toBe(row("entry-0").readings);
  });

  it("古い版の詳細欄からの読みの保存は、版の照合で拒まれる", async () => {
    seedMany(101);
    await useCodexStore.getState().loadEntries();
    await runWithSecondChunkRejected();

    // 詳細欄が保持している版（一括の前の 1）で、読みを 1 件直して保存する。
    const outcome = await useCodexStore
      .getState()
      .update(
        "entry-0",
        { readings: serializeReadings({ 霧0: ["きりあめ"] }) },
        { baseVersion: 1 },
      );

    expect(outcome).toMatchObject({ persisted: false });
    expect(log.at(-1)).toMatchObject({ id: "entry-0", base: 1, ok: false });
    expect(row("entry-0")).toMatchObject({
      readings: serializeReadings({ 霧0: [yomi] }),
      version: 2,
    });
  });

  it("古い版の詳細欄から名前・要約を保存しても拒まれ、DB は変わらない", async () => {
    seedMany(101);
    await useCodexStore.getState().loadEntries();
    await runWithSecondChunkRejected();

    const renamed = await useCodexStore
      .getState()
      .update("entry-0", { name: "霧雨" }, { baseVersion: 1 });
    const summarized = await useCodexStore
      .getState()
      .update("entry-0", { summary: "古い版からの要約" }, { baseVersion: 1 });

    expect(renamed).toMatchObject({ persisted: false });
    expect(summarized).toMatchObject({ persisted: false });
    expect(row("entry-0")).toMatchObject({
      name: "霧0",
      summary: "",
      version: 2,
    });
  });

  it("推定の保留中に作者が入れた読みを、一括の保存の後も保持する", async () => {
    seedEntry({ id: "entry-0", name: "霧雨", aliases: '["雨"]' });
    await useCodexStore.getState().loadEntries();
    const pending = deferred<Awaited<ReturnType<typeof inferReadings>>>();
    inferReadingsMock.mockImplementationOnce(() => pending.promise);

    await runBackfill();
    await waitFor(() => expect(inferReadingsMock).toHaveBeenCalledTimes(1));
    // 推定の結果を待つ間に、作者が「雨」の読みを入れる（版 1 から版 2 へ）。
    const authored = await useCodexStore
      .getState()
      .update(
        "entry-0",
        { readings: serializeReadings({ 雨: ["あめ"] }) },
        { baseVersion: 1 },
      );
    expect(authored).toMatchObject({ persisted: true });

    pending.resolve(new Map([["entry-0", [{ surface: "霧雨", yomi }]]]));
    await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
      timeout: 15000,
    });

    // 一括の保存は、読み直した版（作者の書込み後の 2）を渡すので、版の照合で止まらない。
    expect(log.at(-1)).toMatchObject({ id: "entry-0", base: 2, ok: true });
    // 作者の読みも推定の読みも残る。
    expect({ ...parseReadings(row("entry-0").readings) }).toEqual({
      霧雨: [yomi],
      雨: ["あめ"],
    });
  });

  it("読み直しと保存の間に作者が書いた項目は、版の照合で拒まれ、保存できなかった件数に数える", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    seedEntry({ id: "entry-1", name: "霧1" });
    await useCodexStore.getState().loadEntries();
    inferReadingsMock.mockImplementationOnce(async (entries) =>
      answerAll(entries),
    );
    // 読み直し（版 1）の後、保存の前に作者が「雨0」の読みを入れる（版は 2 へ）。
    afterRead = {
      id: "entry-0",
      write: () => {
        db.prepare(
          "UPDATE codex_entries SET readings = ?, version = version + 1 WHERE id = ?",
        ).run(serializeReadings({ 雨0: ["あめ"] }), "entry-0");
      },
    };

    await runBackfill();
    await waitFor(() => expect(toast.warning).toHaveBeenCalled(), {
      timeout: 15000,
    });

    // 版 1 で送った保存は拒まれ、作者の読みだけが残る（版は 2 のまま）。
    expect(log.find((entry) => entry.id === "entry-0")).toMatchObject({
      base: 1,
      ok: false,
    });
    expect(row("entry-0")).toMatchObject({
      readings: serializeReadings({ 雨0: ["あめ"] }),
      version: 2,
    });
    // 保存できた 1 件と、版の不一致で保存できなかった 1 件を、それぞれ数える。
    expect(toast.warning).toHaveBeenCalledWith(
      `codex.readings.backfillPartial ${JSON.stringify({ count: 1, failed: 1 })}`,
    );
    expect(toast.success).not.toHaveBeenCalled();
    // 保存できた分も、飛ばした項目も、画面は DB と一致する。
    expect(storeEntry("entry-1")?.readings).toBe(row("entry-1").readings);
    expect(storeEntry("entry-0")?.readings).toBe(row("entry-0").readings);
  });

  it("読んだ後に AI へ秘匿された項目は書かず、ほかの項目は書く", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    seedEntry({ id: "entry-1", name: "霧1" });
    await useCodexStore.getState().loadEntries();
    inferReadingsMock.mockImplementationOnce(async (entries) =>
      answerAll(entries),
    );
    // 送信前の判定（2 件まとめて）では隠れていない。保存の直前の 1 件ずつの判定では隠れている。
    vi.mocked(listYomiHiddenIds).mockImplementation(async (ids) =>
      ids.length === 1 && ids[0] === "entry-0"
        ? new Set<string>(["entry-0"])
        : new Set<string>(),
    );

    await runBackfill();
    await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
      timeout: 15000,
    });

    expect(log.map((entry) => entry.id)).toEqual(["entry-1"]);
    expect(row("entry-0").readings).toBe(serializeReadings({}));
    expect(row("entry-1").readings).toBe(serializeReadings({ 霧1: [yomi] }));
    expect(toast.success).toHaveBeenCalledWith(
      `codex.readings.backfillDone ${JSON.stringify({ count: 1 })}`,
    );
  });

  it("読んだ時点の名前・別名に無い表記には、AI の読みを足さない", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    // 推定が名前に無い表記（霧x）を返しても、その表記には読みを付けない。
    inferReadingsMock.mockImplementationOnce(
      async () =>
        new Map([
          [
            "entry-0",
            [
              { surface: "霧0", yomi },
              { surface: "霧x", yomi },
            ],
          ],
        ]),
    );

    await runBackfill();
    await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
      timeout: 15000,
    });

    expect(parseReadings(row("entry-0").readings)).toEqual({ 霧0: [yomi] });
    expect(toast.success).toHaveBeenCalledWith(
      `codex.readings.backfillDone ${JSON.stringify({ count: 1 })}`,
    );
  });

  it("対照：一括の前に入れた読みを、一括の保存の後も保持する", async () => {
    seedEntry({
      id: "entry-0",
      name: "霧雨",
      aliases: '["雨"]',
      readings: serializeReadings({ 雨: ["あめ"] }),
    });
    await useCodexStore.getState().loadEntries();
    inferReadingsMock.mockImplementation(async (entries) => answerAll(entries));

    await runBackfill();
    await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
      timeout: 15000,
    });

    expect({ ...parseReadings(row("entry-0").readings) }).toEqual({
      霧雨: [yomi],
      雨: ["あめ"],
    });
  });

  it("書いた後、開いている詳細欄は書いた版の知らせを受け、そのとき表示の行は書いた版と読みを持つ", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    useCodexStore.setState({ selectedEntry: storeEntry("entry-0") ?? null });
    const key = { kind: "codex" as const, id: "entry-0", phaseId: null };
    const instanceId = createEditorInstanceId("codex-mini");
    const seen: unknown[] = [];
    const handler = (
      binding: { loadedVersion: number },
      _content: unknown,
      _context: unknown,
      bodylessFrom: number | undefined,
      comparedVersion: number | undefined,
    ) => {
      const shown = useCodexStore.getState().selectedEntry;
      seen.push({
        loadedVersion: binding.loadedVersion,
        bodylessFrom,
        comparedVersion,
        shownVersion: shown?.version,
        shownReadings: shown?.readings,
      });
    };
    registerPersistedBindingHandler(key, instanceId, handler);
    try {
      inferReadingsMock.mockImplementation(async (entries) =>
        answerAll(entries),
      );
      await runBackfill();
      await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
        timeout: 15000,
      });
    } finally {
      unregisterPersistedBindingHandler(key, instanceId, handler);
    }

    // 詳細欄は、版 1 の時に版 2 の知らせを受ける。そのとき表示の行は版 2 で、書いた読みを持つ。
    expect(seen).toEqual([
      {
        loadedVersion: 2,
        bodylessFrom: 1,
        comparedVersion: 1,
        shownVersion: 2,
        shownReadings: expect.stringContaining(yomi),
      },
    ]);
  });

  it("codex_update 内の読み直し再試行で一度の失敗を吸収する", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    breakEntryReadAfterWrite = true;
    remainingReadFailures = 1;
    inferReadingsMock.mockImplementation(async (entries) => answerAll(entries));

    await runBackfill();
    await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
      timeout: 15000,
    });

    // 書込みは済んだ後に、その読み直しだけが一度失敗している（試験の口）。
    expect(injectedReadFailures).toBe(1);
    expect(parseReadings(row("entry-0").readings)).toEqual({ 霧0: [yomi] });
    expect(toast.success).toHaveBeenCalledWith(
      `codex.readings.backfillDone ${JSON.stringify({ count: 1 })}`,
    );
    // api.ts の projectCodexEntryUpdate 内の再試行で確定行を取得できる。
    expect(storeEntry("entry-0")?.readings).toBe(row("entry-0").readings);
    expect(storeEntry("entry-0")?.version).toBe(row("entry-0").version);
  });

  it("一覧の再読込が3回失敗しても、書込み応答の行を画面に反映して版を知らせる", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    useCodexStore.setState({ selectedEntry: storeEntry("entry-0") ?? null });
    const key = { kind: "codex" as const, id: "entry-0", phaseId: null };
    const instanceId = createEditorInstanceId("codex-mini");
    const seen: unknown[] = [];
    const loadEntries = useCodexStore.getState().loadEntries;
    let failedReloads = 3;
    const handler = (
      binding: { loadedVersion: number },
      _content: unknown,
      _context: unknown,
      bodylessFrom: number | undefined,
      comparedVersion: number | undefined,
    ) => {
      seen.push({
        loadedVersion: binding.loadedVersion,
        bodylessFrom,
        comparedVersion,
        shownVersion: useCodexStore.getState().selectedEntry?.version,
      });
    };
    registerPersistedBindingHandler(key, instanceId, handler);
    try {
      breakEntryReadAfterWrite = true;
      remainingReadFailures = 1;
      useCodexStore.setState({
        loadEntries: (options) => {
          if (options?.afterWrite && failedReloads > 0) {
            failedReloads -= 1;
            return Promise.reject(new Error("list reload failed (fixture)"));
          }
          return loadEntries(options);
        },
      });
      inferReadingsMock.mockImplementation(async (entries) =>
        answerAll(entries),
      );

      await runBackfill();
      await waitFor(() => expect(failedReloads).toBe(0), {
        timeout: 15000,
      });
      await waitFor(() => expect(toast.success).toHaveBeenCalled(), {
        timeout: 15000,
      });

      expect(injectedReadFailures).toBe(1);
      expect(parseReadings(row("entry-0").readings)).toEqual({ 霧0: [yomi] });
      expect(useCodexStore.getState().selectedEntry?.version).toBe(2);
      expect(useCodexStore.getState().selectedEntry?.readings).toBe(
        row("entry-0").readings,
      );
      expect(seen).toEqual([
        {
          loadedVersion: 2,
          bodylessFrom: 1,
          comparedVersion: 1,
          shownVersion: 2,
        },
      ]);
    } finally {
      useCodexStore.setState({ loadEntries });
      unregisterPersistedBindingHandler(key, instanceId, handler);
    }
  }, 30000);

  it("確認の読みが失敗した後、2回目の再読込で同期し、印が消えて通常の文言に戻る", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    useCodexStore.setState({ selectedEntry: storeEntry("entry-0") ?? null });
    breakEntryReadAfterWrite = true;
    remainingReadFailures = 7;
    failWriteResponseAfterCommit = true;
    inferReadingsMock.mockImplementation(async (entries) => answerAll(entries));

    await runBackfill();
    await waitFor(() => expect(injectedReadFailures).toBe(7), {
      timeout: 15000,
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalled(), {
      timeout: 15000,
    });
    expect(toast.error).toHaveBeenCalledWith("codex.readings.backfillFailed");
    expect(storeEntry("entry-0")?.version).toBe(1);
    expect(screen.getByTestId("readings-backfill-run").textContent).toContain(
      "codex.readings.backfillReload",
    );
    const updatesBeforeReload = log.length;
    const inferenceCallsBeforeReload = inferReadingsMock.mock.calls.length;

    fireEvent.click(screen.getByTestId("readings-backfill-run"));
    await waitFor(() =>
      expect(screen.getByTestId("readings-backfill-run").textContent).toContain(
        "codex.readings.backfillRun",
      ),
    );

    expect(storeEntry("entry-0")?.readings).toBe(row("entry-0").readings);
    expect(storeEntry("entry-0")?.version).toBe(row("entry-0").version);
    expect(log).toHaveLength(updatesBeforeReload);
    expect(inferReadingsMock).toHaveBeenCalledTimes(inferenceCallsBeforeReload);
  });

  it("書込み後の読み直しが2回失敗しても、保存値と画面の revision は一致する", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    breakEntryReadAfterWrite = true;
    remainingReadFailures = 2;
    failWriteResponseAfterCommit = true;
    inferReadingsMock.mockImplementation(async (entries) => answerAll(entries));

    await runBackfill();
    await waitFor(() => expect(injectedReadFailures).toBe(2), {
      timeout: 15000,
    });

    expect(storeEntry("entry-0")?.version).toBe(row("entry-0").version);
    expect(storeEntry("entry-0")?.readings).toBe(row("entry-0").readings);
    expect(parseReadings(row("entry-0").readings)).toEqual({ 霧0: [yomi] });
  });

  it("一つも書けず、版の不一致だけだった時は、件数を入れない元の失敗の文を出す", async () => {
    seedEntry({ id: "entry-0", name: "霧0" });
    await useCodexStore.getState().loadEntries();
    inferReadingsMock.mockImplementation(async (entries) => answerAll(entries));
    // 読み直し（版 1）の後、保存の前に作者が別の読みを入れる（版は 2 へ）。
    afterRead = {
      id: "entry-0",
      write: () => {
        db.prepare(
          "UPDATE codex_entries SET readings = ?, version = version + 1 WHERE id = ?",
        ).run(serializeReadings({ 雨0: ["あめ"] }), "entry-0");
      },
    };

    await runBackfill();
    await waitFor(() => expect(toast.error).toHaveBeenCalled(), {
      timeout: 15000,
    });

    expect(toast.error).toHaveBeenCalledWith("codex.readings.backfillFailed");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
