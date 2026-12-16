/**
 * U4d（場面の節）の「前と同じ扱いにする」。件数は、この場面の全頁を読み終えた後にだけ作り、
 * 押した時は、数えた提案を一件ずつ読み直して、数えた時と同じものだけを書く。判定と文言は年表側
 * （`chronicleSameBatch.ts`）と共用する。書込みは場面の行の「同じ」と同じ入口
 * （`resolveChronicleProposalCandidates`）だけを使う。描画はしない（パネルが画面を持つ）。
 */
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import {
  sameAsBeforeEventId,
  sameCandidateIds,
} from "@/features/chronicle/chronicleSameBatch";
import {
  getChronicleProposalActionTarget,
  resolveChronicleProposalCandidates,
  type ChronicleProposalActionRef,
  type ChronicleProposalActionResult,
} from "@/features/chronicle/extraction/chronicleProposalActions";
import { refreshChronicleReviewAfterSceneWrite } from "@/features/chronicle/refreshChronicleReviewAfterSceneWrite";
import {
  candidateAnswersOpen,
  currentSceneCardResult,
  sceneCandidateRowsOf,
  type SceneCardAction,
  type SceneCardResult,
} from "./sceneProposalPresentation";
import { collectSceneProposals } from "./useSceneProposals";
import { readEventTitles } from "./useSceneEventTitles";

/** One proposal the press may write, with the numbers the count was made with. */
export interface SceneSameTarget {
  readonly proposalId: string;
  readonly item: SceneProposalItem;
  readonly ref: ChronicleProposalActionRef;
  /** 「同じ」の番号：前に「同じ」と答えた、ただ一つの出来事。 */
  readonly eventId: string;
  /** Every chronicle event the proposal has as a candidate (compared on the re-read). */
  readonly hintIds: readonly string[];
  /** The candidate rows on screen (the events whose titles are known): the numbers sent. */
  readonly rowIds: readonly string[];
}

/**
 * `unavailable` when the list was not read to its end, the titles could not be read, or a
 * target could not be read. Nothing is shown then: a partial count is never shown.
 */
export type SceneSameRead =
  | { readonly kind: "ready"; readonly targets: readonly SceneSameTarget[] }
  | { readonly kind: "unavailable" };

export interface SceneSameCounts {
  readonly written: number;
  readonly stale: number;
  readonly failed: number;
  /** False when the list could not be read again after the writes: the list shown may be out of date. */
  readonly refreshed: boolean;
}

type ActionTargetRead = Extract<
  Awaited<ReturnType<typeof getChronicleProposalActionTarget>>,
  { readonly kind: "target" }
>;

interface Standing {
  readonly eventId: string;
  readonly hintIds: readonly string[];
  readonly rowIds: readonly string[];
}

const UNAVAILABLE: SceneSameRead = { kind: "unavailable" };

/**
 * The one judgement the count and the press both use (the year side's `answerSameItem`):
 * the answer for the current revision comes from the target's latest decision, then
 * `sameAsBeforeEventId` runs on the target's own candidates. Null when it is not a target.
 */
function standingOf(
  ref: ChronicleProposalActionRef,
  proposal: ActionTargetRead["target"]["proposal"],
  titles: ReadonlyMap<string, string>,
): Standing | null {
  const latest = proposal.latestDecision;
  const currentChoice =
    latest &&
    latest.proposalId === ref.proposalId &&
    latest.revisionId === ref.revisionId
      ? latest.decisionJson?.probableDuplicateChoice
      : null;
  const hints = proposal.existingEvents ?? [];
  const eventId = sameAsBeforeEventId({
    unapplied: proposal.application === null,
    currentChoice: typeof currentChoice === "string" ? currentChoice : null,
    candidates: hints,
  });
  if (eventId === null) return null;
  const rows = sceneCandidateRowsOf(hints, titles);
  if (!rows.some((row) => row.hint.eventId === eventId)) return null;
  return {
    eventId,
    hintIds: hints.map((hint) => hint.eventId),
    rowIds: rows.map((row) => row.hint.eventId),
  };
}

/**
 * Whether the list data of a proposal can make it a target: the one same-as-before judgement
 * on the list's own candidates (no current answer is known there, so this only narrows).
 */
function listMayBeTarget(item: SceneProposalItem): boolean {
  return (
    sameAsBeforeEventId({
      unapplied: item.chronicleState === "not-applied",
      currentChoice: null,
      candidates: item.existingEvents,
    }) !== null
  );
}

/**
 * Reads the proposals the scene's press may write. The whole list is read first (the list
 * has no page limit; it ends at its last page). The chronicle titles are read once. A
 * proposal is read further only when its list data already has exactly one "same" and no
 * "different"; its own target then decides. A stop, a failed read, or unreadable titles gives
 * `unavailable`, never a partial count.
 */
