// @vitest-environment happy-dom
import { strFromU8, unzipSync } from "fflate";
import { expect, it, vi } from "vitest";
import contract from "@/db/generated/schema-contract.json";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { buildArchive } from "./buildArchive";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

it("exports chat messages and pins without including Mastra memory or pending approvals", async () => {
  const browser = await createBrowserMock({
    allowProtectedWriterTestFixtures: true,
  });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  const run = (sql: string, params: string[] = []) =>
    browser.invoke("db_execute", { sql, params, method: "run" });
  const input = {
    projectId: "archive-project",
    settings: DEFAULT_ZIP_EXPORT_SETTINGS,
  };
  try {
    await run(
      "INSERT INTO projects (id, title) VALUES ('archive-project', 'Archive')",
    );
    // This fixture exercises text export with all export options enabled.
    await run("DELETE FROM map_boards WHERE project_id = 'archive-project'");
    // Browser fixtures omit Native-owned tables. Use the DDL from the Native schema.
    for (const table of [
      "mastra_resources",
      "mastra_observational_memory",
      "mastra_memory_vector_indexes",
      "mastra_memory_vectors",
      "agent_runs",
      "agent_run_interactions",
    ] as const) {
      await run(contract.tables[table].createSql);
    }
    await run(
      "INSERT INTO chat_sessions (id, project_id) VALUES ('session', 'archive-project')",
    );
    await run(
      "INSERT INTO chat_messages (id, session_id, role, content) VALUES ('message', 'session', 'user', '公開する発言')",
    );
    await run(
      "INSERT INTO codex_entries (id, project_id, type, name) VALUES ('character', 'archive-project', 'character', '登場人物')",
    );
    await run(
      "INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id, with_children) VALUES ('pin', 'session', 'character', 1)",
    );

    await run(`INSERT INTO agent_runs
                 (run_id, root_run_id, project_id, chat_session_id, turn_id, route,
                  origin_user_message_id, model_provider_id, model_id, endpoint_hash, execution_owner, status)
               VALUES ('archive-run', 'archive-run', 'archive-project', 'session', 'turn', 'mastra',
                       'message', 'provider', 'model', 'endpoint-hash', 'owner', 'waiting_approval')`);

    // Keep the export timestamp stable across all three calls.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const before = unzipSync(await buildArchive(input));
    await run(`INSERT INTO mastra_resources (id, project_id, working_memory)
               VALUES ('archive-project', 'archive-project', '作者メモの試験用本文')`);
    await run(`INSERT INTO mastra_observational_memory
                 (id, scope, thread_id, resource_id, created_at, updated_at, origin_type, generation_count, active_observations)
               VALUES ('observation', 'thread', 'session', 'archive-project', '2026-01-01', '2026-01-01', 'initial', 0, '要約の試験用本文')`);
    await run(`INSERT INTO mastra_memory_vector_indexes (index_name, dimension)
               VALUES ('archive-project:memory', 1)`);
    await run(`INSERT INTO mastra_memory_vectors (index_name, id, vector, metadata_json, message_id)
               VALUES ('archive-project:memory', 'vector', X'0000803f', '{"message_id":"message","text":"索引の試験用本文"}', 'message')`);

    const after = unzipSync(await buildArchive(input));
    expect(after).toStrictEqual(before);

    const request = '{"title":"synthetic approval"}';
    const targetBasis = '[{"contentHash":"synthetic-hash"}]';
    await run(
      `INSERT INTO agent_run_interactions
         (interaction_id, run_id, root_run_id, chat_session_id, kind, tool_call_id,
          tool_name, args_digest, request, target_basis, status)
       VALUES ('approval', 'archive-run', 'archive-run', 'session', 'approval', 'tool-call',
               'set_event_participants', 'args-digest', ?, ?, 'pending')`,
      [request, targetBasis],
    );
    const approval = await browser.invoke<{ rows: unknown[] }>("db_execute", {
      sql: `SELECT run_id, kind, status, request, target_basis FROM agent_run_interactions
            WHERE interaction_id = 'approval'`,
      params: [],
      method: "all",
    });
    expect(approval.rows).toEqual([
      {
        run_id: "archive-run",
        kind: "approval",
        status: "pending",
        request,
        target_basis: targetBasis,
      },
    ]);

    const afterApproval = unzipSync(await buildArchive(input));
    expect(afterApproval).toStrictEqual(after);

    const chat = JSON.parse(strFromU8(after["chats/_orphan/session.json"]));
    expect(chat.messages).toEqual([
      expect.objectContaining({ id: "message", content: "公開する発言" }),
    ]);
    expect(chat.pinnedCodex).toEqual([
      {
        id: "character",
        name: "登場人物",
        type: "codex",
        withChildren: true,
        pinSource: "manual",
      },
    ]);
  } finally {
    vi.useRealTimers();
    vi.mocked(invoke).mockReset();
    browser.close();
  }
});
