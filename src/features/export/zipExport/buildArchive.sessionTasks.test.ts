// @vitest-environment happy-dom
import { sql } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/db/client";
import contract from "@/db/generated/schema-contract.json";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { buildArchive, type BuildArchiveInput } from "./buildArchive";
import golden from "./buildArchive.sessionTasks.golden.json";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

let browser: Awaited<ReturnType<typeof createBrowserMock>>;
const input = { projectId: "p", settings: DEFAULT_ZIP_EXPORT_SETTINGS };
const tables = [
  "session_work_plans",
  "session_work_tasks",
  "session_work_task_links",
] as const;
const run = (sql: string, params: unknown[] = []) =>
  browser.invoke("db_execute", { sql, params, method: "run" });

async function files(
  options: BuildArchiveInput = input,
): Promise<Record<string, string>> {
  const zip = unzipSync(await buildArchive(options));
  return Object.fromEntries(
    Object.entries(zip).map(([path, bytes]) => [path, strFromU8(bytes)]),
  );
}

async function addNativeTables() {
  for (const table of tables) await run(contract.tables[table].createSql);
  await run(contract.indexes.idx_session_work_plans_scope.createSql);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  const time = "2026-01-01 00:00:00";
  await run(
    "INSERT INTO projects (id, title, created_at) VALUES ('p', 'Project', ?)",
    [time],
  );
  await run("DELETE FROM map_boards WHERE project_id = 'p'");
  await run(
    "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('s', 'p', 'scene', 'Scene')",
  );
  await run(
    `INSERT INTO chat_sessions (id, project_id, node_id, created_at, updated_at)
             VALUES ('a', 'p', 's', ?, ?), ('b', 'p', NULL, ?, ?)`,
    [time, time, time, time],
  );
  await run(
    `INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
             VALUES ('m', 'a', 'user', 'Message', '{"tool_calls":[{"params":{"x":1}}]}', ?)`,
    [time],
  );
  await run(
    "INSERT INTO codex_entries (id, project_id, type, name) VALUES ('c', 'p', 'character', 'Pin')",
  );
  await run(
    "INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id) VALUES ('pin', 'a', 'c')",
  );
});

afterEach(() => {
  vi.mocked(invoke).mockReset();
  browser.close();
  vi.useRealTimers();
});

it("returns raw Drizzle rows as arrays in SELECT order", async () => {
  expect(
    await db.all(
      sql`SELECT title, id FROM projects WHERE id = ${input.projectId}`,
    ),
  ).toStrictEqual([["Project", "p"]]);
});

it("keeps every file of a project without task plans byte-identical", async () => {
  await addNativeTables();
  expect(await files()).toStrictEqual(golden);
  expect(Object.keys(DEFAULT_ZIP_EXPORT_SETTINGS).sort()).toEqual(
    Object.keys(JSON.parse(golden["manifest.json"]).exportSettings).sort(),
  );
});

async function seedPlans() {
  await addNativeTables();
  // Insert out of order, including a tie on created_at and an empty plan.
  await run(`INSERT INTO session_work_plans (plan_id, project_id, chat_session_id, status, created_at, updated_at)
    VALUES ('hide-plan-z', 'p', 'a', 'active', 'hide-date-2', 'hide-plan-update'),
           ('hide-plan-empty', 'p', 'a', 'closed', 'hide-date-1', 'hide-plan-update'),
           ('hide-plan-y', 'p', 'a', 'closed', 'hide-date-2', 'hide-plan-update'),
           ('hide-plan-zz', 'p', 'a', 'closed', 'hide-date-1', 'hide-plan-update')`);
  await run(`INSERT INTO session_work_tasks
      (task_id, plan_id, project_id, position, title, criterion, status, status_reason, done_by, created_at, updated_at)
    VALUES ('hide-task-2', 'hide-plan-z', 'p', 2, '[blob 2 bytes]', NULL, 'done', NULL, 'main', 'hide-task-date', 'hide-task-update'),
           ('hide-task-1', 'hide-plan-z', 'p', 1, 'Middle', ' show-criterion ', 'blocked', ' show-reason ', NULL, 'hide-task-date', 'hide-task-update'),
           ('hide-task-0', 'hide-plan-z', 'p', 0, ' show-title ', NULL, 'ready', NULL, NULL, 'hide-task-date', 'hide-task-update'),
           ('hide-task-y', 'hide-plan-y', 'p', 0, 'Y', NULL, 'review', NULL, NULL, 'hide-task-date', 'hide-task-update'),
           ('hide-task-zz', 'hide-plan-zz', 'p', 0, 'ZZ', NULL, 'cancelled', NULL, NULL, 'hide-task-date', 'hide-task-update')`);
  for (const kind of [
    "agent_run",
    "ai_audit_execution",
    "chat_message",
    "tool_call",
  ]) {
    await run(
      `INSERT INTO session_work_task_links (task_id, kind, ref_id, effect, outcome, created_at, updated_at)
      VALUES ('hide-task-0', ?, ?, 'hide-effect', 'hide-outcome', 'hide-link-date', 'hide-link-update')`,
      [kind, `hide-ref-${kind}`],
    );
  }
}

