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
  const run = (sql: string, params: unknown[] = []) =>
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
      "session_work_plans",
      "session_work_tasks",
      "session_work_task_links",
      "mastra_message_parts",
      "mastra_thread_metadata",
      "mastra_resources",
      "mastra_observational_memory",
      "mastra_memory_vector_indexes",
      "mastra_memory_vectors",
      "agent_runs",
      "agent_run_interactions",
    ] as const) {
      await run(contract.tables[table].createSql);
    }
    await run(contract.indexes.idx_agent_runs_step_scope.createSql);
    await run(contract.indexes.idx_session_work_plans_scope.createSql);
    await run(
      "INSERT INTO chat_sessions (id, project_id) VALUES ('session', 'archive-project')",
    );
    const metadata = { tool_calls: [{ params: { test: 1 } }], other: "keep" };
    await run(
      "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES ('message', 'session', 'user', '公開する発言', ?)",
      [JSON.stringify(metadata)],
    );
    await run(
      "INSERT INTO codex_entries (id, project_id, type, name) VALUES ('character', 'archive-project', 'character', '登場人物')",
    );
    await run(
      "INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id, with_children) VALUES ('pin', 'session', 'character', 1)",
    );

    // Tag each free-text column separately; only public FKs and constrained values are shared.
    const marker = (table: string, column: string) =>
      `private-${table}-${column}-7f3a`;
    const insert = async (
      table: string,
      columns: string[],
      extra: Record<string, unknown> = {},
    ) => {
      const row = {
        ...Object.fromEntries(columns.map((col) => [col, marker(table, col)])),
        ...extra,
      };
      const keys = Object.keys(row);
      await run(
        `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
        Object.values(row),
      );
    };
    const runId = marker("agent_runs", "run_id");
    const index = marker("mastra_memory_vector_indexes", "index_name");

    const planId = marker("session_work_plans", "plan_id");
    const taskId = marker("session_work_tasks", "task_id");
    await insert(
      "session_work_plans",
      ["plan_id", "created_at", "updated_at"],
      {
        project_id: input.projectId,
        chat_session_id: "session",
        status: "active",
      },
    );
    await insert(
      "session_work_tasks",
      ["task_id", "created_at", "updated_at"],
      {
        plan_id: planId,
        project_id: input.projectId,
        position: 0,
        status: "blocked",
        title: "show-title",
        criterion: "show-criterion",
        status_reason: "show-reason",
      },
    );
    for (const kind of [
      "agent_run",
      "ai_audit_execution",
      "chat_message",
      "tool_call",
    ]) {
      await insert("session_work_task_links", ["created_at", "updated_at"], {
        task_id: taskId,
        kind,
        ref_id: marker("ref", kind),
        effect: "private-effect-7f3a",
        outcome: "private-outcome-7f3a",
      });
    }

    // Keep the export timestamp stable across all three calls.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const before = unzipSync(await buildArchive(input));
    await insert(
      "agent_runs",
      [
        "run_id",
        "root_run_id",
        "turn_id",
        "route",
        "origin_user_message_id",
        "model_provider_id",
        "model_id",
        "endpoint_hash",
        "execution_owner",
        "interrupt_reason",
        "not_resumable_reason",
        "resume_block_detail",
        "resume_blocked_at",
        "finalizing_target_status",
        "finalizing_target_reason",
        "origin_assistant_message_id",
        "activity_at",
        "created_at",
        "updated_at",
        "continuation_of",
        "task_id",
        "checkpoint",
        "checkpoint_digest",
      ],
      {
        project_id: input.projectId,
        chat_session_id: "session",
        status: "waiting_approval",
        resumable: 0,
        audit_execution_ids: '["private-audits-7f3a"]',
        tool_call_ledger: '["private-ledger-7f3a"]',
      },
    );
    await insert(
      "mastra_resources",
      ["id", "working_memory", "created_at", "updated_at"],
      {
        project_id: input.projectId,
        metadata_json: '{"text":"private-resource-meta-7f3a"}',
      },
    );
    await insert(
      "mastra_observational_memory",
      [
        "id",
        "resource_id",
        "created_at",
        "updated_at",
        "last_observed_at",
        "superseded_by",
        "active_observations",
        "buffered_observations",
        "buffered_reflection",
        "observed_timezone",
        "last_buffered_at_time",
      ],
      {
        scope: "thread",
        thread_id: "session",
        origin_type: "initial",
        generation_count: 0,
        buffered_observation_chunks_json: '["private-chunks-7f3a"]',
        buffered_message_ids_json: '["private-buffered-ids-7f3a"]',
        observed_message_ids_json: '["private-observed-ids-7f3a"]',
        config_json: '{"text":"private-config-7f3a"}',
        metadata_json: '{"text":"private-observation-meta-7f3a"}',
      },
    );
    await insert("mastra_memory_vector_indexes", ["index_name"], {
      dimension: 1,
    });
    await run(
      `INSERT INTO mastra_memory_vectors (index_name, id, vector, metadata_json, message_id)
               VALUES (?, 'private-vector-id-7f3a', X'0000803f', '{"text":"private-vector-meta-7f3a"}', 'message')`,
      [index],
    );
    await insert("mastra_message_parts", ["sdk_message_id"], {
      run_id: runId,
      project_id: input.projectId,
      chat_session_id: "session",
      step_number: 1,
      parts_json: '["private-parts-7f3a"]',
    });
    await insert("mastra_thread_metadata", [], {
      session_id: "session",
      metadata_json: '{"text":"private-thread-meta-7f3a"}',
    });

    const after = unzipSync(await buildArchive(input));
    expect(after).toStrictEqual(before);

    const request = '{"title":"private-approval-title-7f3a"}';
    const targetBasis = '[{"contentHash":"private-approval-hash-7f3a"}]';
    await insert(
      "agent_run_interactions",
      [
        "interaction_id",
        "root_run_id",
        "tool_call_id",
        "tool_name",
        "args_digest",
      ],
      {
        run_id: runId,
        chat_session_id: "session",
        kind: "approval",
        status: "pending",
        request,
        resolution: '{"text":"private-resolution-7f3a"}',
        target_basis: targetBasis,
      },
    );
    const approval = await browser.invoke<{ rows: unknown[] }>("db_execute", {
      sql: `SELECT run_id, kind, status, request, target_basis FROM agent_run_interactions
            WHERE interaction_id = ?`,
      params: [marker("agent_run_interactions", "interaction_id")],
      method: "all",
    });
    expect(approval.rows).toEqual([
      {
        run_id: runId,
        kind: "approval",
        status: "pending",
        request,
        target_basis: targetBasis,
      },
    ]);

    const afterApproval = unzipSync(await buildArchive(input));
    expect(afterApproval).toStrictEqual(after);
    const allFiles = Object.entries(afterApproval)
      .map(([path, bytes]) => path + strFromU8(bytes))
      .join("\n");
    expect(allFiles).not.toContain("private-");
    for (const visible of ["show-title", "show-criterion", "show-reason"])
      expect(allFiles).toContain(visible);

    const chat = JSON.parse(strFromU8(after["chats/_orphan/session.json"]));
    expect(chat.messages).toEqual([
      expect.objectContaining({
        id: "message",
        content: "公開する発言",
        metadata,
      }),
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