export async function readSceneSameTargets({
  projectId,
  sceneId,
  shouldStop,
}: {
  readonly projectId: string;
  readonly sceneId: string;
  readonly shouldStop: () => boolean;
}): Promise<SceneSameRead> {
  try {
    const all = await collectSceneProposals({ projectId, sceneId }, shouldStop);
    if (!all || shouldStop()) return UNAVAILABLE;
    // The titles are read only when the list has a proposal that may be a target.
    if (!all.some(listMayBeTarget)) return { kind: "ready", targets: [] };
    const titles = await readEventTitles(projectId);
    if (!titles || shouldStop()) return UNAVAILABLE;
    const targets: SceneSameTarget[] = [];
    for (const item of all) {
      if (!listMayBeTarget(item)) continue;
      if (shouldStop()) return UNAVAILABLE;
      const ref = {
        projectId,
        runId: item.runId,
        proposalId: item.proposalId,
        revisionId: item.revisionId,
      };
      const loaded = await getChronicleProposalActionTarget(ref);
      if (loaded.kind === "failed") return UNAVAILABLE;
      if (loaded.kind !== "target") continue;
      const standing = standingOf(ref, loaded.target.proposal, titles);
      if (standing !== null) {
        targets.push({ proposalId: item.proposalId, item, ref, ...standing });
      }
    }
    return { kind: "ready", targets };
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * A card's row 「同じ」 is open now, and its last result is neither stale nor failed (the
 * review's F4: such a card is left out until it is reloaded or answered again).
 */
function sameCardOpen(
  item: SceneProposalItem,
  entry: SceneCardResult | undefined,
): boolean {
  if (!candidateAnswersOpen(item, entry)) return false;
  const current = entry && currentSceneCardResult(item, entry.result);
  return current?.kind !== "stale" && current?.kind !== "failed";
}

/** The counted proposals whose card can still take the row answer now. */
export function openSameTargets(
  targets: readonly SceneSameTarget[],
  results: ReadonlyMap<string, SceneCardResult>,
): readonly SceneSameTarget[] {
  return targets.filter((target) =>
    sameCardOpen(target.item, results.get(target.proposalId)),
  );
}

/**
 * One target, read again and written only when it is still the one that was counted: the
 * same "same as before" event, the same candidate rows. Otherwise nothing is written and the
 * target counts as changed. `attempted` says whether the write was called (the list must
 * then be read again even when the answer failed).
 */
async function answerSameTarget(
  target: SceneSameTarget,
  titles: ReadonlyMap<string, string>,
): Promise<{
  readonly result: ChronicleProposalActionResult;
  readonly attempted: boolean;
}> {
  let attempted = false;
  try {
    const loaded = await getChronicleProposalActionTarget(target.ref);
    if (loaded.kind !== "target") return { result: loaded, attempted };
    const standing = standingOf(target.ref, loaded.target.proposal, titles);
    if (
      standing === null ||
      standing.eventId !== target.eventId ||
      !sameCandidateIds(standing.hintIds, target.hintIds) ||
      !sameCandidateIds(standing.rowIds, target.rowIds)
    ) {
      return { result: { kind: "stale", ref: target.ref }, attempted };
    }
    attempted = true;
    // Awaited inside the try: a rejected write is a failed result and the press goes on.
    const result = await resolveChronicleProposalCandidates(
      target.ref,
      "skip-as-same",
      target.rowIds,
      target.eventId,
    );
    return { result, attempted };
  } catch {
    return {
      result: {
        kind: "failed",
        ref: target.ref,
        stage: "target",
        code: "UNKNOWN",
        applied: "unknown",
        approvalRecorded: "unknown",
        retry: "reload",
        evidenceChanged: false,
        changedSceneIds: [],
      },
      attempted,
    };
  }
}

/**
 * The press. Each counted target is answered in turn; `onResult` gets each result so the card
 * shows it as a card's own result would. The chronicle review is refreshed once for the runs
 * that were written, and the list is read once. Returns `null` when the project changed (the
 * screen is no longer the one that was pressed). When the titles cannot be read, nothing is
 * written and every counted target is reported as failed.
 */
export async function runSceneSameBatch({
  projectId,
  targets,
  isProjectCurrent,
  isCurrent,
  onResult,
  reloadList,
}: {
  readonly projectId: string;
  readonly targets: readonly SceneSameTarget[];
  readonly isProjectCurrent: () => boolean;
  readonly isCurrent: () => boolean;
  readonly onResult: (
    proposalId: string,
    result: ChronicleProposalActionResult,
    action: SceneCardAction,
  ) => void;
  readonly reloadList: () => Promise<boolean>;
}): Promise<SceneSameCounts | null> {
  const counts = { written: 0, stale: 0, failed: 0 };
  const writtenRuns = new Set<string>();
  try {
    if (!isProjectCurrent()) return null;
    const titles = await readEventTitles(projectId);
    if (!isProjectCurrent()) return null;
    // Without the titles no target can be checked. Nothing is written, so the list shown is still current.
    if (!titles) {
      return { written: 0, stale: 0, failed: targets.length, refreshed: true };
    }
    for (const target of targets) {
      if (!isProjectCurrent()) return null;
      // The panel is gone: write no more.
      if (!isCurrent()) break;
      const { result, attempted } = await answerSameTarget(target, titles);
      if (attempted) writtenRuns.add(target.ref.runId);
      if (result.kind === "decision-recorded") counts.written += 1;
      else if (result.kind === "failed") counts.failed += 1;
      else counts.stale += 1;
      onResult(target.proposalId, result, {
        kind: "resolve-candidates",
        choice: "skip-as-same",
        candidateEventIds: [...target.rowIds],
        existingEventId: target.eventId,
      });
    }
  } finally {
    // What was written is refreshed even when the press stops early (as the scene batch does).
    await refreshChronicleReviewAfterSceneWrite(projectId, [...writtenRuns]);
  }
  if (!isProjectCurrent() || !isCurrent()) return null;
  const refreshed = await reloadList();
  return { ...counts, refreshed };
}
