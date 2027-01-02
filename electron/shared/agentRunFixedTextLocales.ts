import type { AgentRunFixedTexts } from "./agentRunResumeWire.js";

// 再開の通信で照合する固定文の鍵は増やさない。
export const AGENT_APPROVAL_FIXED_TEXT_LOCALES = {
  ja: {
    tooLarge: "変更の内容が大きすぎて表示できないため、実行していません。",
    notOpened: "承認を開けなかったため実行していません",
    pending:
      "この書き換えは作者の承認待ちで、まだ実行されていません。同じ書き換えをもう一度出してはいけません。この結果に依らない手順を先に進めてください。結果は後で知らせます。",
  },
  en: {
    tooLarge: "This change is too large to show, so nothing was changed.",
    notOpened: "The approval could not be opened, so nothing was changed.",
    pending:
      "This change is awaiting the author's approval and has not been applied yet. Do not propose the same change again. Proceed with steps that do not depend on this result. You will be notified of the result later.",
  },
} as const;

export const AGENT_RUN_FIXED_TEXT_LOCALES = {
  ja: {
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
} as const satisfies Record<"ja" | "en", AgentRunFixedTexts>;
