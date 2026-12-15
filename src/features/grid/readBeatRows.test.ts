import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { readBeatRows } from "./readBeatRows";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke: execute }));

let sqlite: DatabaseSync;

beforeEach(() => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE tree_nodes (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, node_type TEXT,
      archived_at TEXT, source_uri TEXT, version INTEGER, unplaced_beats_doc TEXT, content TEXT
    );
    INSERT INTO tree_nodes VALUES ('s', 'p', 'chapter', 'scene', NULL, NULL, 7, '[]', '{}');
  `);
  execute
    .mockReset()
    .mockImplementation(
      async (
        command,
        { sql, params }: { sql: string; params: SQLInputValue[] },
      ) => {
        expect(command).toBe("db_execute");
        return { rows: sqlite.prepare(sql).all(...params) };
      },
    );
});

afterEach(() => sqlite.close());

describe("readBeatRows", () => {
  it.each([
    [0, []],
    [1, [1]],
    [500, [500]],
    [501, [500, 1]],
    [1001, [500, 500, 1]],
  ] as const)("%i 件を最大 500 ID ずつ読む", async (count, sizes) => {
    const ids = Array.from({ length: count }, (_, i) => `s${i}`);
    const rows = await readBeatRows(ids);
    const batches = execute.mock.calls.map(([, { params }]) => params);
    expect(batches.map((batch) => batch.length)).toEqual(sizes);
    expect(batches.flat()).toEqual(ids);
    expect(rows.size).toBe(0);
  });

  it("分割前に重複を除き、最初と最後の組の行を両方返す", async () => {
    sqlite.exec(
      `INSERT INTO tree_nodes VALUES ('t', 'q', NULL, 'scene', NULL, NULL, 9, '[]', '')`,
    );
    const others = Array.from({ length: 499 }, (_, i) => `other${i}`);
    const rows = await readBeatRows(["s", ...others, "s", "t", "t"]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0][1].params).toEqual(["s", ...others]);
    expect(execute.mock.calls[1][1].params).toEqual(["t"]);
    expect(rows.get("s")?.version).toBe(7);
    expect(rows.get("t")?.version).toBe(9);
  });

  it("一覧は本文を引かず、欠落・不明・空と、場面外・退避・ファイル扱いを区別する", async () => {
    sqlite.exec(`
      INSERT INTO tree_nodes VALUES
        ('bad', 'p', NULL, 'scene', NULL, NULL, 8, '[', '{}'),
        ('object', 'p', NULL, 'scene', NULL, NULL, 9, '{}', '{}'),
        ('mixed', 'p', NULL, 'scene', NULL, NULL, 10, '[{},null]', '{}'),
        ('note', 'q', NULL, 'note', NULL, 'external-root://r/.mount', 11, '[]', '{}'),
        ('file', 'q', 'folder', 'scene', 'time', 'external-root://r/f.md', 12, '[{"id":"b","extra":1}]', '{}');
    `);
    const rows = await readBeatRows([
      "missing",
      "bad",
      "object",
      "mixed",
      "s",
      "note",
      "file",
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    const result = await execute.mock.results[0].value;
    expect(result.rows[0]).not.toHaveProperty("content");
    expect(rows.get("missing")).toBeUndefined();
    for (const id of ["bad", "object", "mixed"]) {
      expect(rows.get(id)?.beats).toBeNull();
    }
    expect(rows.get("s")?.beats).toEqual([]);
    expect(rows.get("note")).toMatchObject({
      nodeType: "note",
      parentId: null,
      archivedAt: null,
      fileBacked: false,
    });
    expect(rows.get("file")).toStrictEqual({
      id: "file",
      projectId: "q",
      parentId: "folder",
      nodeType: "scene",
      archivedAt: "time",
      fileBacked: true,
      version: 12,
      beats: [{ id: "b", extra: 1 }],
    });
  });

  it("保存の決着を待ち、本文照合時も配列と版を同じ 1 文で読む", async () => {
    let finish!: () => void;
    const writing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    trackSceneContentWrite("s", writing);
    const reading = readBeatRows(["other", "s"], { includeContent: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(execute).not.toHaveBeenCalled();
    sqlite.exec(`UPDATE tree_nodes SET version = 8, content = '{"type":"doc"}',
      unplaced_beats_doc = '[{"id":"new"}]' WHERE id = 's'`);
    finish();
    expect((await reading).get("s")).toStrictEqual({
      id: "s",
      projectId: "p",
      parentId: "chapter",
      nodeType: "scene",
      archivedAt: null,
      fileBacked: false,
      version: 8,
      beats: [{ id: "new" }],
      content: '{"type":"doc"}',
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
