import { invoke } from "@/lib/tauri";
import { toFtsMatchQuery } from "@/lib/fts";
import { db } from "@/db/client";
import {
  chatSessions,
  chatMessages,
  codexEntries,
  snippets,
} from "@/db/schema";
import { and, eq, desc, inArray } from "drizzle-orm";
import { invokeTypedWriter, sessionWriteScope } from "./chatTypedWrites";

export interface SessionExtractions {
  codex: Array<{ id: string; name: string; type: string }>;
  snippets: Array<{ id: string; title: string }>;
}
import type { ChatSession, MessageRole } from "./chatTypes";

export interface SessionWithStats extends ChatSession {
  msgCount: number;
  codexCount: number;
  snippetCount: number;
  firstUserMessage: string | null;
}

export interface MessageSearchHit {
  msgId: string;
  sessionId: string;
  sessionTitle: string;
  nodeId: string | null;
  codexAnchorId: string | null;
  snippetAnchorId: string | null;
  role: MessageRole;
  content: string;
  highlightedContent: string;
  createdAt: string;
  sessionUpdatedAt: string;
}

function toSession(row: typeof chatSessions.$inferSelect): ChatSession {
  return {
    id: row.id,
    projectId: row.projectId,
    nodeId: row.nodeId,
    codexAnchorId: row.codexAnchorId,
    snippetAnchorId: row.snippetAnchorId,
    title: row.title,
    titleManual: row.titleManual,
    model: row.model,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * The user's rename (CW 7): Native writes only title, title_manual = 1 and
 * updated_at of the session (DR-DA2B-R2). An unknown id writes nothing, as the
 * legacy UPDATE matched nothing.
 */
export async function updateSessionTitle(
  id: string,
  title: string,
): Promise<void> {
  const scope = await sessionWriteScope(id);
  if (scope)
    await invokeTypedWriter("chat_session_rename", {
      payload: { ...scope, title },
    });
}

/** The generated title is an AI feature (D): the generic statement stays. */
export async function updateSessionTitleIfAutomatic(
  id: string,
  title: string,
): Promise<boolean> {
  const updated = await db
    .update(chatSessions)
    .set({ title, updatedAt: new Date().toISOString() })
    .where(and(eq(chatSessions.id, id), eq(chatSessions.titleManual, 0)))
    .returning({ id: chatSessions.id });
  return updated.length > 0;
}

/** SQLite の束縛変数の上限（32,766）より小さくする。 */
const ID_BATCH_SIZE = 10_000;

/** `IN` に渡す ID を分けて読み、結果をつなぐ。 */
async function readByIdBatches<T>(
  ids: string[],
  read: (batch: string[]) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; from < ids.length; from += ID_BATCH_SIZE) {
    for (const row of await read(ids.slice(from, from + ID_BATCH_SIZE))) {
      rows.push(row);
    }
  }
  return rows;
}

/**
 * List all sessions for a project with aggregated stats:
 * message count, codex extraction count, snippet extraction count,
 * and the first user message preview.
 */
export async function listSessionsWithStats(
  projectId: string,
): Promise<SessionWithStats[]> {
  const sessionRows = await db
    .select()
    .from(chatSessions)
    .where(eq(chatSessions.projectId, projectId))
    .orderBy(desc(chatSessions.updatedAt));

  if (sessionRows.length === 0) return [];

  const sessionIds = sessionRows.map((s) => s.id);

  // 1 つの会話の発言は同じ回で読むので、会話の中の createdAt 順は保たれる。
  const msgs = await readByIdBatches(sessionIds, (batch) =>
    db
      .select({
        id: chatMessages.id,
        sessionId: chatMessages.sessionId,
        role: chatMessages.role,
        content: chatMessages.content,
        createdAt: chatMessages.createdAt,
      })
      .from(chatMessages)
      .where(inArray(chatMessages.sessionId, batch))
      .orderBy(chatMessages.createdAt),
  );

  const msgIds = msgs.map((m) => m.id);

  // Fetch codex extraction counts
  const codexRows = await readByIdBatches(msgIds, (batch) =>
    db
      .select({ sourceChatMessageId: codexEntries.sourceChatMessageId })
      .from(codexEntries)
      .where(inArray(codexEntries.sourceChatMessageId, batch)),
  );

  // Fetch snippet extraction counts
  const snippetRows = await readByIdBatches(msgIds, (batch) =>
    db
      .select({ sourceChatMessageId: snippets.sourceChatMessageId })
      .from(snippets)
      .where(inArray(snippets.sourceChatMessageId, batch)),
  );

  // Aggregate per session
  const msgsBySession: Record<string, typeof msgs> = {};
  for (const msg of msgs) {
    if (!msgsBySession[msg.sessionId]) msgsBySession[msg.sessionId] = [];
    msgsBySession[msg.sessionId].push(msg);
  }

  const codexByMsg: Record<string, number> = {};
  for (const ce of codexRows) {
    if (ce.sourceChatMessageId) {
      codexByMsg[ce.sourceChatMessageId] =
        (codexByMsg[ce.sourceChatMessageId] ?? 0) + 1;
    }
  }

  const snippetByMsg: Record<string, number> = {};
  for (const sn of snippetRows) {
    if (sn.sourceChatMessageId) {
      snippetByMsg[sn.sourceChatMessageId] =
        (snippetByMsg[sn.sourceChatMessageId] ?? 0) + 1;
    }
  }

  return sessionRows.map((s) => {
    const sessionMsgs = msgsBySession[s.id] ?? [];
    const nonSystemMsgs = sessionMsgs.filter((m) => m.role !== "system");
    const firstUserMsg = sessionMsgs.find((m) => m.role === "user");

    let codexCount = 0;
    let snippetCount = 0;
    for (const msg of sessionMsgs) {
      codexCount += codexByMsg[msg.id] ?? 0;
      snippetCount += snippetByMsg[msg.id] ?? 0;
    }

    return {
      ...toSession(s),
      msgCount: nonSystemMsgs.length,
      codexCount,
      snippetCount,
      firstUserMessage: firstUserMsg
        ? firstUserMsg.content.slice(0, 100)
        : null,
    };
  });
}

/**
 * List codex entries and snippets extracted from a specific chat session.
 */
export async function listExtractionsBySession(
  sessionId: string,
): Promise<SessionExtractions> {
  const msgs = await db
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId));

  if (msgs.length === 0) return { codex: [], snippets: [] };

  const msgIds = msgs.map((m) => m.id);

  const codex = await db
    .select({
      id: codexEntries.id,
      name: codexEntries.name,
      type: codexEntries.type,
    })
    .from(codexEntries)
    .where(inArray(codexEntries.sourceChatMessageId, msgIds));

  const snips = await db
    .select({ id: snippets.id, title: snippets.title })
    .from(snippets)
    .where(inArray(snippets.sourceChatMessageId, msgIds));

  return { codex, snippets: snips };
}

