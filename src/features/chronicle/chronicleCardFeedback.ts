import type { ChronicleBatchApplyResult } from "./chronicleBatchApply";
import type { ChronicleProposalActionResult } from "./extraction/chronicleProposalActions";

interface CardFeedback<Action> {
  readonly result: ChronicleProposalActionResult;
  readonly action: Action;
}

function isImported(result: ChronicleProposalActionResult): boolean {
  return result.kind === "applied" || result.kind === "already-applied";
}

export function isChronicleImportUnconfirmed(
  entry: CardFeedback<unknown> | undefined,
): boolean {
  return entry?.result.kind === "failed" && entry.result.applied === "unknown";
}

export function rememberChronicleBatchResults<Action>(
  previous: ReadonlyMap<string, CardFeedback<Action>>,
  batch: ChronicleBatchApplyResult,
  action: Action,
): ReadonlyMap<string, CardFeedback<Action>> {
  const next = new Map(previous);
  for (const {
    ref: { proposalId },
    result,
  } of batch.items) {
    if (result.kind === "stopped" || result.kind === "candidate-events")
      continue;
    if (result.kind === "confirmation-pending") {
      next.set(proposalId, {
        action,
        result: { ...result.failure, applied: "unknown", retry: "reload" },
      });
    } else if (isImported(result)) {
      next.delete(proposalId);
    } else {
      next.set(proposalId, { action, result });
    }
  }
  return next;
}

export function discardAppliedChronicleCardResults<Action>(
  previous: ReadonlyMap<string, CardFeedback<Action>>,
  appliedIds: readonly string[],
): ReadonlyMap<string, CardFeedback<Action>> {
  let next: Map<string, CardFeedback<Action>> | undefined;
  for (const id of appliedIds) {
    const entry = previous.get(id);
    if (!entry || isImported(entry.result)) continue;
    next ??= new Map(previous);
    next.delete(id);
  }
  return next ?? previous;
}
