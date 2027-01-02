import i18next from "@/lib/i18n";

// 確定済みの見出し・再確認・書き換えの断り以外は利用者確認前の案。
const translations = {
  ja: {
    agentRunInterrupt: {
      title: "この返答は途中で止まりました",
      // 利用者確認前の文言案。
      resume: "続きから再開",
      discard: "破棄",
      confirmTitle: "中断した実行の確認",
      discardTitle: "途中で止まった返答を破棄しますか？",
      discardUnfinishedTitle: "前の回を破棄しますか？",
      discardUnfinishedNotice:
        "別のパソコンでまだ動いている場合、その回の書き換えや返事が後から入ることがあります。すでに行われた書き換えは取り消されません。",
      discardNotice: "すでに行った書き換えは取り消されません。",
      discardCancel: "やめる",
      discardAccept: "破棄する",
      keepsRequest: "依頼文は会話に残します。",
      keepsReply: "依頼文と途中までの返答は会話に残ります。",
      confirmDiscard: {
        send: "中断した実行を破棄してから、送信します。",
        regenerate: "中断した実行を破棄してから、返答を再生成します。",
        continue: "中断した実行を破棄してから、続行します。",
        deleteReply: "中断した実行を破棄してから、この返答を削除します。",
        adopt: "中断した実行を破棄してから、選んだ返答を採用します。",
        discard: "続きから再開できなくなります。",
      },
      confirmReplay: {
        send: "停止した回を会話に保存してから、送信します。",
        regenerate: "停止した回を会話に保存してから、返答を再生成します。",
        continue: "停止した回を会話に保存してから、続行します。",
        deleteReply: "停止した回を会話に保存してから、この返答を削除します。",
        historyCut:
          "停止した回を会話に保存してから、この発言以降の履歴を削除します。",
        adopt: "停止した回を会話に保存してから、選んだ返答を採用します。",
        discard: "停止した回を会話に保存します。",
      },
      discardFailed: "中断した実行の破棄を確認できませんでした。",
      historyCut: "この発言以降の履歴を削除します。中断した返答も失われます",
      historyCutWithRequest:
        "この発言以降の履歴を削除します。中断した依頼と返答も失われます",
      historyCutNotAllowed:
        "この発言が中断した依頼と同じか、それより前にあると確認できなかったため、履歴を削除できませんでした。",
      historyCutConflict:
        "中断した回の状態が変わったため、履歴を削除できませんでした。",
      historyCutUnverified:
        "中断した回の状態や破棄の結果を確認できなかったため、履歴を削除できませんでした。",
      historyCutDraftUnavailable: "元の発言を下書きに保存できませんでした。",
      historyCutDraftTooLarge: "元の発言が下書きの保存容量を超えています。",
      historyCutDraftMentionMissing:
        "元の発言のメンションを下書きに復元できませんでした。",
      deleteNotice: "中断した実行は残しません。",
      // 状態を確認できない場合の文言案。
      deleteNoticeUnverified: "中断した実行がある場合は、それも残しません。",
      resumable:
        "途中まで出ていた返答は生成し直します。AI に再送信し、費用がかかることがあります。",
      interrupted_during_save: "返答の保存中に止まりました。",
      saved_pending_discard: "内容は会話に残っています。",
      waiting_for_save_replay: "停止した回は会話への保存を待っています。",
      retrySave: "保存をやり直す",
      adoptConversationChanged:
        "比較を始めた会話が変わったため、採用できません。もとの会話を開いてください。",
      savingStoppedTurn: "停止した回を保存しています…",
      saveReplayFailed: "停止した回の保存を確認できませんでした。",
      saveReplayProfileRestricted:
        "現在のプロファイルでは会話に保存できないため、この回はこのまま残ります。",
      resuming: "再開しています…",
      resumeFailed: "中断した実行を再開できませんでした。",
      // 利用者確認前の文言案。
      resumeRouteUnsupported:
        "現在の AI 接続方法では、この返答を再開できません。",
      rewriteUnavailable:
        "中断が残ると、破棄するか新しい依頼をするまで、その会話で書き換えが使えません。",
      discardUnsavedRequest:
        "この依頼は保存されていません。先に破棄してから、新しい依頼をしてください。",
      stateUnavailable: "再開に必要な記録を確認できませんでした。",
      previousRunUnverified: "前の回の状態を、まだ確かめられていません。",
      recoveryHint:
        "前の回は、別の画面や別のパソコンで、まだ動いているかもしれません。30 分を過ぎると、続けられるかを確かめられます。",
      checkAgainHint: "少し時間をおいてから、もう一度確かめてください。",
      checkAgain: "もう一度確かめる",
      rewriteRefused: "今回は、AI が書き換えることはできません。",
      unreadableDiscard:
        "前の回の状態を確認できません。破棄することはできます。",
      showRequest: "依頼文を表示",
      hideRequest: "依頼文を閉じる",
      loadingRequest: "依頼文を読み込んでいます…",
      requestUnavailable: "依頼文を読み込めませんでした。",
      reason: {
        license_restricted: "現在のライセンスでは再開できません。",
        ai_policy: "現在の AI 利用設定では再開できません。",
        profile_egress: "現在のプロファイルでは AI に送信できません。",
        route_unavailable: "この実行で使った AI の利用方法は現在使えません。",
        provider_unavailable: "この実行で使った AI 提供元を利用できません。",
        model_unavailable: "この実行で使ったモデルを利用できません。",
        endpoint_changed: "AI の接続先またはモデルが変わりました。",
        hidden_source_read:
          "後から非公開にした項目または Phase の内容を、この実行で AI に送っていたため再開できません。",
        restored_from_copy: "コピーから復元した実行は再開できません。",
        checkpoint_write_failed:
          "途中経過を保存できなかったため再開できません。",
        ledger_write_failed:
          "AI の操作記録を保存できなかったため再開できません。",
        route_unsupported:
          "この実行で使った AI の利用方法は再開に対応していません。",
      },
    },
  },
  en: {
    agentRunInterrupt: {
      title: "This response was interrupted.",
      // 利用者確認前の文言案。
      resume: "Resume",
      discard: "Discard",
      confirmTitle: "Interrupted run",
      discardTitle: "Discard the interrupted response?",
      discardUnfinishedTitle: "Discard the previous reply?",
      discardUnfinishedNotice:
        "If it is still running on another computer, its edits or reply may still arrive later. Edits already made are not undone.",
      discardNotice: "Changes already made will not be undone.",
      discardCancel: "Cancel",
      discardAccept: "Discard response",
      keepsRequest: "Your request will remain in the conversation.",
      keepsReply:
        "Your request and the partial response will remain in the conversation.",
      confirmDiscard: {
        send: "Discard the interrupted run, then send your request.",
        regenerate:
          "Discard the interrupted run, then regenerate the response.",
        continue: "Discard the interrupted run, then continue.",
        deleteReply: "Discard the interrupted run, then delete this response.",
        adopt: "Discard the interrupted run, then keep the selected response.",
        discard: "You won’t be able to resume this response.",
      },
      confirmReplay: {
        send: "Save the stopped turn to the conversation before sending your request.",
        regenerate:
          "Save the stopped turn to the conversation before regenerating the response.",
        continue:
          "Save the stopped turn to the conversation before continuing.",
        deleteReply:
          "Save the stopped turn to the conversation before deleting this response.",
        historyCut:
          "Save the stopped turn to the conversation before deleting this message and all later messages.",
        adopt:
          "Save the stopped turn to the conversation before keeping the selected response.",
        discard: "Save the stopped turn to the conversation.",
      },
      discardFailed:
        "Could not confirm that the interrupted run was discarded.",
      historyCut:
        "This message and all later messages will be deleted. The interrupted response will also be lost.",
      historyCutWithRequest:
        "This message and all later messages will be deleted. The interrupted request and response will also be lost.",
      historyCutNotAllowed:
        "The history could not be deleted because this message could not be verified as the interrupted request or an earlier message.",
      historyCutConflict:
        "The history could not be deleted because the interrupted run changed.",
      historyCutUnverified:
        "The history could not be deleted because the state or discard result of the interrupted run could not be confirmed.",
      historyCutDraftUnavailable:
        "Could not save the original message as a draft.",
      historyCutDraftTooLarge:
        "The original message exceeds the draft size limit.",
      historyCutDraftMentionMissing:
        "Could not restore the original message’s mentions in the draft.",
      deleteNotice: "The interrupted run will also be deleted.",
      deleteNoticeUnverified: "Any interrupted runs will also be deleted.",
      resumable:
        "The partial response will be regenerated. Your request will be sent to the AI again and may incur a charge.",
      interrupted_during_save: "Saving the response was interrupted.",
      saved_pending_discard: "The saved content is in the conversation.",
      waiting_for_save_replay:
        "The stopped turn is waiting to be saved to the conversation.",
      retrySave: "Retry saving",
      adoptConversationChanged:
        "The conversation changed. Open the original conversation to adopt this response.",
      savingStoppedTurn: "Saving the stopped turn…",
      saveReplayFailed: "Could not confirm that the stopped turn was saved.",
      saveReplayProfileRestricted:
        "The current profile prevents saving this turn to the conversation, so the turn will remain here.",
      resuming: "Resuming…",
      resumeFailed: "Could not resume the interrupted run.",
      // 利用者確認前の文言案。
      resumeRouteUnsupported:
        "The current AI connection does not support resuming this response.",
      rewriteUnavailable:
        "While an interrupted run remains, rewriting is unavailable in this conversation until you discard it or make a new request.",
      discardUnsavedRequest:
        "This request was not saved. Discard it first, then send a new request.",
      stateUnavailable:
        "The information needed to resume could not be verified.",
      previousRunUnverified:
        "The state of the previous reply has not been confirmed yet.",
      recoveryHint:
        "The previous reply may still be running in another window or on another computer. After 30 minutes, you can check whether it can be continued.",
      checkAgainHint: "Please wait a little, then check again.",
      checkAgain: "Check again",
      rewriteRefused: "The AI can't rewrite anything this time.",
      unreadableDiscard:
        "The run state could not be verified. You can discard it.",
      showRequest: "Show request",
      hideRequest: "Hide request",
      loadingRequest: "Loading the request…",
      requestUnavailable: "The request could not be loaded.",
      reason: {
        license_restricted:
          "Your current license does not allow resuming this run.",
        ai_policy: "Your AI settings currently prevent resuming this run.",
        profile_egress:
          "The current profile prevents sending requests to the AI.",
        route_unavailable:
          "The AI route used for this run is currently unavailable.",
        provider_unavailable:
          "The AI provider used for this run is unavailable.",
        model_unavailable: "The model used for this run is unavailable.",
        endpoint_changed: "The AI endpoint or model has changed.",
        hidden_source_read:
          "This run cannot resume because it sent the AI content from an item or phase that was later made private.",
        restored_from_copy: "Runs restored from a copy cannot be resumed.",
        checkpoint_write_failed:
          "This run cannot resume because its progress could not be saved.",
        ledger_write_failed:
          "This run cannot resume because its tool activity could not be saved.",
        route_unsupported:
          "The AI route used for this run does not support resuming.",
      },
    },
  },
};

let installed = false;

export function ensureAgentRunInterruptTranslations(): void {
  if (installed) return;
  for (const [language, resources] of Object.entries(translations)) {
    i18next.addResourceBundle(language, "translation", resources, true, false);
  }
  installed = true;
}
