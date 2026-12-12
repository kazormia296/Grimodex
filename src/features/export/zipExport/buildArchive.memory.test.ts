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

it("exports chat messages and pins without including Mastra memory, approvals or answers", async () => {
  const browser = await createBrowserMock({
    allowProtectedWriterTestFixtures: true,
  });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  const run = (sql: string, params: unknown[] = []) =>
    browser.invoke("db_execute", { sql, params, method: "run" });
  const checkRows = async (
    sql: string,
    params: unknown[],
    expected: Record<string, unknown>[],
  ) => {
    const result = await browser.invoke<{ rows: unknown[] }>("db_execute", {
      sql,
      params,
      method: "all",
    });
    expect(result.rows, sql).toEqual(expected);
  };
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
    await run(contract.indexes.idx_agent_runs_one_active_session.createSql);
    await run(contract.indexes.idx_session_work_plans_scope.createSql);
    await run(
      "INSERT INTO chat_sessions (id, project_id) VALUES ('session', 'archive-project'), ('step-session', 'archive-project')",
    );
    const metadata = { tool_calls: [{ params: { test: 1 } }], other: "keep" };
    await run(
      "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES ('message', 'session', 'user', '公開する発言', ?)",
      [JSON.stringify(metadata)],
    );
    await run(`INSERT INTO chat_messages (id, session_id, role, content)
      VALUES ('step-message', 'step-session', 'user', 'Step')`);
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
    const runId = marker("root", "run_id");
    const index = `${input.projectId}:memory`;
    const om = "mastra_observational_memory";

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
        status: "interrupted",
        resumable: 0,
        audit_execution_ids: '["private-audits-7f3a"]',
        tool_call_ledger: '["private-ledger-7f3a"]',
      },
    );
    // Keep the marker-filled non-resumable row above; use a real root for the pending lookup.
    const callId = marker("agent_run_interactions", "tool_call_id");
    const toolName = "set_event_participants";
    const argsDigest = marker("agent_run_interactions", "args_digest");
    await insert(
      "agent_runs",
      [
        "turn_id",
        "model_provider_id",
        "model_id",
        "endpoint_hash",
        "execution_owner",
      ],
      {
        run_id: runId,
        root_run_id: runId,
        project_id: input.projectId,
        chat_session_id: "session",
        route: "mastra",
        origin_user_message_id: "message",
        status: "waiting_approval",
        tool_call_ledger: JSON.stringify([
          {
            toolCallId: callId,
            name: toolName,
            argsDigest,
            canonicalArgs: {},
            executionId: "private-execution-7f3a",
            chatMessageId: "message",
            mainOwnedProvenanceId: "private-provenance-7f3a",
            model: "private-model-7f3a",
            capabilityState: "awaiting_approval",
            executionState: "pending",
          },
        ]),
      },
    );
    await insert(
      "mastra_resources",
      ["working_memory", "created_at", "updated_at"],
      {
        id: input.projectId,
        project_id: input.projectId,
        metadata_json: '{"text":"private-resource-meta-7f3a"}',
      },
    );
    await insert(
      om,
      [
        "id",
        "created_at",
        "updated_at",
        "last_observed_at",
        "active_observations",
        "buffered_observations",
        "buffered_reflection",
        "observed_timezone",
        "last_buffered_at_time",
      ],
      {
        scope: "thread",
        thread_id: "session",
        resource_id: input.projectId,
        origin_type: "reflection",
        generation_count: 1,
        buffered_observation_chunks_json: '["private-chunks-7f3a"]',
        buffered_message_ids_json: '["private-buffered-ids-7f3a"]',
        observed_message_ids_json: '["private-observed-ids-7f3a"]',
        config_json: '{"text":"private-config-7f3a"}',
        metadata_json: '{"text":"private-observation-meta-7f3a"}',
      },
    );
    const initial = {
      resource_id: input.projectId,
      origin_type: "initial",
      generation_count: 0,
    };
    await insert(om, ["created_at", "updated_at"], {
      ...initial,
      id: "private-history-id-7f3a",
      scope: "thread",
      thread_id: "session",
      superseded_by: marker(om, "id"),
      active_observations: "private-history-7f3a",
    });
    await insert(om, ["created_at", "updated_at"], {
      ...initial,
      id: "private-resource-obs-id-7f3a",
      scope: "resource",
      project_id: input.projectId,
      active_observations: "private-resource-observation-7f3a",
    });
    await insert("mastra_memory_vector_indexes", [], {
      index_name: index,
      dimension: 1,
    });
    await run(
      `INSERT INTO mastra_memory_vectors (index_name, id, vector, metadata_json, message_id)
               VALUES (?, 'private-vector-id-7f3a', X'0000803f', '{"message_id":"message","text":"private-vector-meta-7f3a"}', 'message')`,
      [index],
    );
    const stepRunId = marker("step", "run");
    await insert(
      "agent_runs",
      ["model_provider_id", "model_id", "endpoint_hash"],
      {
        run_id: stepRunId,
        root_run_id: stepRunId,
        project_id: input.projectId,
        chat_session_id: "step-session",
        origin_user_message_id: "step-message",
        turn_id: marker("step", "turn"),
        execution_owner: marker("step", "owner"),
        status: "running",
        route: "mastra",
        mastra_memory_turn: 1,
        checkpoint_step: 1,
      },
    );
    await insert("mastra_message_parts", ["sdk_message_id"], {
      run_id: stepRunId,
      project_id: input.projectId,
      chat_session_id: "step-session",
      step_number: 1,
      parts_json: `{"format":2,"parts":[{"type":"tool-invocation","toolInvocation":{
        "state":"result","toolCallId":"private-step-call","toolName":"get_scene",
        "args":{"id":"private-step-arg"},"result":{"text":"private-step-result"}
      }}]}`,
    });
    await insert("mastra_message_parts", [], {
      message_id: "message",
      parts_json:
        '{"format":2,"parts":[{"type":"text","text":"private-message-parts-7f3a"}]}',
    });
    await insert("mastra_thread_metadata", [], {
      session_id: "session",
      metadata_json: '{"text":"private-thread-meta-7f3a"}',
    });

    // Positive controls: the same owners and predicates as the Native reads, not table scans.
    const threadMemory = `FROM mastra_resources r JOIN ${om} o ON o.resource_id=r.id
      JOIN chat_sessions s ON s.project_id=r.project_id AND s.id=o.thread_id
      WHERE r.id=? AND o.scope='thread' AND o.thread_id='session'`;
    const newest =
      "ORDER BY o.generation_count DESC, o.updated_at DESC, o.id DESC";
    await checkRows(
      `SELECT r.working_memory, o.active_observations ${threadMemory}
      AND o.superseded_by IS NULL ${newest} LIMIT 1`,
      [input.projectId],
      [
        {
          working_memory: marker("mastra_resources", "working_memory"),
          active_observations: marker(om, "active_observations"),
        },
      ],
    );
    await checkRows(
      `SELECT o.active_observations, o.superseded_by ${threadMemory} ${newest}`,
      [input.projectId],
      [
        {
          active_observations: marker(om, "active_observations"),
          superseded_by: null,
        },
        {
          active_observations: "private-history-7f3a",
          superseded_by: marker(om, "id"),
        },
      ],
    );
    await checkRows(
      `SELECT o.active_observations FROM ${om} o JOIN mastra_resources r ON r.id=o.resource_id
      WHERE o.scope='resource' AND o.project_id=r.project_id AND r.id=? AND o.superseded_by IS NULL`,
      [input.projectId],
      [{ active_observations: "private-resource-observation-7f3a" }],
    );
    await checkRows(
      `SELECT json_extract(v.metadata_json, '$.text') AS text, json_extract(v.metadata_json, '$.message_id') AS message_id
      FROM mastra_memory_vector_indexes i JOIN mastra_memory_vectors v ON v.index_name=i.index_name
      JOIN chat_messages m ON m.id=v.message_id JOIN chat_sessions s ON s.id=m.session_id
      WHERE i.index_name=? AND s.project_id=? AND s.id NOT LIKE 'nir1-local-%'`,
      [`${input.projectId}:memory`, input.projectId],
      [{ text: "private-vector-meta-7f3a", message_id: "message" }],
    );
    await checkRows(
      `SELECT json_extract(p.parts_json, '$.parts[0].text') AS text
      FROM chat_messages m JOIN chat_sessions s ON s.id=m.session_id LEFT JOIN mastra_message_parts p ON p.message_id=m.id
      WHERE m.id='message' AND s.id NOT LIKE 'nir1-local-%'`,
      [],
      [{ text: "private-message-parts-7f3a" }],
    );
    // read_mastra_step: require_nonterminal_state + require_scope + existing_step.
    const step = await browser.invoke<{
      rows: { sdk_message_id: string; parts_json: string }[];
    }>("db_execute", {
      sql: `SELECT p.sdk_message_id, p.parts_json FROM agent_runs r
        JOIN chat_sessions s ON s.id=r.chat_session_id AND s.project_id=r.project_id
        JOIN mastra_message_parts p ON p.run_id=r.run_id AND p.project_id=r.project_id AND p.chat_session_id=s.id
        WHERE r.run_id=? AND r.project_id=? AND s.id='step-session' AND r.turn_id=? AND r.execution_owner=?
          AND r.status='running' AND r.route='mastra' AND r.mastra_memory_turn=1
          AND s.id NOT LIKE 'nir1-local-%' AND p.step_number=1`,
      params: [
        stepRunId,
        input.projectId,
        marker("step", "turn"),
        marker("step", "owner"),
      ],
      method: "all",
    });
    expect(step.rows).toHaveLength(1);
    expect(step.rows[0].sdk_message_id).toBe(
      marker("mastra_message_parts", "sdk_message_id"),
    );
    expect(JSON.parse(step.rows[0].parts_json)).toStrictEqual({
      format: 2,
      parts: [
        {
          type: "tool-invocation",
          toolInvocation: {
            state: "result",
            toolCallId: "private-step-call",
            toolName: "get_scene",
            args: { id: "private-step-arg" },
            result: { text: "private-step-result" },
          },
        },
      ],
    });
    await checkRows(
      `SELECT json_extract(tm.metadata_json, '$.text') AS text FROM chat_sessions s
      JOIN mastra_thread_metadata tm ON tm.session_id=s.id WHERE s.id='session' AND s.project_id=?`,
      [input.projectId],
      [{ text: "private-thread-meta-7f3a" }],
    );

    const after = unzipSync(await buildArchive(input));
    expect(after).toStrictEqual(before);

    const request = '{"title":"private-approval-title-7f3a"}';
    const targetBasis =
      '[{"sourceKind":"codex","sourceId":"character","contentHash":"private-approval-hash-7f3a"}]';
    const resolved = {
      run_id: runId,
      root_run_id: runId,
      chat_session_id: "session",
      status: "resolved",
      version: 1,
    };
    await insert("agent_run_interactions", [], {
      ...resolved,
      interaction_id: "private-previous-approval-7f3a",
      kind: "approval",
      tool_call_id: marker("approval", "call"),
      tool_name: toolName,
      args_digest: marker("approval", "digest"),
      request: '{"title":"private-previous-title-7f3a"}',
      resolution: "approved",
    });
    await insert("agent_run_interactions", [], {
      ...resolved,
      interaction_id: "private-previous-question-7f3a",
      kind: "user_question",
      tool_call_id: marker("question", "call"),
      tool_name: "ask_user",
      args_digest: marker("question", "digest"),
      request: '{"question":"private-question-7f3a"}',
      resolution: "private-resolution-7f3a",
    });
    // read_run_interactions exposes only approval decisions, not the stored answer text.
    await checkRows(
      `SELECT i.interaction_id, i.kind, i.status, i.resolution AS stored,
        CASE WHEN i.kind='approval' THEN NULLIF(i.resolution,'') END AS visible
      FROM agent_runs r JOIN agent_run_interactions i ON i.run_id=r.run_id
        AND i.root_run_id=r.root_run_id AND i.chat_session_id=r.chat_session_id
      WHERE r.project_id=? AND r.chat_session_id='session' AND r.run_id=?
      ORDER BY i.interaction_id`,
      [input.projectId, runId],
      [
        {
          interaction_id: "private-previous-approval-7f3a",
          kind: "approval",
          status: "resolved",
          stored: "approved",
          visible: "approved",
        },
        {
          interaction_id: "private-previous-question-7f3a",
          kind: "user_question",
          status: "resolved",
          stored: "private-resolution-7f3a",
          visible: null,
        },
      ],
    );
    await insert("agent_run_interactions", ["interaction_id"], {
      run_id: runId,
      root_run_id: runId,
      chat_session_id: "session",
      kind: "approval",
      status: "pending",
      tool_call_id: callId,
      tool_name: toolName,
      args_digest: argsDigest,
      request,
      target_basis: targetBasis,
    });
    await checkRows(
      `SELECT i.interaction_id, i.run_id, i.tool_name, i.kind, i.status, i.request, i.target_basis
      FROM agent_runs r JOIN agent_run_interactions i ON i.root_run_id=r.root_run_id AND i.run_id=r.run_id
      JOIN chat_messages m ON m.id=r.origin_user_message_id AND m.session_id=r.chat_session_id
      WHERE r.run_id=? AND r.root_run_id=r.run_id AND r.route='mastra' AND r.status='waiting_approval'
        AND i.kind='approval' AND i.status='pending'`,
      [runId],
      [
        {
          interaction_id: marker("agent_run_interactions", "interaction_id"),
          tool_name: "set_event_participants",
          run_id: runId,
          kind: "approval",
          status: "pending",
          request,
          target_basis: targetBasis,
        },
      ],
    );

    const afterApproval = unzipSync(await buildArchive(input));
    expect(afterApproval).toStrictEqual(after);
    const allFiles = Object.entries(afterApproval)
      .map(([path, bytes]) => path + strFromU8(bytes))
      .join("\n");
    expect(allFiles).not.toContain("private-");
    expect(allFiles).not.toContain(index);
    expect(allFiles).not.toContain(toolName);
    expect(allFiles).not.toContain("ask_user");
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
