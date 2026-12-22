import i18next from "@/lib/i18n";

// 起動時の辞書を増やさず、バッジと同じ遅延 chunk で登録する。
const LABELS = {
  ja: "承認の返事が 30 分無かったため中断しました",
  en: "Stopped because there was no reply to the approval for 30 minutes.",
} as const;

let installed = false;

export function ensureMessageStopReasonTranslations(): void {
  if (installed) return;
  for (const [language, approvalTimeout] of Object.entries(LABELS)) {
    i18next.addResourceBundle(
      language,
      "translation",
      { chat: { messageBadge: { approvalTimeout } } },
      true,
      false,
    );
  }
  installed = true;
}

ensureMessageStopReasonTranslations();
