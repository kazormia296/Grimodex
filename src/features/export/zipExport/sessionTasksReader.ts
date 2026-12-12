import { DrizzleQueryError, sql } from "drizzle-orm";
import {
  WORK_TASK_STATUSES,
  type WorkTaskStatus,
} from "@/../electron/shared/sessionTasks";
import { db } from "@/db/client";
import { isD2aEgressDenied } from "@/lib/tauri";

export interface ExportedTaskPlan {
  status: "active" | "closed";
  tasks: {
    title: string;
    criterion: string | null;
    status: WorkTaskStatus;
    statusReason: string | null;
  }[];
}

type ReadResult =
  | { kind: "ok"; bySession: Map<string, ExportedTaskPlan[]> }
  | { kind: "denied" };

// db_execute replaces invalid UTF-8 in TEXT and renders BLOBs as strings. Preserve
// text bytes, SQL NULL, and wrong storage classes as distinct results before IPC.
function textBytes(name: string) {
  const col = sql`w.${sql.identifier(name)}`;
  return sql`CASE typeof(${col}) WHEN 'text' THEN hex(${col}) WHEN 'null' THEN NULL ELSE -1 END`;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function decodeColumn(value: unknown): unknown {
  if (typeof value !== "string") return value; // NULL, storage error, or order check
  if (value.length % 2 || /[^0-9A-F]/.test(value)) return undefined;
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = parseInt(value.slice(2 * i, 2 * i + 2), 16);
  return utf8.decode(bytes);
}

function nullableText(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isTaskStatus(value: unknown): value is WorkTaskStatus {
  return WORK_TASK_STATUSES.some((status) => value === status);
}

export async function readSessionTasks(projectId: string): Promise<ReadResult> {
  const plans = new Map<
    string,
    { sessionId: string; plan: ExportedTaskPlan }
  >();
  try {
    const planRows = await db.all<unknown[]>(sql`
      SELECT ${textBytes("plan_id")}, ${textBytes("chat_session_id")},
             ${textBytes("status")}, ${textBytes("created_at")}
      FROM session_work_plans AS w
      WHERE project_id = ${projectId} ORDER BY created_at, plan_id`);
    for (const row of planRows) {
      const [planId, sessionId, status, createdAt] = row.map(decodeColumn);
      if (
        row.length !== 4 ||
        typeof createdAt !== "string" ||
        typeof planId !== "string" ||
        typeof sessionId !== "string" ||
        (status !== "active" && status !== "closed")
      ) {
        throw new Error("Invalid session_work_plans row");
      }
      plans.set(planId, { sessionId, plan: { status, tasks: [] } });
    }

    const taskRows = await db.all<unknown[]>(sql`
      SELECT ${textBytes("plan_id")}, ${textBytes("title")}, ${textBytes("criterion")},
             ${textBytes("status")}, ${textBytes("status_reason")},
             typeof(position) = 'integer' AND position >= 0 AS valid_position
      FROM session_work_tasks AS w
      WHERE project_id = ${projectId} ORDER BY plan_id, position`);
    for (const row of taskRows) {
      const [planId, title, criterion, status, statusReason, validPosition] =
        row.map(decodeColumn);
      const parent = typeof planId === "string" && plans.get(planId);
      if (
        !parent ||
        row.length !== 6 ||
        validPosition !== 1 ||
        typeof title !== "string" ||
        !nullableText(criterion) ||
        !isTaskStatus(status) ||
        !nullableText(statusReason)
      ) {
        throw new Error("Invalid session_work_tasks row");
      }
      parent.plan.tasks.push({ title, criterion, status, statusReason });
    }
  } catch (error) {
    // The query wrapper's message quotes parameters; only the underlying read can deny egress.
    const failure = error instanceof DrizzleQueryError ? error.cause : error;
    if (isD2aEgressDenied(failure)) return { kind: "denied" };
    throw error;
  }

  const bySession = new Map<string, ExportedTaskPlan[]>();
  for (const { sessionId, plan } of plans.values()) {
    if (!plan.tasks.length) continue;
    const group = bySession.get(sessionId);
    if (group) group.push(plan);
    else bySession.set(sessionId, [plan]);
  }
  return { kind: "ok", bySession };
}
