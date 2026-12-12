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
    // Check stored parent IDs before Native TEXT replacement can make distinct IDs match.
    const planRows = await db.all<unknown[]>(sql`
      SELECT plan_id, chat_session_id, status,
             typeof(plan_id) = 'text' AND typeof(chat_session_id) = 'text'
               AND typeof(status) = 'text' AND typeof(created_at) = 'text'
               AND EXISTS (SELECT 1 FROM chat_sessions s
                           WHERE s.id = p.chat_session_id AND s.project_id = p.project_id) AS valid_row
      FROM session_work_plans p
      WHERE project_id = ${projectId} ORDER BY created_at, plan_id`);
    for (const row of planRows) {
      const [planId, sessionId, status, validRow] = row;
      if (
        row.length !== 4 ||
        validRow !== 1 ||
        typeof planId !== "string" ||
        plans.has(planId) ||
        typeof sessionId !== "string" ||
        (status !== "active" && status !== "closed")
      ) {
        throw new Error("Invalid session_work_plans row");
      }
      plans.set(planId, { sessionId, plan: { status, tasks: [] } });
    }

    const taskRows = await db.all<unknown[]>(sql`
      SELECT plan_id, title, criterion, status, status_reason,
             typeof(task_id) = 'text' AND typeof(plan_id) = 'text' AND typeof(title) = 'text'
               AND typeof(criterion) IN ('null', 'text') AND typeof(status) = 'text'
               AND typeof(status_reason) IN ('null', 'text')
               AND typeof(position) = 'integer' AND position >= 0
               AND EXISTS (SELECT 1 FROM session_work_plans p
                           WHERE p.plan_id = t.plan_id AND p.project_id = t.project_id) AS valid_row
      FROM session_work_tasks t
      WHERE project_id = ${projectId} ORDER BY plan_id, position, task_id`);
    for (const row of taskRows) {
      const [planId, title, criterion, status, statusReason, validRow] = row;
      const parent = typeof planId === "string" && plans.get(planId);
      if (
        !parent ||
        row.length !== 6 ||
        validRow !== 1 ||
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
