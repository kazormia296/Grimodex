import { beforeAll, describe, expect, it, vi } from "vitest";
import type { BindParams } from "sql.js";

const sqliteHarness = vi.hoisted(
  () =>
    ({
      seedSession: undefined,
      reopen: undefined,
    }) as {
      seedSession?: (sessionId: string) => void;
      reopen?: () => void;
    },
);

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
}));

vi.mock("@/features/timelapse/captureChat", () => ({
  recordChatMessageAdd: vi.fn(),
  recordChatMessageDelete: vi.fn(),
  recordChatMessagesDeleteFrom: vi.fn(),
}));

vi.mock("@/db/client", async () => {
  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const schema = await import("@/db/schema");
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore -- sql.js/dist/sql-asm.js has no dedicated declarations.
  const initSqlJs = (await import("sql.js/dist/sql-asm.js")).default;
  const SQL = await initSqlJs();
  let sqldb = new SQL.Database();
  sqldb.run(`
    CREATE TABLE chat_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      node_id TEXT,
      codex_anchor_id TEXT,
      snippet_anchor_id TEXT,
      title TEXT NOT NULL DEFAULT 'New session',
      title_manual INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL DEFAULT 'test-model',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE chat_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      model TEXT,
      tokens_in INTEGER,
      tokens_out INTEGER,
      duration_ms INTEGER,
      metadata TEXT,
      is_starred INTEGER NOT NULL DEFAULT 0,
      is_summarized INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_chat_messages_session
      ON chat_messages(session_id, created_at);
    CREATE TABLE chat_summaries (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      summary TEXT NOT NULL,
      token_count INTEGER,
      generation INTEGER NOT NULL DEFAULT 1,
      source_msg_count INTEGER NOT NULL DEFAULT 0,
      last_msg_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE chat_summary_messages (
      summary_id TEXT NOT NULL REFERENCES chat_summaries(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      PRIMARY KEY (summary_id, message_id)
    );
  `);

  sqliteHarness.seedSession = (sessionId) => {
    sqldb.run(
      `INSERT INTO chat_sessions
        (id, project_id, title, created_at, updated_at)
       VALUES (?, 'project-1', 'Session', ?, ?)`,
      [
        sessionId,
        "2026-07-30T00:00:00.000Z",
        "2026-07-30T00:00:00.000Z",
      ] as BindParams,
    );
  };
  sqliteHarness.reopen = () => {
    const bytes = sqldb.export();
    sqldb.close();
    sqldb = new SQL.Database(bytes);
  };

  const db = drizzle<typeof schema>(
    async (sql, params, method) => {
      const statement = sqldb.prepare(sql);
      statement.bind(params as BindParams);
      const rows: unknown[][] = [];
      while (statement.step()) rows.push(statement.get());
      statement.free();
      return { rows: method === "get" ? (rows[0] ?? []) : rows };
    },
    { schema },
  );
  return { db };
});

import { addMessage, addSummary, listMessages, listSummaries } from "./chatApi";
import { visibleChatRows } from "./chatMessageRows";

describe("Chat message retry persistence with real SQLite", () => {
  beforeAll(() => {
    sqliteHarness.seedSession?.("session-order");
  });

  it("要約は、時計が戻っても世代の順に読む", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    for (const [generation, now] of [
      [1, "2026-07-30T00:00:02.000Z"],
      [2, "2026-07-30T00:00:01.000Z"],
      [3, "2026-07-30T00:00:00.000Z"],
    ] as const) {
      vi.setSystemTime(new Date(now));
      await addSummary("session-order", `要約 ${generation}`, ["source"], {
        generation,
      });
    }
    const summaries = await listSummaries("session-order");
    expect(summaries.map(({ summary }) => summary)).toEqual([
      "要約 1",
      "要約 2",
      "要約 3",
    ]);
  });

  it("reopens with the original turn order after a delayed older insert", async () => {
    await addMessage("session-order", "user", "question 1", {
      id: "user-1",
      createdAt: "2026-07-30T00:00:00.000Z",
      recordTimelapse: false,
    });
    // Reproduce the durable order that existed before the send gate: a later
    // turn reaches SQLite while the older assistant insert is unavailable.
    await addMessage("session-order", "user", "question 2", {
      id: "user-2",
      createdAt: "2026-07-30T00:00:00.002Z",
      recordTimelapse: false,
    });
    await addMessage("session-order", "assistant", "answer 2", {
      id: "assistant-2",
      createdAt: "2026-07-30T00:00:00.003Z",
      recordTimelapse: false,
    });
    await addMessage("session-order", "assistant", "answer 1", {
      id: "assistant-1",
      createdAt: "2026-07-30T00:00:00.001Z",
      recordTimelapse: false,
    });

    sqliteHarness.reopen?.();

    await expect(listMessages("session-order")).resolves.toMatchObject([
      { id: "user-1", role: "user", content: "question 1" },
      { id: "assistant-1", role: "assistant", content: "answer 1" },
      { id: "user-2", role: "user", content: "question 2" },
      { id: "assistant-2", role: "assistant", content: "answer 2" },
    ]);
  });

  it("本文なしの書込み行を再試行し、開き直しても前の返事と一行ずつ表示する", async () => {
    const sessionId = "session-stopped-write";
    sqliteHarness.seedSession!(sessionId);
    await addMessage(sessionId, "assistant", "前の返事", {
      id: "previous",
      createdAt: "2026-07-30T00:00:00.000Z",
      recordTimelapse: false,
    });
    const metadata = JSON.stringify({
      stopped: true,
      tool_calls: [
        {
          name: "update_event",
          params: { title: "変更" },
          resultSummary: "成功",
          tokensUsed: 5,
        },
      ],
    });
    const options = {
      id: "stopped-write",
      metadata,
      createdAt: "2026-07-30T00:00:00.001Z",
      recordTimelapse: false,
    };
    await addMessage(sessionId, "assistant", "", options);
    await addMessage(sessionId, "assistant", "", options);
    sqliteHarness.reopen!();
    const rows = await listMessages(sessionId);
    expect(rows).toMatchObject([
      { id: "previous", content: "前の返事" },
      { id: options.id, role: "assistant", content: "", metadata },
    ]);
    expect(visibleChatRows(rows, false)).toEqual(rows);
  });

  it("本文のない承認満了行を再試行しても重複せず、再読込後に一覧に残る", async () => {
    const sessionId = "session-approval-timeout";
    sqliteHarness.seedSession!(sessionId);
    const metadata = JSON.stringify({
      stopped: true,
      stop_reason: "approval_timeout",
    });
    const options = {
      id: "assistant-timeout",
      metadata,
      createdAt: "2026-07-30T00:00:00.001Z",
      recordTimelapse: false,
    };
    await addMessage(sessionId, "assistant", "", options);
    await addMessage(sessionId, "assistant", "", options);

    sqliteHarness.reopen!();

    expect(visibleChatRows(await listMessages(sessionId), false)).toMatchObject(
      [{ id: options.id, role: "assistant", content: "", metadata }],
    );
  });
});
