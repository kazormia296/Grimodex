import i18next from "@/lib/i18n";

/**
 * The strings of the Scene interpretation section (SRA/1 stage 6), keyed under
 * `editor.sceneDetail.interpretation`.
 *
 * They live in the lazy chunk of the section rather than in `src/locales/*.json`
 * so that they are not part of the startup JS graph (the same pattern as
 * `bodyDeclaration/bodyDeclarationTranslations.ts`).
 */
export const SCENE_INTERPRETATION_TRANSLATIONS = {
  ja: {
    title: "この場面の解釈",
    loading: "読み込み中…",
    count: "{{count}} 件",
    countMore: "{{count}} 件以上",
    empty: "この場面を根拠にする提案はありません",
    loadFailed: "提案を読み込めませんでした",
    refreshFailed: "最新の状態を読み込めませんでした。表示は前に読んだものです",
    anotherBatch: "別の場面のまとめて取り込みが進行中です",
    retry: "再読み込み",
    loadMore: "続きを読み込む",
    untitled: "（題なし）",
    unknownScene: "（名前のない場面）",
    moreQuotes: "ほかにも引用があります",
    alsoSpans: "ほかの場面にもまたがります：{{scenes}}",
    unknownState: "不明",
    review: {
      label: "確認",
      unreviewed: "未確認",
      approved: "承認済み",
      rejected: "却下",
      held: "保留",
      deferred: "見送り",
      other: "そのほか",
    },
    source: {
      label: "参照元",
      fresh: "最新",
      stale: "場面が変わりました",
      unknown: "確認できません",
    },
    chronicle: {
      label: "年表",
      notApplied: "未取り込み",
      applied: "取り込み済み",
    },
    duplicate: "同じ出来事が年表にあるかもしれません",
    eventReason: {
      sameTitle: "同じ題",
      sameImportedTitle: "取り込んだ時の題と同じ",
      sameQuote: "同じ引用",
      previouslySame: "前に『同じ』と答えた",
      previouslyDifferent: "前に違うと答えた",
    },
    relatedNone: "関連する過去シーンには使われません",
    relatedReason: {
      notApproved: "まだ承認されていません",
      materialUnavailable: "元の資料を読めません",
      bindingInvalid: "提案と根拠の結び付きを確認できません",
      secret: "「秘密」の印が付いています",
      contractUnclassified: "利用できるかどうかが分類されていません",
      scopeControlUnclassified: "範囲の扱いが分類されていません",
      materialAuthorityUnavailable: "資料の権限を確認できません",
      scopeUnresolved: "根拠の場面に範囲（Scope）が設定されていません",
      scopeUnsupported: "根拠が複数の場面にまたがるなど、範囲を決められません",
      evidenceMismatch: "根拠の引用が場面と合いません",
      sourceStale: "根拠の場面が変わっています",
      sourceUnverified: "根拠の場面を確認できません",
      sceneDependent: "書いている場面によって使われ方が変わります",
    },
    reapprove: {
      button: "この場面の分を承認し直す（対象 {{count}} 件）",
      partial:
        "読み込んだ分だけが対象です。続きを読み込むと、対象が増えることがあります。",
      running: "承認し直しています…",
      done: "{{approved}} 件を承認し直しました",
      doneRest: "（対象外 {{skipped}} 件、失敗 {{failed}} 件{{stopped}}）",
      stopped: "。途中で止まりました",
      failed: "承認し直せませんでした。時間をおいて、もう一度お試しください",
    },
  },
  en: {
    title: "Interpretations of this scene",
    loading: "Loading…",
    count: "{{count}}",
    countMore: "{{count}}+",
    empty: "No proposals are based on this scene",
    loadFailed: "Could not load the proposals",
    refreshFailed:
      "Could not load the latest state. What is shown was read earlier",
    anotherBatch: "A batch import for another scene is in progress.",
    retry: "Reload",
    loadMore: "Load more",
    untitled: "(untitled)",
    unknownScene: "(unnamed scene)",
    moreQuotes: "There are more quotes",
    alsoSpans: "Also spans other scenes: {{scenes}}",
    unknownState: "Unknown",
    review: {
      label: "Review",
      unreviewed: "Not reviewed",
      approved: "Approved",
      rejected: "Rejected",
      held: "On hold",
      deferred: "Set aside",
      other: "Other",
    },
    source: {
      label: "Source",
      fresh: "Up to date",
      stale: "Scene changed",
      unknown: "Can't tell",
    },
    chronicle: {
      label: "Chronicle",
      notApplied: "Not added",
      applied: "Added",
    },
    duplicate: "The Chronicle may already have the same event",
    eventReason: {
      sameTitle: "Same title",
      sameImportedTitle: "Same as the title at import",
      sameQuote: "Same quote",
      previouslySame: "You answered “same” before",
      previouslyDifferent: "You answered “different” before",
    },
    relatedNone: "Not used for Related Scenes",
    relatedReason: {
      notApproved: "Not approved yet",
      materialUnavailable: "The source material can't be read",
      bindingInvalid:
        "The link between the proposal and its evidence can't be confirmed",
      secret: "It is marked secret",
      contractUnclassified: "Whether it can be used is not classified",
      scopeControlUnclassified: "How its scope is handled is not classified",
      materialAuthorityUnavailable:
        "The authority over the material can't be confirmed",
      scopeUnresolved: "The evidence scene has no Scope set",
      scopeUnsupported:
        "The evidence spans several scenes, so its scope can't be decided",
      evidenceMismatch: "The quoted evidence doesn't match the scene",
      sourceStale: "The evidence scene has changed",
      sourceUnverified: "The evidence scene can't be confirmed",
      sceneDependent: "How it is used depends on the scene being written",
    },
    reapprove: {
      button: "Approve this scene's proposals again ({{count}} to approve)",
      partial: "Only what has been loaded counts. Loading more may add to it.",
      running: "Approving again…",
      done: "Approved {{approved}} again",
      doneRest: " ({{skipped}} skipped, {{failed}} failed{{stopped}})",
      stopped: "; stopped partway",
      failed: "Could not approve again. Try again in a moment",
    },
  },
} as const;

let installed = false;

/** Register the strings in both locales without replacing other resources. */
export function ensureSceneInterpretationTranslations(): void {
  if (installed) return;
  for (const [language, interpretation] of Object.entries(
    SCENE_INTERPRETATION_TRANSLATIONS,
  )) {
    i18next.addResourceBundle(
      language,
      "translation",
      { editor: { sceneDetail: { interpretation } } },
      true,
      true,
    );
  }
  installed = true;
}