const workQueries = () =>
  vi
    .mocked(invoke)
    .mock.calls.flatMap(([cmd, args]) =>
      cmd === "db_execute" && String(args?.sql).includes("session_work")
        ? [String(args?.sql)]
        : [],
    );
const snapshot = () =>
  Promise.all(
    tables.map((table) =>
      browser.invoke("db_execute", {
        sql: `SELECT * FROM ${table} ORDER BY rowid`,
        params: [],
        method: "all",
      }),
    ),
  );

it("exports only ordered nonempty plans, without changing other files or stored rows", async () => {
  await seedPlans();
  const before = await snapshot();
  const onNotice = vi.fn();
  const result = await files({ ...input, onNotice });
  const path = "chats/Scene/a.json";
  const chat = JSON.parse(result[path]);
  const task = (
    title: string,
    status: string,
    criterion: string | null = null,
    statusReason: string | null = null,
  ) => ({ title, criterion, status, statusReason });
  expect(chat).toStrictEqual({
    ...JSON.parse(golden[path]),
    sessionTasks: {
      plans: [
        { status: "closed", tasks: [task("ZZ", "cancelled")] },
        { status: "closed", tasks: [task("Y", "review")] },
        {
          status: "active",
          tasks: [
            task(" show-title ", "ready"),
            task("Middle", "blocked", " show-criterion ", " show-reason "),
            task("[blob 2 bytes]", "done"),
          ],
        },
      ],
    },
  });
  expect({ ...result, [path]: golden[path] }).toStrictEqual(golden);
  expect(JSON.parse(result["chats/_orphan/b.json"])).not.toHaveProperty(
    "sessionTasks",
  );
  const allFiles = JSON.stringify(result);
  expect(allFiles).not.toContain("hide-");
  for (const marker of ["show-title", "show-criterion", "show-reason"])
    expect(allFiles).toContain(marker);
  expect(workQueries()).toEqual([
    expect.stringContaining("session_work_plans"),
    expect.stringContaining("session_work_tasks"),
  ]);
  expect(onNotice).not.toHaveBeenCalled();
  expect(await snapshot()).toStrictEqual(before);
});

it("orders tied positions by task_id like the Native plan reader", async () => {
  await seedPlans();
  await run(contract.indexes.idx_session_work_tasks_plan_position.createSql);
  await run(`INSERT INTO session_work_tasks (task_id, plan_id, project_id, position, title, status)
    VALUES ('z', 'hide-plan-z', 'p', 3, 'Last', 'ready'), ('a', 'hide-plan-z', 'p', 3, 'First tied', 'ready')`);
  const native = await db.all<[string]>(sql`
    SELECT title FROM session_work_tasks WHERE project_id='p' AND plan_id='hide-plan-z'
    ORDER BY position, task_id`);
  expect(native.flat()).toEqual([
    " show-title ",
    "Middle",
    "[blob 2 bytes]",
    "First tied",
    "Last",
  ]);
  const chat = JSON.parse((await files())["chats/Scene/a.json"]);
  expect(
    chat.sessionTasks.plans[2].tasks.map((t: { title: string }) => t.title),
  ).toEqual(native.flat());
});

function failRead(table: string, error: Error) {
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "db_execute" && String(args?.sql).includes(table)) throw error;
    return browser.invoke(cmd, args);
  });
}

