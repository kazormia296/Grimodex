import i18next from "@/lib/i18n";

/**
 * 覚えた規則の一覧と撤回の文。画面を開いた時にしか要らないので、起動時の辞書
 * （`src/locales/*.json`）に入れず、この画面の遅延 chunk で登録する。
 */
export const LEARNED_RULES_TRANSLATIONS = {
  ja: {
    codex: {
      learnedRules: {
        title: "覚えた規則",
        rule: "「{{surface}}」→ この項目",
        scopeAny: "作品全体",
        scopeScene: "{{scene}}だけ",
        scopeSceneMissing: "見つからない場面だけ",
        retire: "撤回",
        confirmTitle: "この規則を撤回しますか？",
        confirmBody:
          "確認待ちの提案は、残りの規則に合わせて結び直します（無ければ元の結び先）。覚え直すには、同じ表記の提案が確認画面に必要です。",
        cancel: "やめる",
        confirm: "撤回する",
        done: "撤回しました。確認待ち {{count}} 件の結び先を直しました。",
        notFixedTitle: "直さなかった提案",
        reason: {
          approved: "承認済み",
          held: "保留",
          authorEdited: "手を加えた",
          stale: "解析の後に本文か Codex が変わった（解析し直すと効きます）",
          relatedDecided: "関係に判断がある",
          conflict: "規則どうしが食い違う／場面で分かれる",
          unavailable: "直せない",
        },
        busy: "確認待ちの結び先を直しています",
        failed: "撤回しましたが、確認待ちへの反映に失敗しました",
        retry: "もう一度反映する",
      },
      rememberRule: {
        title: "次からも覚える",
        body: "次の解析から「{{surface}}」を「{{name}}」に結びます（作品全体）。Codex は書き換えません。",
        learn: "覚える",
        replaceBody: "「{{surface}}」は「{{previous}}」と覚えています。",
        replace: "置き換えて覚える",
        done: "覚えました。確認待ち {{count}} 件の結び先を直しました。",
        failed: "覚えましたが、確認待ちへの反映に失敗しました",
        retry: "もう一度反映する",
      },
      rebindRule: {
        badge: "規則で結んだ",
        target: "結び先　{{name}}",
        reselect: "結び先を選び直す",
        newTarget: "新しい結び先",
        onlyThis: "この提案だけ",
        onlyThisHint: "次の解析では、規則の結び先に戻ります。",
        whole: "覚えた規則も直す（作品全体）",
        scene: "この場面だけ例外にする",
        submit: "選び直す",
        cancel: "やめる",
        nextAnalysis:
          "次の解析から、この場面だけ「{{name}}」に結びます（今の確認待ちは変わりません）。",
      },
    },
  },
  en: {
    codex: {
      learnedRules: {
        title: "Learned rules",
        rule: "“{{surface}}” → this entry",
        scopeAny: "Whole project",
        scopeScene: "{{scene}} only",
        scopeSceneMissing: "Scene not found only",
        retire: "Retract",
        confirmTitle: "Retract this rule?",
        confirmBody:
          "Proposals waiting for review are re-bound to match the remaining rules (or their original target if none). To learn it again, a proposal with the same surface must be in the review screen.",
        cancel: "Cancel",
        confirm: "Retract",
        done: "Retracted. Re-bound {{count}} proposals waiting for review.",
        notFixedTitle: "Proposals not changed",
        reason: {
          approved: "Approved",
          held: "On hold",
          authorEdited: "Edited by you",
          stale:
            "Text or Codex changed after the analysis (analyze again to apply)",
          relatedDecided: "A related relation was decided",
          conflict: "Rules conflict / split by scene",
          unavailable: "Cannot be re-bound",
        },
        busy: "Re-binding the proposals waiting for review",
        failed:
          "Retracted, but updating the proposals waiting for review failed",
        retry: "Update again",
      },
      rememberRule: {
        title: "Remember for next time",
        body: "From the next analysis, “{{surface}}” will be linked to “{{name}}” (whole project). Codex is not modified.",
        learn: "Remember",
        replaceBody: "“{{surface}}” is remembered as “{{previous}}”.",
        replace: "Replace and remember",
        done: "Remembered. Re-bound {{count}} proposals waiting for review.",
        failed:
          "Remembered, but updating the proposals waiting for review failed",
        retry: "Update again",
      },
      rebindRule: {
        badge: "Bound by a rule",
        target: "Linked to  {{name}}",
        reselect: "Choose another entry",
        newTarget: "New entry",
        onlyThis: "This proposal only",
        onlyThisHint: "The next analysis links it to the rule's entry again.",
        whole: "Also fix the remembered rule (whole project)",
        scene: "Make an exception for this scene only",
        submit: "Choose",
        cancel: "Cancel",
        nextAnalysis:
          "From the next analysis, only this scene will be linked to “{{name}}” (the proposals waiting for review do not change).",
      },
    },
  },
} as const;

let installed = false;

/** Register the strings in both locales without replacing other resources. */
export function ensureLearnedRulesTranslations(): void {
  if (installed) return;
  for (const [language, resources] of Object.entries(
    LEARNED_RULES_TRANSLATIONS,
  )) {
    i18next.addResourceBundle(language, "translation", resources, true, false);
  }
  installed = true;
}

ensureLearnedRulesTranslations();
