import {
  decideStructureHealthFinding,
  type StructureHealthDecideOutcome,
  type StructureHealthDecision,
} from "@/lib/structureHealth";

/** 「あとで確認」の期限の選び（N5）。日付は選ばせない。 */
export type SnoozeChoice = "week" | "month";

/**
 * 保留の期限を、画面の時計で作る（ミリ秒）。1 週間後は +7 日。1 か月後は翌月の同じ日で、
 * 翌月に同じ日が無い時（1 月 31 日など）は翌月の最後の日にそろえる。時刻は変えない。
 * 上限は置かない。過去の期限は Native が拒み、画面は N2 を出す。
 */
export function snoozeDeadlineMs(
  choice: SnoozeChoice,
  clock: () => Date = () => new Date(),
): number {
  const next = new Date(clock().getTime());
  if (choice === "week") {
    next.setDate(next.getDate() + 7);
  } else {
    const day = next.getDate();
    next.setDate(1);
    next.setMonth(next.getMonth() + 1);
    const lastDay = new Date(
      next.getFullYear(),
      next.getMonth() + 1,
      0,
    ).getDate();
    next.setDate(Math.min(day, lastDay));
  }
  return next.getTime();
}

export interface RecordStructureHealthDecisionInput {
  readonly projectId: string;
  /** 一覧の系譜（開いた時点の値）。 */
  readonly lineage: string;
  /** 注意の ID と版。ID は判断の呼び出しの引数としてだけ使い、画面には出さない。 */
  readonly finding: { readonly findingId: string; readonly version: number };
  readonly decision: StructureHealthDecision;
  /** decision が snooze の時だけ必要。 */
  readonly snoozeChoice?: SnoozeChoice;
  /** 時計（試験で差し替える）。 */
  readonly clock?: () => Date;
}

/** 注意への判断を記録する。期限は snooze の時だけ付け、ほかの判断には付けない。 */
export async function recordStructureHealthDecision(
  input: RecordStructureHealthDecisionInput,
): Promise<StructureHealthDecideOutcome> {
  let untilMs: number | undefined;
  if (input.decision === "snooze") {
    if (input.snoozeChoice === undefined) {
      throw new Error("A snooze needs a deadline choice.");
    }
    untilMs = snoozeDeadlineMs(input.snoozeChoice, input.clock);
  }
  return decideStructureHealthFinding({
    projectId: input.projectId,
    findingId: input.finding.findingId,
    expectedVersion: input.finding.version,
    expectedLineage: input.lineage,
    decision: input.decision,
    untilMs,
  });
}
