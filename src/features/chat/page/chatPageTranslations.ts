import i18next from "@/lib/i18n";

const translations = {
  ja: {
    revise: "直す",
    copy: "文を写す",
    confirm: "外部のリンクを開きますか",
    open: "開く",
    cancel: "やめる",
    linksOff: "このページのリンクは開かないようにしました",
    revising: "直すページ: {{title}}",
    unavailable: "この起動ではページを表示できません",
  },
  en: {
    revise: "Revise",
    copy: "Copy text",
    confirm: "Open external link?",
    open: "Open",
    cancel: "Cancel",
    linksOff: "Links on this page are now turned off.",
    revising: "Revising: {{title}}",
    unavailable: "This page can't be shown in this build.",
  },
};

for (const [language, chatPage] of Object.entries(translations)) {
  i18next.addResourceBundle(language, "translation", { chatPage }, true, false);
}
