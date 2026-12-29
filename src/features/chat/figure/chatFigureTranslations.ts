import i18next from "@/lib/i18n";

export const CHAT_FIGURE_TRANSLATIONS = {
  ja: {
    chatFigure: {
      textView: "文字で見る",
      registered: "登録済み",
      aiRead: "AIの読み",
      missingEntry: "（作品から消えています）",
      noEntry: "作品に無い項目",
    },
  },
  en: {
    chatFigure: {
      textView: "View as text",
      registered: "Registered",
      aiRead: "AI interpretation",
      missingEntry: " (no longer in this project)",
      noEntry: "Not in the project",
    },
  },
} as const;

for (const [language, resources] of Object.entries(CHAT_FIGURE_TRANSLATIONS)) {
  i18next.addResourceBundle(language, "translation", resources, true, false);
}
