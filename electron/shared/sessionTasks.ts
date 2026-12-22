/**
 * Release B SessionTasks data types (DR-RB-5). The canonical transition and
 * completion rules live in grimodex-db's session_work module.
 * Persisted done_by can be agent, author, or main (Q100).
 */
import type { AnalysisReadBasisEntryV1 } from "./agentRunTypes.js";

export const WORK_TASK_STATUSES = [
  "ready",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
] as const;

export type WorkTaskStatus = (typeof WORK_TASK_STATUSES)[number];

export interface WorkTask {
  readonly taskId: string;
  readonly title: string;
  readonly criterion?: string;
  readonly expectsWrite: boolean;
  readonly status: WorkTaskStatus;
}

/**
 * Minimal task shape frozen into an internal run/approval contract (DR-RB-5).
 * Task text is passed to the AI as stored, including names of entries hidden
 * after the text was written (Q100).
 */
export interface TaskContractSnapshotV1 {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly title: string;
  readonly criterion?: string;
  readonly expectsWrite: boolean;
}

/** Bundles the A3 read-basis entries of one run (DR-RB-5). */
export interface AnalysisReadBasisV1 {
  readonly consistencyModel: "capture-on-first-read";
  readonly runId: string;
  readonly entries: readonly AnalysisReadBasisEntryV1[];
}
