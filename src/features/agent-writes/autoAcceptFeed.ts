import { setProseProposalHandler } from "@/features/concurrency/externalWriteFeed";
import { loadAllProposedProse } from "@/features/agent-writes/prose";
import { autoApplyProseProposal } from "@/features/agent-writes/autoApplyProse";
import {
  captureProseOwner,
  getProseAdmission,
  PROSE_ADMISSION_ENABLED,
} from "./proseAdmission";
import { isProseDeferred } from "./proseDeferral";
import {
  isAutoAcceptEnabled,
  isHeadlessAppliable,
  setAutoApplyUnapplied,
} from "@/features/agent-writes/autoAcceptGate";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  useProseStagingStore,
  type PendingProseProposal,
  type ProseWait,
} from "@/features/agent-writes/proseStagingStore";

/**
 * Headless auto-apply consumer for AI body proposals (A2 / Phase 1).
 *
 * Bridges incoming MCP/agent prose proposals to {@link autoApplyProseProposal}
 * — but ONLY when the user has opted in (`ai.autoAcceptBodyProposals`) AND the
 * project's `bodyWrite` policy is on. Off by default, so the human-in-the-loop
 * accept/reject contract is unchanged unless explicitly enabled.
 *
 * Two trigger paths share the same gate + apply logic:
 *  - live: the change-event poller calls the registered handler on each new
 *    `prose.propose` (see setProseProposalHandler in externalWriteFeed).
 *  - backlog: {@link drainProposedProse} sweeps rows that were proposed while
 *    the app was closed (the poller starts at the tail and never sees them).
 */

// Guards against the poller and the backlog drain racing on the same row.
const inFlight = new Set<string>();

/**
 * Apply one proposal. Returns true if the caller should skip the human-review
 * enqueue (applied, deferred, finalized elsewhere, uncertain, or in flight);
 * false for manual review (unsupported mode, file-backed, stale).
 * A row that was not applied stays
 * `proposed` and is marked so that opening its scene shows the diff.
 */
async function applyOne(
  proposal: PendingProseProposal,
  projectId: string,
  isAuthoritative: () => boolean,
  checkAutoAccept = false,
  wait?: ProseWait,
): Promise<boolean> {
  if (!isAuthoritative()) return false;
  try {
    if (await isProseDeferred(projectId, proposal.stagingId)) return true;
  } catch (e) {
    // 印を確認できない行は適用も表示もせず、場面を開き直した時に再確認する。
    debugLog.warn("autoAcceptProse", "deferral lookup failed", errorDetail(e));
    return true;
  }
  if (!isAuthoritative()) return false;
  const enabled = !checkAutoAccept || (await isAutoAcceptEnabled(projectId));
  if (wait) {
    if (!isAuthoritative()) return true;
    const admission = getProseAdmission();
    const { owner, sceneId, stagingId } = wait;
    const facts = {
      enabled,
      appliable: isHeadlessAppliable(proposal),
      deferred: false,
      stale: false,
      sourceAllowsAuto: admission.sourceAllowsAuto(owner, sceneId, proposal),
    };
    const claim = admission.claimAuto(wait, facts);
    if (!claim) {
      const decision = admission.decide(wait, facts);
      if (decision === "read" || decision === "manual")
        admission.keepManual(owner, sceneId, stagingId);
      return true;
    }
    let settlement: "finished" | "released" | "unapplied" = "unapplied";
    try {
      const result = await autoApplyProseProposal(proposal, isAuthoritative);
      if (result.applied || result.reason === "already-finalized")
        settlement = "finished";
      else if (
        result.reason === "deferred" ||
        result.reason === "authority-changed"
      )
        settlement = "released";
    } catch {
      debugLog.error("autoAcceptProse", "auto-apply failed");
    } finally {
      admission.settleAuto(claim, settlement);
    }
    return true;
  }
  if (!enabled || !isAuthoritative() || !isHeadlessAppliable(proposal))
    return false;
  if (inFlight.has(proposal.stagingId)) return true;
  inFlight.add(proposal.stagingId);
  setAutoApplyUnapplied(proposal.stagingId, false);
  try {
    const outcome = await autoApplyProseProposal(proposal, isAuthoritative);
    if (
      outcome.applied ||
      outcome.reason === "already-finalized" ||
      outcome.reason === "deferred"
    ) {
      return true;
    }
    if (outcome.reason !== "authority-changed") {
      setAutoApplyUnapplied(proposal.stagingId, true);
    }
    debugLog.info(
      "autoAcceptProse",
      `skipped ${proposal.stagingId} (${outcome.reason})`,
    );
    return false;
  } catch (e) {
    debugLog.error("autoAcceptProse", "auto-apply failed", errorDetail(e));
    setAutoApplyUnapplied(proposal.stagingId, true);
    // 適用結果が不明な間は表示せず、場面を開き直す時に照合する。
    return true;
  } finally {
    inFlight.delete(proposal.stagingId);
  }
}

let registered = false;

/** Register the live poller handler once (idempotent). */
export function setupAutoAcceptProseConsumer(): void {
  if (registered) return;
  registered = true;
  setProseProposalHandler(
    (proposal, projectId, isAuthoritative = () => true, wait) => {
      if (PROSE_ADMISSION_ENABLED && !wait) return false;
      return applyOne(proposal, projectId, isAuthoritative, true, wait);
    },
  );
}

/** Sweep the proposed-prose backlog for a project (call on project open). */
export async function drainProposedProse(
  projectId: string,
  isAuthoritative: () => boolean = () => true,
): Promise<void> {
  if (!isAuthoritative()) return;
  const owner = PROSE_ADMISSION_ENABLED && captureProseOwner();
  if (owner !== false && owner?.projectId !== projectId) return;
  const admission = owner && getProseAdmission();
  if (admission) admission.discardStale();
  if (!(await isAutoAcceptEnabled(projectId))) return;
  if (!isAuthoritative()) return;
  let proposals: PendingProseProposal[];
  try {
    proposals = await loadAllProposedProse(projectId);
  } catch (e) {
    debugLog.error("autoAcceptProse", "backlog load failed", errorDetail(e));
    return;
  }
  if (proposals.length === 0) return;
  if (owner && admission) {
    if (!isAuthoritative()) return;
    // 同じ読取で得た行は先頭の処理を始める前にまとめて受け付ける。
    const waits = proposals.map(({ sceneId, stagingId }) =>
      admission.admit(owner, sceneId, stagingId),
    );
    for (const [index, proposal] of proposals.entries()) {
      if (!isAuthoritative()) return;
      const wait = waits[index];
      if (wait)
        await applyOne(proposal, projectId, isAuthoritative, false, wait);
    }
    return;
  }
  let consumed = 0;
  for (const proposal of proposals) {
    if (!isAuthoritative()) return;
    if (await applyOne(proposal, projectId, isAuthoritative)) {
      consumed += 1;
    } else {
      if (!isAuthoritative()) return;
      // 手動確認の列には場面ごとに読込順（古い順）で入れる。
      useProseStagingStore.getState().enqueueArrival(proposal);
    }
  }
  debugLog.info(
    "autoAcceptProse",
    `backlog drained: ${consumed}/${proposals.length} consumed`,
  );
}

/** Test hook: reset the one-time registration + in-flight guard. */
export function resetAutoAcceptProseConsumerForTest(): void {
  registered = false;
  inFlight.clear();
}
