import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listSessionsWithStats } from "./chatHistoryApi";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("./chatTypedWrites", () => ({}));

let sqlite: DatabaseSync;

beforeEach(() => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, project_id, node_id,
      codex_anchor_id, snippet_anchor_id, title, title_manual, model,
      created_at, updated_at);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, session_id, role,
      content, created_at);
    CREATE INDEX idx_chat_messages_session
      ON chat_messages(session_id, created_at);
    CREATE TABLE codex_entries (source_chat_message_id);
    CREATE TABLE snippets (source_chat_message_id);
  `);
  // Drizzle と集計は実物。IPC の先の SQLite だけをメモリ上に置く。
  invoke.mockImplementation(
    async (
      command: string,
      { sql, params }: { sql: string; params: SQLInputValue[] },
    ) => {
      expect(command).toBe("db_execute");
      return { rows: sqlite.prepare(sql).all(...params) };
    },
  );
});

afterEach(() => {
  invoke.mockReset();
  sqlite.close();
});

/** 1 から count までの連番を作る CTE。 */
const sequence = (count: number) =>
  `WITH RECURSIVE seq(n) AS (
     VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < ${count}
   )`;

describe("作品の会話履歴の件数", () => {
  it.each([32_766, 32_767])("発言が %i 件でも集計できる", async (count) => {
    sqlite.exec(`
      INSERT INTO chat_sessions (id, project_id, updated_at)
        VALUES ('s0', 'p', '2'), ('s1', 'p', '1');
      ${sequence(count)}
      INSERT INTO chat_messages
        SELECT 'm' || n, 's' || (n % 2), 'user', 'x' || n,
          printf('%06d', n) FROM seq;
      INSERT INTO codex_entries VALUES ('m1'), ('m${count}'), ('m${count}');
      INSERT INTO snippets VALUES ('m2'), ('m${count - 1}');
    `);

    const sessions = await listSessionsWithStats("p");

    const odd = Math.ceil(count / 2);
    const even = Math.floor(count / 2);
    const codex = count % 2 === 1 ? [0, 3] : [2, 1];
    const snippet = count % 2 === 1 ? [2, 0] : [1, 1];
    expect(sessions).toMatchObject([
      {
        id: "s0",
        msgCount: even,
        codexCount: codex[0],
        snippetCount: snippet[0],
        firstUserMessage: "x2",
      },
      {
        id: "s1",
        msgCount: odd,
        codexCount: codex[1],
        snippetCount: snippet[1],
        firstUserMessage: "x1",
      },
    ]);
  });

  it("会話が 32,767 件でも読み込める", async () => {
    sqlite.exec(`
      ${sequence(32_767)}
      INSERT INTO chat_sessions (id, project_id, updated_at)
        SELECT 's' || n, 'p', printf('%06d', n) FROM seq;
      INSERT INTO chat_messages VALUES
        ('a', 's1', 'user', '最初の会話', '1'),
        ('b', 's32767', 'user', '最後の会話', '1');
    `);

    const sessions = await listSessionsWithStats("p");

    expect(sessions).toHaveLength(32_767);
    expect(sessions[0]).toMatchObject({
      id: "s32767",
      msgCount: 1,
      firstUserMessage: "最後の会話",
    });
    expect(sessions.at(-1)).toMatchObject({
      id: "s1",
      msgCount: 1,
      firstUserMessage: "最初の会話",
    });
  });
});
