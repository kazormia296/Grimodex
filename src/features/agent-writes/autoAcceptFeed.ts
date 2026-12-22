import { setProseProposalHandler } from "@/features/concurrency/externalWriteFeed";
import { loadAllProposedProse } from "@/features/agent-writes/prose";
import { autoApplyProseProposal } from "@/features/agent-writes/autoApplyProse";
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
 * enqueue (applied, deferred, finalized elsewhere, or already in flight);
 * false if it should fall back to manual review
 * (unsupported mode, file-backed, error). A row that was not applied stays
 * `proposed` and is marked so that opening its scene shows the diff.
 */
async function applyOne(
  proposal: PendingProseProposal,
  projectId: string,
  isAuthoritative: () => boolean,
  checkAutoAccept = false,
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
  if (checkAutoAccept && !(await isAutoAcceptEnabled(projectId))) return false;
  if (!isAuthoritative() || !isHeadlessAppliable(proposal)) return false;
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
    return false;
  } finally {
    inFlight.delete(proposal.stagingId);
  }
}

let registered = false;

/** Register the live poller handler once (idempotent). */
export function setupAutoAcceptProseConsumer(): void {
  if (registered) return;
  registered = true;
  setProseProposalHandler((proposal, projectId, isAuthoritative = () => true) =>
    applyOne(proposal, projectId, isAuthoritative, true),
  );
}

/** Sweep the proposed-prose backlog for a project (call on project open). */
export async function drainProposedProse(
  projectId: string,
  isAuthoritative: () => boolean = () => true,
): Promise<void> {
  if (!isAuthoritative()) return;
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
  let consumed = 0;
  for (const proposal of proposals) {
    if (!isAuthoritative()) return;
    if (await applyOne(proposal, projectId, isAuthoritative)) {
      consumed += 1;
    } else {
      if (!isAuthoritative()) return;
      // live poller (externalWriteFeed) と同じ not-applied フォールバック:
      // 適用できなかった行 (stale-base-version / unsupported-mode / エラー等)
      // は diff レビュー導線 (proseStagingStore) へ enqueue する。これが無いと、
      // auto-accept ON の headless-appliable 行はシーンを開いた時の再ロード
      // (useAgentProseStaging) でも suppress され、「適用もされず diff にも
      // 出ない」サイレント孤児になる。store は単一 pending なので複数 blocked
      // 時は最後の 1 件だけ残る — 残りは、シーンを開いた時の再ロードが最新
      // proposed 行を 1 件 surface し (stale 行は suppression 対象外)、以降は
      // useAgentProseStaging の accept/reject 後チェーン再ロードが次の行を
      // 順に enqueue する。つまり blocked 行はユーザーが順に処理する前提の
      // 逐次到達で、この enqueue はその起点 (最初の 1 件) を保証する。
      useProseStagingStore.getState().enqueue(proposal);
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
