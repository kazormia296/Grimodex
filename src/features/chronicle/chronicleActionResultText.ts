import i18next from "@/lib/i18n";
import type { TFunction } from "i18next";
import type { ChronicleBatchApplyResult } from "./chronicleBatchApply";
import { describeCandidateEventsCount } from "./chronicleBulkApprovalReasons";
import type { ChronicleProposalActionResult } from "./extraction/chronicleProposalActions";

const translations = {
  ja: {
    busy: "別の操作が進行中です。終わってからもう一度押してください。",
    sceneSeparator: "、",
    applied: "年表に取り込みました",
    "already-applied": "すでに年表に入っています",
    "review-only": "承認済み・年表への取り込みは設定で止まっています",
    "engine-disabled": "承認済み・現在は年表への取り込みを利用できません",
    rejected: "却下しました",
    held: "保留しました",
    stale: "この提案の状態が変わりました。一覧を読み直してください",
    duplicate: "同じ出来事が年表にあるかもしれません",
    duplicateReview: "承認する前に選んでください",
    duplicateApply: "承認済み・取り込み待ちです",
    duplicateCandidate: "重複候補：{{name}}",
    failure: {
      target: "提案を読み込めませんでした",
      revision: "編集内容を保存できませんでした",
      decision: "判断を記録できませんでした",
      prepare: "取り込みを準備できませんでした",
      apply: "年表に入れられませんでした",
    },
    approval: {
      yes: "承認済み",
      no: "承認は未記録",
      unknown: "承認を確認できません",
    },
    editUnknown: "編集が保存されたか確認できません",
    importUnknown: "取り込みを確認できません。一覧を読み直してください",
    refreshFailed: "提案の最新の状態を確認できません。一覧を読み直してください",
    evidenceChanged:
      "根拠の場面が変わりました。抽出し直すか、この提案を却下してください",
    evidenceChangedNamed:
      "根拠の場面が変わりました（{{scenes}}）。抽出し直すか、この提案を却下してください",
    approve: "承認",
    approveAndApply: "承認して年表に入れる",
    reject: "却下",
    hold: "保留",
    add: "年表に入れる",
    reload: "再読み込み",
    retryApprove: "もう一度承認する",
    retryDecision: "同じ判断を記録する",
    retryApply: "取り込みだけやり直す",
    retryDuplicate: "重複の判断を選び直す",
    batch: {
      button: "承認済みをまとめて年表に入れる",
      approving: "まとめて承認しています…",
      checking: "取り込みの対象を確認しています…",
      progress: "{{index}}/{{total}} 件目を取り込んでいます…",
      stop: "次の件から止める",
      stopping: "処理中の件が終わると停止します",
      scanStopped: "対象の確認を停止しました",
      scanFailed: "対象を確認できませんでした。一覧を読み直してください",
      empty: "取り込める承認済みの提案はありません",
      remaining: "承認済み・未取り込みが {{count}} 件残っています",
      approvalSkipped: "承認の対象外 {{count}} 件",
      approvalFailed: "承認の失敗 {{count}} 件",
      approveDescription: "承認した提案は続けて年表への取り込みに進みます。",
      applied: "{{count}} 件を年表に追加",
      "already-applied": "{{count}} 件はすでに取り込み済み",
      "review-only":
        "{{count}} 件は承認済み・年表への取り込みは設定で止まっています",
      "engine-disabled": "{{count}} 件は現在取り込み不可",
      "duplicate-review-required": "{{count}} 件は選択待ち",
      stale: "{{count}} 件は提案の状態が変化",
      failed: "{{count}} 件は取り込みに失敗",
      "confirmation-pending": "{{count}} 件は確認待ち",
      stopped: "{{count}} 件は停止で未処理",
      separator: "、",
      end: "。",
    },
    choices: {
      "create-as-new": "別の出来事として入れる",
      "skip-as-same": "同じものとして入れない",
      hold: "保留",
    },
    eventReasons: {
      "same-title": "同じ題",
      "same-imported-title": "取り込んだ時の題と同じ",
      "same-quote": "同じ引用",
      "previously-same": "前に『同じ』と答えた",
      "previously-different": "前に違うと答えた",
    },
  },
  en: {
    busy: "Another operation is in progress. Try again when it finishes.",
    sceneSeparator: ", ",
    applied: "Added to the timeline.",
    "already-applied": "Already in the timeline.",
    "review-only": "Approved. Timeline import is turned off in settings.",
    "engine-disabled": "Approved. Timeline import is currently unavailable.",
    rejected: "Rejected.",
    held: "Put on hold.",
    stale: "This proposal has changed. Refresh the list.",
    duplicate: "A matching event may already be in the timeline.",
    duplicateReview: "Choose how to proceed before approving.",
    duplicateApply: "Approved and waiting to be added to the timeline.",
    duplicateCandidate: "Possible match: {{name}}",
    failure: {
      target: "Could not load the proposal.",
      revision: "Could not save the changes.",
      decision: "Could not record the decision.",
      prepare: "Could not prepare the import.",
      apply: "Could not add to the timeline.",
    },
    approval: {
      yes: "Approved.",
      no: "Approval was not recorded.",
      unknown: "Approval could not be confirmed.",
    },
    editUnknown: "Could not confirm that the changes were saved.",
    importUnknown: "Could not confirm the import. Refresh the list.",
    refreshFailed:
      "Could not confirm the latest proposal status. Refresh the list.",
    evidenceChanged:
      "The evidence scenes have changed. Extract again or reject this proposal.",
    evidenceChangedNamed:
      "Evidence changed in {{scenes}}. Extract again or reject this proposal.",
    approve: "Approve",
    approveAndApply: "Approve and add to timeline",
    reject: "Reject",
    hold: "Put on hold",
    add: "Add to timeline",
    reload: "Refresh list",
    retryApprove: "Approve again",
    retryDecision: "Record the same decision",
    retryApply: "Retry timeline import",
    retryDuplicate: "Choose how to handle the possible match again",
    batch: {
      button: "Add approved proposals to the timeline",
      approving: "Approving proposals…",
      checking: "Checking which proposals can be added…",
      progress: "Adding {{index}} of {{total}} to the timeline…",
      stop: "Stop before the next item",
      stopping: "Stopping after the current item finishes",
      scanStopped: "Stopped checking proposals",
      scanFailed: "Could not check all proposals. Refresh the list.",
      empty: "There are no approved proposals to add",
      remaining: "{{count}} approved proposals are still waiting to be added",
      approvalSkipped: "{{count}} ineligible for approval",
      approvalFailed: "{{count}} could not be approved",
      approveDescription:
        "Newly approved proposals will proceed to timeline import.",
      applied: "Added {{count}} to the timeline",
      "already-applied": "{{count}} already in the timeline",
      "review-only":
        "{{count}} approved and waiting for timeline import to be enabled in settings",
      "engine-disabled": "{{count}} currently unavailable to import",
      "duplicate-review-required": "{{count}} awaiting a choice",
      stale: "{{count}} changed since loading",
      failed: "{{count}} could not be added",
      "confirmation-pending": "{{count}} awaiting confirmation",
      stopped: "{{count}} left unprocessed after stopping",
      separator: ", ",
      end: ".",
    },
    choices: {
      "create-as-new": "Add as a separate event",
      "skip-as-same": "Skip as the same event",
      hold: "Put on hold",
    },
    eventReasons: {
      "same-title": "Same title",
      "same-imported-title": "Same as the title at import",
      "same-quote": "Same quote",
      "previously-same": "You answered “same” before",
      "previously-different": "You answered “different” before",
    },
  },
};

