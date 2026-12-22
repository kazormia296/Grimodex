import {
  narrativeExtractionListRedecidableProposals,
  narrativeExtractionReapproveAppliedProposals,
  type RedecidableProposalItem,
  type ReapproveAppliedProposalSkipReasonCode,
  type ReapproveAppliedProposalsPayload,
  type ReapproveAppliedProposalsResult,
} from "@/application/narrative-extraction/nativeApi";

/** Bulk approve takes 1..4096 targets (Native: `BULK_APPROVE_MAX_TARGETS`). */
export const CHRONICLE_BULK_APPROVE_MAX_TARGETS = 4096;

/** Reapprove takes 1..200 targets per command (Native: `REAPPROVE_MAX_TARGETS`). */
export const CHRONICLE_REAPPROVE_MAX_TARGETS = 200;

export type LoadRedecidableProposalsResult =
  | {
      readonly stopped: false;
      readonly items: readonly RedecidableProposalItem[];
    }
  | { readonly stopped: true };

export async function loadAllRedecidableProposals(
  projectId: string,
  isCurrent: () => boolean,
): Promise<LoadRedecidableProposalsResult> {
  const items: RedecidableProposalItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  if (!isCurrent()) return { stopped: true };
  while (true) {
    const page = await narrativeExtractionListRedecidableProposals({
      projectId,
      limit: 50,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!isCurrent()) return { stopped: true };
    const { nextCursor } = page;
    if (nextCursor !== null) {
      if (page.items.length === 0) {
        throw new Error("Empty redecidable proposal page has a next cursor");
      }
      if (seenCursors.has(nextCursor)) {
        throw new Error("Repeated redecidable proposal cursor");
      }
      seenCursors.add(nextCursor);
    }
    items.push(...page.items);
    if (nextCursor === null) return { stopped: false, items };
    cursor = nextCursor;
  }
}

type RemovalSource = NonNullable<RedecidableProposalItem["removedVia"]>;

export interface RemovalSummary {
  readonly byRemovedVia: readonly {
    readonly removedVia: RemovalSource;
    readonly count: number;
  }[];
  readonly unknownCount: number;
  readonly oldestRejectedAt: string | null;
}

export function summarizeRemovals(
  items: readonly RedecidableProposalItem[],
): RemovalSummary {
  const counts = new Map<RemovalSource, number>();
  let unknownCount = 0;
  let oldestRejectedAt: string | null = null;
  let oldestTime = Infinity;
  for (const { removedVia, rejectedAt } of items) {
    if (removedVia === null) {
      unknownCount++;
    } else {
      counts.set(removedVia, (counts.get(removedVia) ?? 0) + 1);
    }
    const time = Date.parse(rejectedAt);
    if (time < oldestTime) {
      oldestTime = time;
      oldestRejectedAt = rejectedAt;
    }
  }
  const byRemovedVia = Array.from(counts, ([removedVia, count]) => ({
    removedVia,
    count,
  })).sort((a, b) => b.count - a.count);
  return { byRemovedVia, unknownCount, oldestRejectedAt };
}

export interface ReapproveInChunksResult {
  readonly approved: number;
  readonly skipped: readonly {
    readonly proposalId: string;
    readonly reason: ReapproveAppliedProposalSkipReasonCode;
  }[];
  readonly failed: ReapproveAppliedProposalsResult["failed"];
  readonly stopped: boolean;
  /** Targets in chunks that were never sent. */
  readonly unprocessed: number;
  /** Present when an IPC call rejected, with the original rejection value. */
  readonly error?: unknown;
}

export async function reapproveInChunks(
  projectId: string,
  targets: ReapproveAppliedProposalsPayload["targets"],
  isCurrent: () => boolean,
): Promise<ReapproveInChunksResult> {
  let approved = 0;
  const skipped: ReapproveInChunksResult["skipped"][number][] = [];
  const failed: ReapproveInChunksResult["failed"][number][] = [];
  let sent = 0;
  let stopped = false;
  while (sent < targets.length && !stopped) {
    if (!isCurrent()) {
      stopped = true;
      break;
    }
    const chunk = targets.slice(sent, sent + CHRONICLE_REAPPROVE_MAX_TARGETS);
    sent += chunk.length;
    let result: ReapproveAppliedProposalsResult;
    try {
      result = await narrativeExtractionReapproveAppliedProposals({
        projectId,
        targets: chunk,
      });
    } catch (error) {
      return {
        approved,
        skipped,
        failed,
        stopped: true,
        unprocessed: targets.length - sent,
        error,
      };
    }
    approved += result.approved.length;
    for (const { proposalId, reasons } of result.skipped) {
      if (reasons.includes("already-approved")) {
        approved++;
      } else {
        for (const reason of reasons) skipped.push({ proposalId, reason });
      }
    }
    failed.push(...result.failed);
    stopped = result.stopped;
  }
  return {
    approved,
    skipped,
    failed,
    stopped,
    unprocessed: targets.length - sent,
  };
}
