import i18next from "@/lib/i18n";

/**
 * 承認カードの文言。カードは回答待ちの時だけ出るので、起動時の辞書
 * （`src/locales/*.json`）に入れず、カードの遅延 chunk で登録する。
 */
export const AGENT_APPROVAL_TRANSLATIONS = {
  ja: {
    chat: {
      agentApproval: {
        label: "AI の書き換えの確認",
        heading: {
          create: "AI が新しく作ろうとしています",
          update: "AI が書き換えようとしています",
          delete: "AI が削除しようとしています",
          sceneLink: "AI が場面と出来事の結び付きを変えようとしています",
          relation: "AI が出来事どうしの関係を変えようとしています",
          participants: "AI が出来事の参加者を入れ替えようとしています",
          tree: "AI が構成を変えようとしています",
        },
        before: "今の内容",
        after: "書き換えた後",
        newContent: "作る内容",
        empty: "（なし）",
        removals: {
          title: "一緒に消えるもの",
          participants: "参加者",
          scenes: "場面との結び付き",
          relations: "ほかの出来事との関係",
          none: "一緒に消えるものはありません",
        },
        incomplete: "消えるものをすべて表示できないため、承認できません。",
        link: {
          add: "結び付けます",
          remove: "結び付きを外します",
          linked: "今：結び付いている",
          notLinked: "今：結び付いていない",
          scene: "シーン",
          event: "出来事",
        },
        relation: {
          cause: "原因",
          effect: "結果",
          add: "関係を足します",
          remove: "関係を外します",
          related: "今：関係がある",
          notRelated: "今：関係がない",
        },
        retained: "AI に見せない項目（そのまま残ります）",
        tree: {
          create: "作る",
          move: "移動する",
          rename: "名前を変える",
          parent: "親",
          position: "位置",
          first: "先頭",
          last: "末尾",
          after: "「{{name}}」の後",
          top: "最上位",
          synopsis: "あらすじ",
        },
        unreadable: "（読めない項目）",
        unknownCard: "この変更の内容を表示できないため、承認できません。",
        loading: "内容を読み込んでいます…",
        loadFailed: "内容を読み込めませんでした。承認はできません。",
        answered: "返事を受け付けました。",
        sendFailed: "返事を送れませんでした。もう一度押してください。",
        approved: "承認しました。",
        rejected: "拒否しました。実行していません。",
        superseded:
          "対象や AI の利用方針が変わったため、実行していません。必要なら AI にもう一度提案してもらってください。",
        interrupted:
          "返事の前に中断したため、実行していません（30 分の経過、作品の切り替え、終了）。",
        invalid: "この確認はもう有効ではありません。",
        waiting:
          "返事をするまで AI の作業は待ちます。待つ間は、ほかの会話にも送れません。30 分で中断します。",
        approve: "承認して実行",
        reject: "拒否",
        yes: "はい",
        no: "いいえ",
        field: {
          aliases: "別名",
          intent: "意図",
          payoffConfirmed: "払い出し成立",
          scene: "シーン",
          participants: "参加者",
          startMinute: "開始の時刻",
          endMinute: "終了の時刻",
        },
        nodeType: {
          folder: "フォルダー",
          scene: "シーン",
          note: "ノート",
        },
      },
    },
  },
  en: {
    chat: {
      agentApproval: {
        label: "Review the AI's change",
        heading: {
          create: "AI wants to create this",
          update: "AI wants to change this",
          delete: "AI wants to delete this",
          sceneLink: "AI wants to change a scene–event link",
          relation: "AI wants to change an event relation",
          participants: "AI wants to replace the participants",
          tree: "AI wants to change the structure",
        },
        before: "Current",
        after: "After",
        newContent: "To be created",
        empty: "(empty)",
        removals: {
          title: "Also removed",
          participants: "Participants",
          scenes: "Scene links",
          relations: "Relations to other events",
          none: "Nothing else is removed",
        },
        incomplete:
          "You can't approve this because not everything that would be removed can be shown.",
        link: {
          add: "Link",
          remove: "Unlink",
          linked: "Now: linked",
          notLinked: "Now: not linked",
          scene: "Scene",
          event: "Event",
        },
        relation: {
          cause: "Cause",
          effect: "Effect",
          add: "Add",
          remove: "Remove",
          related: "Now: related",
          notRelated: "Now: not related",
        },
        retained: "Hidden from AI (kept)",
        tree: {
          create: "Create",
          move: "Move",
          rename: "Rename",
          parent: "Parent",
          position: "Position",
          first: "First",
          last: "Last",
          after: 'After "{{name}}"',
          top: "Top level",
          synopsis: "Synopsis",
        },
        unreadable: "(unreadable item)",
        unknownCard:
          "You can't approve this because the change can't be shown.",
        loading: "Loading…",
        loadFailed: "Couldn't load the details, so you can't approve this.",
        answered: "Your answer was received.",
        sendFailed: "Couldn't send your answer. Try again.",
        approved: "Approved.",
        rejected: "Rejected. Nothing was changed.",
        superseded:
          "The target or the AI policy changed, so nothing was changed. Ask the AI to propose it again if needed.",
        interrupted:
          "Interrupted before you answered (30 minutes passed, switched, or quit). Nothing was changed.",
        invalid: "This request is no longer valid.",
        waiting:
          "The AI waits for your answer. You can't send in other conversations while it waits. It stops after 30 minutes.",
        approve: "Approve and apply",
        reject: "Reject",
        yes: "Yes",
        no: "No",
        field: {
          aliases: "Aliases",
          intent: "Intent",
          payoffConfirmed: "Payoff confirmed",
          scene: "Scene",
          participants: "Participants",
          startMinute: "Start time",
          endMinute: "End time",
        },
        nodeType: {
          folder: "Folder",
          scene: "Scene",
          note: "Note",
        },
      },
    },
  },
} as const;

