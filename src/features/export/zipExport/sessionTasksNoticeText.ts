import i18next from "@/lib/i18n";

let installed = false;

export function ensureSessionTasksNoticeTranslations(): void {
  if (installed) return;
  for (const [language, omitted] of Object.entries({
    ja: "チャットの手順は、この書き出しには含まれていません。",
    en: "The task plans in your chats are not included in this export.",
  })) {
    i18next.addResourceBundle(
      language,
      "translation",
      { zipExportSessionTasks: { omitted } },
      true,
      true,
    );
  }
  installed = true;
}
