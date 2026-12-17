import type {
  ChronicleEventHint,
  SceneProposalChronicleState,
  SceneProposalDuplicateSuspicion,
  SceneProposalItem,
  SceneProposalReasonCode,
  SceneProposalRelatedUse,
  SceneProposalReviewState,
  SceneProposalSourceState,
} from "@/application/narrative-extraction/nativeApi";
import type { ProbableDuplicateChoice } from "@/features/chronicle/chronicleExtractionStore";
import type { ChronicleProposalActionResult } from "@/features/chronicle/extraction/chronicleProposalActions";

/** `t(key, defaultValue, values)` from react-i18next. */
export type InterpretationTranslate = (
  key: string,
  defaultValue: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

/**
 * SRA/1 S3・S4: the states Native returned for a proposal of the Scene, as
 * author-facing text. The only place where these codes become words. The
 * screen never computes a state; an unknown code reads as "不明".
 *
 * S6: no word of the internal vocabulary (NIR / IR / Revision) reaches the
 * screen.
 */

const PREFIX = "editor.sceneDetail.interpretation";

const REVIEW: Readonly<
  Record<SceneProposalReviewState, readonly [string, string]>
> = {
  unreviewed: [`${PREFIX}.review.unreviewed`, "未確認"],
  approved: [`${PREFIX}.review.approved`, "承認済み"],
  rejected: [`${PREFIX}.review.rejected`, "却下"],
  held: [`${PREFIX}.review.held`, "保留"],
  deferred: [`${PREFIX}.review.deferred`, "見送り"],
  other: [`${PREFIX}.review.other`, "そのほか"],
};

const SOURCE: Readonly<
  Record<SceneProposalSourceState, readonly [string, string]>
> = {
  fresh: [`${PREFIX}.source.fresh`, "最新"],
  stale: [`${PREFIX}.source.stale`, "場面が変わりました"],
  unknown: [`${PREFIX}.source.unknown`, "確認できません"],
};

const CHRONICLE: Readonly<
  Record<SceneProposalChronicleState, readonly [string, string]>
> = {
  "not-applied": [`${PREFIX}.chronicle.notApplied`, "未取り込み"],
  applied: [`${PREFIX}.chronicle.applied`, "取り込み済み"],
};

/**
 * Why a proposal stays out of 関連する過去シーン whatever Scene is being
 * written (Native's static judgement, shown as is).
 */
const RELATED_REASON: Readonly<
  Record<SceneProposalReasonCode, readonly [string, string]>
> = {
  "not-approved": [
    `${PREFIX}.relatedReason.notApproved`,
    "まだ承認されていません",
  ],
  "material-unavailable": [
    `${PREFIX}.relatedReason.materialUnavailable`,
    "元の資料を読めません",
  ],
  "binding-invalid": [
    `${PREFIX}.relatedReason.bindingInvalid`,
    "提案と根拠の結び付きを確認できません",
  ],
  secret: [`${PREFIX}.relatedReason.secret`, "「秘密」の印が付いています"],
  "contract-unclassified": [
    `${PREFIX}.relatedReason.contractUnclassified`,
    "利用できるかどうかが分類されていません",
  ],
  "scope-control-unclassified": [
    `${PREFIX}.relatedReason.scopeControlUnclassified`,
    "範囲の扱いが分類されていません",
  ],
  "material-authority-unavailable": [
    `${PREFIX}.relatedReason.materialAuthorityUnavailable`,
    "資料の権限を確認できません",
  ],
  "scope-unresolved": [
    `${PREFIX}.relatedReason.scopeUnresolved`,
    "根拠の場面に範囲（Scope）が設定されていません",
  ],
  "scope-unsupported": [
    `${PREFIX}.relatedReason.scopeUnsupported`,
    "根拠が複数の場面にまたがるなど、範囲を決められません",
  ],
  "evidence-mismatch": [
    `${PREFIX}.relatedReason.evidenceMismatch`,
    "根拠の引用が場面と合いません",
  ],
  "source-stale": [
    `${PREFIX}.relatedReason.sourceStale`,
    "根拠の場面が変わっています",
  ],
  "source-unverified": [
    `${PREFIX}.relatedReason.sourceUnverified`,
    "根拠の場面を確認できません",
  ],
  "scene-dependent": [
    `${PREFIX}.relatedReason.sceneDependent`,
    "書いている場面によって使われ方が変わります",
  ],
};

function lookup<K extends string>(
  table: Readonly<Record<K, readonly [string, string]>>,
  key: K,
  t: InterpretationTranslate,
  unknown: readonly [string, string],
): string {
  const entry = (table as Readonly<Record<string, readonly [string, string]>>)[
    key
  ];
  const [id, fallback] = entry ?? unknown;
  return t(id, fallback);
}

const UNKNOWN_STATE = [`${PREFIX}.unknownState`, "不明"] as const;

export function reviewStateText(
  state: SceneProposalReviewState,
  t: InterpretationTranslate,
): string {
  return lookup(REVIEW, state, t, UNKNOWN_STATE);
}

export function sourceStateText(
  state: SceneProposalSourceState,
  t: InterpretationTranslate,
): string {
  return lookup(SOURCE, state, t, UNKNOWN_STATE);
}

export function chronicleStateText(
  state: SceneProposalChronicleState,
  t: InterpretationTranslate,
): string {
  return lookup(CHRONICLE, state, t, UNKNOWN_STATE);
}

/** A sentence when a duplicate is suspected, else `null`. */
export function duplicateNoteText(
  suspicion: SceneProposalDuplicateSuspicion,
  t: InterpretationTranslate,
): string | null {
  return suspicion === "probable"
    ? t(`${PREFIX}.duplicate`, "同じ出来事が年表にあるかもしれません")
    : null;
}

/**
 * S4: the note for a proposal that stays out of 関連する過去シーン.
 * `null` while nothing but "not approved yet" holds it back: that is the
 * normal state before the author decides, and approving it changes it. Native
 * decides; the screen only words the codes it returned.
 */
export function relatedUseNote(
  relatedUse: SceneProposalRelatedUse,
  t: InterpretationTranslate,
): { readonly head: string; readonly reasons: readonly string[] } | null {
  if (relatedUse.likely) return null;
  const lasting = relatedUse.reasons.filter(
    (reason) => reason !== "not-approved",
  );
  if (lasting.length === 0) return null;
  return {
    head: t(`${PREFIX}.relatedNone`, "関連する過去シーンには使われません"),
    reasons: lasting.map((reason) =>
      lookup(RELATED_REASON, reason, t, UNKNOWN_STATE),
    ),
  };
}

/**
 * U4a（利用者が決めた文、問375）: why a chronicle event may be the same as the
 * proposal. The wording is fixed; an unknown code reads as "不明".
 */
const EVENT_REASON: Readonly<
  Record<ChronicleEventHint["reasons"][number], readonly [string, string]>
> = {
  "same-title": [`${PREFIX}.eventReason.sameTitle`, "同じ題"],
  "same-imported-title": [
    `${PREFIX}.eventReason.sameImportedTitle`,
    "取り込んだ時の題と同じ",
  ],
  "same-quote": [`${PREFIX}.eventReason.sameQuote`, "同じ引用"],
  "previously-same": [
    `${PREFIX}.eventReason.previouslySame`,
    "前に『同じ』と答えた",
  ],
  "previously-different": [
    `${PREFIX}.eventReason.previouslyDifferent`,
    "前に違うと答えた",
  ],
};

export function eventReasonText(
  reason: ChronicleEventHint["reasons"][number],
  t: InterpretationTranslate,
): string {
  return lookup(EVENT_REASON, reason, t, UNKNOWN_STATE);
}

/**
 * RA7 / 問 128: the proposals of the loaded pages that Native says can be
 * approved again. The count shown before the press is this list's length.
 * Native judges again before it writes.
 */
export function reapprovalTargets(items: readonly SceneProposalItem[]) {
  return items
    .filter((item) => item.reapproval.available)
    .map((item) => ({
      runId: item.runId,
      proposalId: item.proposalId,
      revisionId: item.revisionId,
    }));
}

type DuplicateReview = Extract<
  ChronicleProposalActionResult,
  { kind: "duplicate-review-required" }
>;

export type SceneCardAction =
  | { readonly kind: "approve" | "apply" | "reload" }
  | { readonly kind: "decide"; readonly decision: "rejected" | "held" }
  | {
      readonly kind: "resolve";
      readonly review: DuplicateReview;
      readonly choice: ProbableDuplicateChoice;
      /**
       * With one row on screen, 「同じ」 sends that row's number (both fields), and 「作る」
       * sends it as a different event; otherwise neither.
       */
      readonly candidateEventIds?: readonly string[];
      readonly existingEventId?: string;
    }
  | {
      /** U4c: an answer to the candidate rows; the numbers are the rows on screen. */
      readonly kind: "resolve-candidates";
      readonly choice: ProbableDuplicateChoice;
      readonly candidateEventIds: readonly string[];
      readonly existingEventId?: string;
    };

export interface SceneCardResult {
  readonly action: SceneCardAction;
  readonly result: ChronicleProposalActionResult;
}

interface SceneCardButton {
  readonly label: string;
  readonly action: SceneCardAction;
}

export function currentSceneCardResult(
  item: SceneProposalItem,
  result: ChronicleProposalActionResult,
): ChronicleProposalActionResult | null {
  // "Approved, import waits on settings" holds while Native still lists the
  // proposal as approved and not imported. Once it is decided otherwise (the
  // dialog held it) the card's own states already say what holds. The
  // revision is not compared: approval itself moves a proposal to a child one.
  if (
    result.kind === "approved-not-applied" &&
    (item.reviewState !== "approved" || item.chronicleState !== "not-applied")
  )
    return null;
  if (
    (result.kind === "duplicate-review-required" ||
      (result.kind === "failed" && result.retry !== "reload")) &&
    (result.ref.revisionId !== item.revisionId ||
      result.ref.runId !== item.runId)
  ) {
    return { kind: "stale", ref: result.ref };
  }
  return result;
}

/** One chronicle event the card shows as a row, with its title. */
export interface SceneCandidateRow {
  readonly hint: ChronicleEventHint;
  readonly title: string;
}

/**
 * The rows the card shows: the existing events whose titles are known, in Native's order.
 * SceneEventCandidates draws these, and the duplicate choices take their numbers from
 * them, so every number sent is a row on screen.
 */
export function sceneCandidateRows(
  item: SceneProposalItem,
  titles: ReadonlyMap<string, string> | null,
): readonly SceneCandidateRow[] {
  if (item.chronicleState !== "not-applied") return [];
  return sceneCandidateRowsOf(item.existingEvents, titles);
}

/** The rows of some chronicle events: the ones whose titles are known. */
export function sceneCandidateRowsOf(
  hints: readonly ChronicleEventHint[],
  titles: ReadonlyMap<string, string> | null,
): readonly SceneCandidateRow[] {
  if (!titles) return [];
  return hints.flatMap((hint) => {
    const title = titles.get(hint.eventId);
    return title === undefined ? [] : [{ hint, title }];
  });
}

/**
 * U4c: the answers to the candidate rows show only where the card asks no
 * question of its own (its duplicate choices, a reload) and still acts on the
 * item. The states where the card offers no action get no answer either.
 */
export function candidateAnswersOpen(
  item: SceneProposalItem,
  entry: SceneCardResult | undefined,
) {
  if (
    item.rejectedBy === "event-removed" ||
    item.reapproval.available ||
    item.reviewState === "other"
  )
    return false;
  const result = entry && currentSceneCardResult(item, entry.result);
  if (result?.kind === "stale" || result?.kind === "duplicate-review-required")
    return false;
  if (result?.kind === "failed") {
    if (result.retry === "reload") return false;
    // A failed duplicate choice of the card shows its own three choices.
    if (result.retry === "duplicate-choice" && entry?.action.kind === "resolve")
      return false;
  }
  return true;
}

function duplicateButtons(
  review: DuplicateReview,
  rows: readonly SceneCandidateRow[],
): SceneCardButton[] {
  // With one row on screen, 「同じ」 carries that row's number as the existing event, and 「作る」
  // carries it as a different event, as the chronicle's card does. With no row, or two or more,
  // no choice carries a number as before; 「作る」 carries none for a row whose id is empty.
  const onlyRow = rows.length === 1 ? rows[0] : undefined;
  const differentId =
    onlyRow !== undefined && onlyRow.hint.eventId !== ""
      ? onlyRow.hint.eventId
      : undefined;
  return (["create-as-new", "skip-as-same", "hold"] as const).map((choice) => ({
    label: `choices.${choice}`,
    action:
      choice === "skip-as-same" && onlyRow !== undefined
        ? {
            kind: "resolve",
            review,
            choice,
            candidateEventIds: [onlyRow.hint.eventId],
            existingEventId: onlyRow.hint.eventId,
          }
        : choice === "create-as-new" && differentId !== undefined
          ? {
              kind: "resolve",
              review,
              choice,
              candidateEventIds: [differentId],
            }
          : { kind: "resolve", review, choice },
  }));
}

export function sceneCardButtons(
  item: SceneProposalItem,
  entry: SceneCardResult | undefined,
  titles: ReadonlyMap<string, string> | null,
): SceneCardButton[] {
  if (
    item.chronicleState !== "not-applied" ||
    item.rejectedBy === "event-removed" ||
    item.reapproval.available ||
    item.reviewState === "other"
  )
    return [];

  const result = entry && currentSceneCardResult(item, entry.result);
  const rows = sceneCandidateRows(item, titles);
  if (result?.kind === "duplicate-review-required")
    return duplicateButtons(result, rows);
  if (result?.kind === "stale")
    return [{ label: "reload", action: { kind: "reload" } }];
  if (entry && result?.kind === "failed") {
    switch (result.retry) {
      case "reload":
        return [{ label: "reload", action: { kind: "reload" } }];
      case "approve":
        return [{ label: "retryApprove", action: { kind: "approve" } }];
      case "apply-only":
        return item.reviewState === "approved"
          ? [{ label: "retryApply", action: { kind: "apply" } }]
          : [{ label: "reload", action: { kind: "reload" } }];
      case "record-decision":
        return entry.action.kind === "decide"
          ? [{ label: "retryDecision", action: entry.action }]
          : [];
      case "duplicate-choice":
        if (entry.action.kind !== "resolve") return [];
        return duplicateButtons(
          {
            ...entry.action.review,
            ref: {
              ...entry.action.review.ref,
              revisionId: result.ref.revisionId,
            },
            approvalRecorded: result.approvalRecorded === true,
          },
          rows,
        );
      case "reextract-or-reject":
        return item.reviewState === "rejected"
          ? []
          : [
              {
                label: "reject",
                action: { kind: "decide", decision: "rejected" },
              },
            ];
    }
  }
  if (item.reviewState === "approved") {
    return [{ label: "add", action: { kind: "apply" } }];
  }
  const buttons: SceneCardButton[] = [
    { label: "approveAndApply", action: { kind: "approve" } },
  ];
  // The approval path returns a review bound to the proposal set.
  if (item.probableDuplicate === "probable") return buttons;
  if (item.reviewState !== "rejected") {
    buttons.push({
      label: "reject",
      action: { kind: "decide", decision: "rejected" },
    });
  }
  if (item.reviewState !== "held" && item.reviewState !== "deferred") {
    buttons.push({
      label: "hold",
      action: { kind: "decide", decision: "held" },
    });
  }
  return buttons;
}
