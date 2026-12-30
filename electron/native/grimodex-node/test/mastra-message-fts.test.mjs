import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const { Backend } = createRequire(import.meta.url)("../grimodex-node.node");
const indexes = ["chat_messages_fts", "chat_messages_fts_en"];

for (const [language, original, revised] of [
  ["ja", "水晶玉", "瑠璃色"],
  ["en", "quartz", "jasper"],
]) {
  test(`Mastra keeps both FTS indexes in sync with typed message writes (${language})`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "grimodex-mastra-message-fts-"));
    const workspace = join(root, "workspace");
    const backend = new Backend(join(root, "app-data"));
    const close = async () => {
      const receipt = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      assert.equal(receipt.status, "closed");
    };
    t.after(async () => {
      try {
        await close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    const projectId = "fts-project";
    const sessionId = "fts-session";
    const messageId = "fts-message";
    const createdAt = "2026-11-30T00:00:00.000Z";
    await backend.openWorkspace(workspace);
    await backend.projectCreate({
      projectId,
      title: "FTS fixture",
      language,
      requestId: "create-fts-project",
      sessionId: "fixture",
      eventUid: "fts-create-event",
      origin: "human",
      createdAt,
      updatedAt: createdAt,
    });
    await backend.memoryResourceWrite({
      operation: "save",
      id: "fts-resource",
      projectId,
    });
    await backend.dbExecute(
      "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, 'FTS fixture')",
      [sessionId, projectId],
      "run",
    );
    await backend.dbExecute(
      "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)",
      [messageId, sessionId, original, createdAt],
      "run",
    );

    const rows = async (sql, args) =>
      JSON.parse(await backend.dbExecute(sql, args, "all")).rows;
    const message = () =>
      rows("SELECT rowid, content FROM chat_messages WHERE id = ?", [
        messageId,
      ]);
    const matches = async (term) =>
      Promise.all(
        indexes.map((index) =>
          rows(`SELECT rowid FROM ${index} WHERE ${index} MATCH ?`, [term]),
        ),
      );
    const [{ rowid }] = await message();
    const expected = [[{ rowid }], language === "en" ? [{ rowid }] : []];
    assert.deepEqual(await matches(original), expected, "legacy insert");
    assert.deepEqual(await matches(revised), [[], []]);

    const parts = [
      { type: "text", text: revised },
      { type: "data-fts-proof", data: { included: true } },
    ];
    const key = { runId: "fts-run", turnId: "fts-turn" };
    await backend.agentRunStart({
      ...key,
      projectId,
      chatSessionId: sessionId,
      route: "mastra",
      mastraMemoryTurn: true,
      originUserMessageId: "fts-user",
      originAssistantMessageId: messageId,
      modelProviderId: "fixture",
      modelId: "fixture",
      endpointHash: "fixture",
    });
    const save = async (content) =>
      JSON.parse(
        await backend.memoryMessageWrite({
          operation: "save",
          ...key,
          messages: [
            {
              id: messageId,
              threadId: sessionId,
              role: "assistant",
              content: { format: 2, parts: content },
              createdAt,
            },
          ],
        }),
      );
    // A row without stored parts keeps the text the author sees; the parts and
    // metadata of the save are still written.
    assert.equal((await save(parts)).messages.length, 1);
    assert.deepEqual(await message(), [{ rowid, content: original }]);
    assert.deepEqual(await matches(original), expected, "text kept");
    // Saving the same text stores the parts, and later saves may revise them.
    await save([{ type: "text", text: original }]);
    const saved = await save(parts);
    assert.deepEqual(saved.messages[0].content.parts, parts);
    assert.deepEqual(await message(), [{ rowid, content: revised }]);
    assert.deepEqual(await matches(original), [[], []], "old content removed");
    assert.deepEqual(await matches(revised), expected, "new content indexed");

    const deleted = JSON.parse(
      await backend.chatMessagesDelete({
        expectedWorkspacePath: workspace,
        projectId,
        sessionId,
        messageIds: [messageId],
      }),
    );
    assert.equal(deleted.deleted, 1);
    assert.deepEqual(await message(), []);
    assert.deepEqual(await matches(original), [[], []]);
    assert.deepEqual(await matches(revised), [[], []], "no indexed orphan");

    // Inspect the physical side table only after Native has closed its handle.
    await close();
    const db = new DatabaseSync(join(workspace, "grimodex.db"), {
      readOnly: true,
    });
    try {
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(
        db.prepare("SELECT count(*) AS count FROM mastra_message_parts").get()
          .count,
        0,
      );
    } finally {
      db.close();
    }
  });
}