const GATE_TRANSLATIONS = {
  ja: {
    tooLarge: "変更の内容が大きすぎて表示できないため、実行していません。",
    notOpened: "承認を開けなかったため実行していません",
    notChecked: "承認を確かめられなかったため実行していません",
    notExecuted:
      "この書き換えは実行していません。必要なら、もう一度提案してください。",
    rejected: "作者が拒否したため、この書き換えは実行していません。",
    alreadyExecuted:
      "この書き換えは実行済みです。内容は作品に反映されています。同じ書き換えをもう一度提案しないでください。",
    executionFailed:
      "この書き換えは失敗し、反映されていません。必要なら、もう一度提案してください。",
    staleResult:
      "この結果は、元の内容が変更されたため使えません。必要なら、もう一度調べてください。",
  },
  en: {
    tooLarge: "This change is too large to show, so nothing was changed.",
    notOpened: "The approval could not be opened, so nothing was changed.",
    notChecked: "The approval could not be checked, so nothing was changed.",
    notExecuted:
      "This change was not applied. If it is still needed, propose it again.",
    rejected: "The author rejected this change, so nothing was changed.",
    alreadyExecuted:
      "This change was already applied and is reflected in the work. Do not propose the same change again.",
    executionFailed:
      "This change failed and was not applied. If it is still needed, propose it again.",
    staleResult:
      "This result is no longer valid because its source changed. If it is still needed, look it up again.",
  },
} as const;

let installed = false;

/** Register the strings in both locales without replacing other resources. */
export function ensureAgentApprovalTranslations(): void {
  if (installed) return;
  for (const language of ["ja", "en"] as const) {
    const { agentApproval } = AGENT_APPROVAL_TRANSLATIONS[language].chat;
    const resources = {
      chat: {
        agentApproval: { ...agentApproval, gate: GATE_TRANSLATIONS[language] },
      },
    };
    i18next.addResourceBundle(language, "translation", resources, true, false);
  }
  installed = true;
}

ensureAgentApprovalTranslations();