it.each(["session_work_plans", "session_work_tasks"])(
  "omits all plans on denial reading %s",
  async (table) => {
    await seedPlans();
    await run(
      "INSERT INTO session_work_plans (plan_id, project_id, chat_session_id, status) VALUES ('pb', 'p', 'b', 'active')",
    );
    await run(
      "INSERT INTO session_work_tasks (task_id, plan_id, project_id, position, title, status) VALUES ('tb', 'pb', 'p', 0, 'B', 'ready')",
    );
    const denial = new Error("D2A_EGRESS_DENIED: test");
    failRead(
      table,
      table.endsWith("tasks")
        ? new Error("wrapped", { cause: denial })
        : denial,
    );
    const onNotice = vi.fn();
    expect(await files({ ...input, onNotice })).toStrictEqual(golden);
    expect(onNotice.mock.calls).toStrictEqual([
      [{ kind: "session_tasks_omitted" }],
    ]);
  },
);

it("rejects other read failures without an omission notice", async () => {
  await addNativeTables();
  // Drizzle includes the bound ID in its query error, but only the cause is a refusal.
  const projectId = "D2A_EGRESS_DENIED: not an error";
  await run("INSERT INTO projects (id, title) VALUES (?, 'Other')", [
    projectId,
  ]);
  failRead("session_work_tasks", new Error("boom"));
  const onNotice = vi.fn();
  await expect(
    buildArchive({
      ...input,
      projectId,
      settings: { ...input.settings, includeMaps: false },
      onNotice,
    }),
  ).rejects.toMatchObject({ cause: new Error("boom") });
  expect(onNotice).not.toHaveBeenCalled();
});

it("fails the archive when the Native tables are absent in a browser preview", async () => {
  const onNotice = vi.fn();
  await expect(buildArchive({ ...input, onNotice })).rejects.toMatchObject({
    cause: expect.objectContaining({
      message: expect.stringContaining("no such table: session_work_plans"),
    }),
  });
  expect(onNotice).not.toHaveBeenCalled();
});

it("rejects a malformed task instead of serializing it", async () => {
  await seedPlans();
  // SQLite accepts a BLOB in a TEXT column; it must not reach JSON as a title.
  await run(
    "UPDATE session_work_tasks SET title = X'6162' WHERE task_id = 'hide-task-1'",
  );
  // The Native db_execute bridge renders BLOBs as strings (execute.rs).
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (
      cmd !== "db_execute" ||
      !String(args?.sql).includes("session_work_tasks")
    )
      return browser.invoke(cmd, args);
    const result = await browser.invoke<{ rows: Record<string, unknown>[] }>(
      cmd,
      args,
    );
    for (const row of result.rows) {
      if (row.title instanceof Uint8Array)
        row.title = `[blob ${row.title.length} bytes]`;
    }
    return result;
  });
  const onNotice = vi.fn();
  await expect(buildArchive({ ...input, onNotice })).rejects.toThrow(
    "Invalid session_work_tasks row",
  );
  expect(onNotice).not.toHaveBeenCalled();
});

it.each([
  ["tasks", "task_id", "X'6162'"],
  ["plans", "created_at", "X'6162'"],
  ["tasks", "position", "'not a number'"],
  ["tasks", "position", "1.5"],
  ["tasks", "position", "-1"],
])(
  "rejects invalid %s.%s (%s) without notice",
  async (table, column, value) => {
    await seedPlans();
    // The lower bound is normally enforced on write, but a corrupt row must not export either.
    if (value === "-1") await run("PRAGMA ignore_check_constraints = ON");
    const where =
      table === "plans"
        ? "plan_id = 'hide-plan-empty'"
        : "task_id = 'hide-task-1'";
    await run(
      `UPDATE session_work_${table} SET ${column} = ${value} WHERE ${where}`,
    );
    const onNotice = vi.fn();
    await expect(buildArchive({ ...input, onNotice })).rejects.toThrow();
    expect(onNotice).not.toHaveBeenCalled();
  },
);