let installed = false;

export function ensureChronicleActionResultTranslations() {
  if (installed) return;
  for (const [lang, value] of Object.entries(translations)) {
    i18next.addResourceBundle(
      lang,
      "translation",
      { chronicle: { actionResult: value } },
      true,
      true,
    );
  }
  installed = true;
}

export function chronicleActionResultText(
  t: TFunction,
  result: ChronicleProposalActionResult,
  sceneNames: readonly string[] = [],
): string {
  switch (result.kind) {
    case "applied":
    case "already-applied":
    case "stale":
      return t(`chronicle.actionResult.${result.kind}`);
    case "approved-not-applied":
      return t(`chronicle.actionResult.${result.reason}`);
    case "decision-recorded":
      return t(`chronicle.actionResult.${result.decision}`);
    case "duplicate-review-required":
      return [
        t("chronicle.actionResult.duplicate"),
        t(
          result.approvalRecorded
            ? "chronicle.actionResult.duplicateApply"
            : "chronicle.actionResult.duplicateReview",
        ),
      ].join(" ");
    case "failed":
      return [
        t(`chronicle.actionResult.failure.${result.stage}`),
        t(
          `chronicle.actionResult.approval.${result.approvalRecorded === "unknown" ? "unknown" : result.approvalRecorded ? "yes" : "no"}`,
        ),
        result.applied === "unknown" &&
          t("chronicle.actionResult.importUnknown"),
        result.evidenceChanged &&
          (sceneNames.length > 0
            ? t("chronicle.actionResult.evidenceChangedNamed", {
                scenes: sceneNames.join(
                  t("chronicle.actionResult.sceneSeparator"),
                ),
              })
            : t("chronicle.actionResult.evidenceChanged")),
      ]
        .filter(Boolean)
        .join(" ");
  }
}

export function chronicleBatchApplyResultText(
  t: TFunction,
  { counts, items }: ChronicleBatchApplyResult,
): string {
  const reasons = { "review-only": 0, "engine-disabled": 0 };
  for (const { result } of items) {
    if (result.kind === "approved-not-applied") reasons[result.reason] += 1;
  }
  const {
    "approved-not-applied": _approvedNotApplied,
    "candidate-events": candidateEvents,
    ...otherCounts
  } = counts;
  const phrases = Object.entries({ ...otherCounts, ...reasons }).flatMap(
    ([kind, count]) =>
      count > 0 ? [t(`chronicle.actionResult.batch.${kind}`, { count })] : [],
  );
  // 似た出来事の候補で見送った件数は、問 375 の既存の文を使う（英語の訳は無い）。
  // 英語の件数の文は末尾に「.」があり、この行の英語の区切り・終わりと続けると重なるので、
  // ここは既定の日本語の文を件数を入れて出す（英語の表示でも、これまでどおり）。
  const candidateLine = describeCandidateEventsCount(
    candidateEvents,
    (_key, fallback, options) =>
      fallback.replace("{{count}}", String(options.count)),
  );
  if (candidateLine) phrases.push(candidateLine);
  return phrases.length > 0
    ? phrases.join(t("chronicle.actionResult.batch.separator")) +
        t("chronicle.actionResult.batch.end")
    : "";
}