/**
 * Full-text search over chat messages using the FTS5 virtual table.
 * Returns message hits with surrounding context and session metadata.
 */
export async function searchChatMessages(
  projectId: string,
  query: string,
): Promise<MessageSearchHit[]> {
  if (!query.trim()) return [];

  // 生クエリを安全な FTS5 MATCH 式へ（`,` 等で syntax error にしない）。
  // 一致可能なトークンが無ければ空を返す。
  const matchQuery = toFtsMatchQuery(query);
  if (!matchQuery) return [];

  interface RawRow {
    msg_id: string;
    session_id: string;
    session_title: string;
    node_id: string | null;
    codex_anchor_id: string | null;
    snippet_anchor_id: string | null;
    role: string;
    content: string;
    highlighted_content: string;
    created_at: string;
    session_updated_at: string;
  }

  const rows = await invoke<RawRow[]>("fts_search", {
    projectId,
    query,
    scope: "chat_history",
    limit: 50,
  });

  return rows.map((row) => ({
    msgId: row.msg_id,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    nodeId: row.node_id,
    codexAnchorId: row.codex_anchor_id,
    snippetAnchorId: row.snippet_anchor_id,
    role: row.role as MessageRole,
    content: row.content,
    highlightedContent: row.highlighted_content,
    createdAt: row.created_at,
    sessionUpdatedAt: row.session_updated_at,
  }));
}