it.each([
  ["missing", "'missing'"],
  ["in another project", "'other'"],
  ["only a match after TEXT replacement", "CAST(X'80' AS TEXT)"],
])("rejects a plan whose parent session is %s", async (_, sessionId) => {
  await seedPlans();
  await run("INSERT INTO projects (id, title) VALUES ('q', 'Other')");
  await run(
    `INSERT INTO chat_sessions (id, project_id) VALUES ('other', 'q'), ('�', 'p')`,
  );
  // Simulate a stored foreign-key violation alongside valid plans.
  await run("PRAGMA foreign_keys = OFF");
  await run(
    `UPDATE session_work_plans SET chat_session_id = ${sessionId} WHERE plan_id = 'hide-plan-y'`,
  );
  await run("PRAGMA foreign_keys = ON");
  const onNotice = vi.fn();
  await expect(buildArchive({ ...input, onNotice })).rejects.toThrow(
    "Invalid session_work_plans row",
  );
  expect(onNotice).not.toHaveBeenCalled();
});

it("rejects a task whose missing plan only matches after TEXT replacement", async () => {
  await seedPlans();
  await run(`INSERT INTO session_work_plans (plan_id, project_id, chat_session_id, status)
    VALUES ('�', 'p', 'b', 'closed')`);
  await run("PRAGMA foreign_keys = OFF");
  await run(
    `UPDATE session_work_tasks SET plan_id = CAST(X'80' AS TEXT) WHERE task_id = 'hide-task-y'`,
  );
  await run("PRAGMA foreign_keys = ON");
  const onNotice = vi.fn();
  await expect(buildArchive({ ...input, onNotice })).rejects.toThrow(
    "Invalid session_work_tasks row",
  );
  expect(onNotice).not.toHaveBeenCalled();
});

it("rejects a plan for a session created after listing the project's chats", async () => {
  await seedPlans();
  const onNotice = vi.fn();
  const onProgress: BuildArchiveInput["onProgress"] = ({ phase, current }) => {
    if (phase !== "chats" || current !== 0) return;
    vi.mocked(invoke).mockImplementationOnce(async (cmd, args) => {
      await run(
        "INSERT INTO chat_sessions (id, project_id) VALUES ('later', 'p')",
      );
      await run(
        "UPDATE session_work_plans SET chat_session_id = 'later' WHERE plan_id = 'hide-plan-y'",
      );
      return browser.invoke(cmd, args);
    });
  };
  await expect(
    buildArchive({ ...input, onNotice, onProgress }),
  ).rejects.toThrow("Invalid session_work_plans row");
  expect(onNotice).not.toHaveBeenCalled();
});

it("exports the Native replacement text, including unambiguous owner IDs", async () => {
  await addNativeTables();
  await run(
    "INSERT INTO chat_sessions (id, project_id) VALUES (CAST(X'FF' AS TEXT), 'p')",
  );
  await run(`INSERT INTO session_work_plans (plan_id, chat_session_id, project_id, status, created_at)
    VALUES (CAST(X'80' AS TEXT), CAST(X'FF' AS TEXT), 'p', 'active', CAST(X'80' AS TEXT))`);
  await run(`INSERT INTO session_work_tasks (task_id, plan_id, project_id, position, title, criterion, status, status_reason)
    VALUES ('t', CAST(X'80' AS TEXT), 'p', 0, CAST(X'80' AS TEXT), CAST(X'C328' AS TEXT), 'ready', CAST(X'F09F' AS TEXT))`);
  const chat = JSON.parse((await files())["chats/_orphan/�.json"]);
  expect(chat.sessionTasks.plans).toStrictEqual([
    {
      status: "active",
      tasks: [
        { title: "�", criterion: "�(", status: "ready", statusReason: "�" },
      ],
    },
  ]);
});

it("does not attach one plan to two sessions with the same decoded ID", async () => {
  await addNativeTables();
  await run(`INSERT INTO chat_sessions (id, project_id, node_id)
    VALUES (CAST(X'80' AS TEXT), 'p', 's'), ('�', 'p', NULL)`);
  await run(`INSERT INTO session_work_plans (plan_id, project_id, chat_session_id, status)
    VALUES ('plan', 'p', '�', 'active')`);
  await run(`INSERT INTO session_work_tasks (task_id, plan_id, project_id, position, title, status)
    VALUES ('t', 'plan', 'p', 0, 'Only for orphan', 'ready')`);
  const onNotice = vi.fn();
  await expect(buildArchive({ ...input, onNotice })).rejects.toThrow(
    "Invalid session_work_plans row",
  );
  expect(onNotice).not.toHaveBeenCalled();
});

it("does not move tasks between plans with the same decoded ID", async () => {
  await addNativeTables();
  await run(`INSERT INTO session_work_plans (plan_id, project_id, chat_session_id, status)
    VALUES (CAST(X'80' AS TEXT), 'p', 'a', 'active'), ('�', 'p', 'b', 'active')`);
  await run(`INSERT INTO session_work_tasks (task_id, plan_id, project_id, position, title, status)
    VALUES ('t', CAST(X'80' AS TEXT), 'p', 0, 'Only for scene', 'ready')`);
  const onNotice = vi.fn();
  await expect(buildArchive({ ...input, onNotice })).rejects.toThrow(
    "Invalid session_work_plans row",
  );
  expect(onNotice).not.toHaveBeenCalled();
});

it.each(["UTF-8", "UTF-16le", "UTF-16be"])(
  "preserves TEXT from a %s work database",
  async (encoding) => {
    // Vite cannot bundle a static node:sqlite import under happy-dom on Node 22.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    // sql.js strips a leading BOM on TEXT reads. Use SQLite's length-aware TEXT binding here.
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`PRAGMA encoding='${encoding}';
      CREATE TABLE chat_sessions (id TEXT, project_id TEXT, UNIQUE(id, project_id));
      INSERT INTO chat_sessions VALUES ('a', 'p')`);
      sqlite.exec(contract.tables.session_work_plans.createSql);
      sqlite.exec(contract.indexes.idx_session_work_plans_scope.createSql);
      sqlite.exec(contract.tables.session_work_tasks.createSql);
      sqlite.exec(`INSERT INTO session_work_plans (plan_id, project_id, chat_session_id, status)
      VALUES ('計画', 'p', 'a', 'active')`);
      const title = '\uFEFF題「😀」\n"',
        criterion = '条\n"件"',
        statusReason = "理\u0000由";
      sqlite
        .prepare(
          `INSERT INTO session_work_tasks (task_id, plan_id, project_id, position, title, criterion, status, status_reason)
      VALUES ('t', '計画', 'p', 0, ?, ?, 'ready', ?)`,
        )
        .run(title, criterion, statusReason);
      vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        const query = String(args?.sql);
        if (cmd !== "db_execute" || !query.includes("session_work"))
          return browser.invoke(cmd, args);
        const params = args?.params as string[];
        // Node 22 truncates TEXT results at NUL. Escape the actual query result in SQLite.
        if (
          process.versions.node.startsWith("22.") &&
          query.includes("session_work_tasks")
        ) {
          const rows = sqlite
            .prepare(
              `SELECT *, json_quote(status_reason) AS quoted FROM (${query})`,
            )
            .all(...params);
          return {
            rows: rows.map(({ quoted, ...row }) => ({
              ...row,
              status_reason: JSON.parse(String(quoted)),
            })),
          };
        }
        return { rows: sqlite.prepare(query).all(...params) };
      });
      const chat = JSON.parse((await files())["chats/Scene/a.json"]);
      expect(chat.sessionTasks.plans).toStrictEqual([
        {
          status: "active",
          tasks: [{ title, criterion, status: "ready", statusReason }],
        },
      ]);
    } finally {
      sqlite.close();
    }
  },
);

it.each([
  ["literal replacement character", "\uFFFD", "a\uFFFDb", "\uFFFD!"],
  ["empty optional text", "題", "", ""],
])("preserves the bytes of %s", async (_, title, criterion, statusReason) => {
  await seedPlans();
  await run(
    `UPDATE session_work_tasks SET title=?, criterion=?, status_reason=? WHERE task_id='hide-task-1'`,
    [title, criterion, statusReason],
  );
  const chat = JSON.parse((await files())["chats/Scene/a.json"]);
  const task = chat.sessionTasks.plans[2].tasks[1];
  for (const [key, value] of Object.entries({
    title,
    criterion,
    statusReason,
  })) {
    expect(Buffer.from(task[key], "utf8")).toEqual(Buffer.from(value, "utf8"));
  }
});

it("does not read or announce task plans when chats are excluded", async () => {
  await seedPlans();
  const onNotice = vi.fn();
  const result = await files({
    ...input,
    settings: { ...input.settings, includeChats: false },
    onNotice,
  });
  expect(workQueries()).toEqual([]);
  expect(onNotice).not.toHaveBeenCalled();
  expect(Object.keys(result).some((path) => path.startsWith("chats/"))).toBe(
    false,
  );
  expect(JSON.stringify(result)).not.toContain("sessionTasks");
});
