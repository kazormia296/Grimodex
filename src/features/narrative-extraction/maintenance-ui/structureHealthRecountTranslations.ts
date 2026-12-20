import i18next from "@/lib/i18n";

/**
 * 構造の健全性の一覧に出す、スナップショットの復元のあとの数え直しの注。一覧を開いた時にしか
 * 要らないので、起動時の辞書（`src/locales/*.json`）に入れず、この一覧の遅延 chunk で登録する。
 */
export const STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS = {
  ja: {
    narrativeMaintenance: {
      health: {
        noteRestoreRecount:
          "コーデックスを含めてスナップショットから復元した時は、同じ名前・別名の注意を数え直せないことがあります。その場合、一覧は次に名前か別名を保存するまで古いことがあります。",
      },
    },
  },
  en: {
    narrativeMaintenance: {
      health: {
        noteRestoreRecount:
          "When a snapshot is restored with Codex included, attention items may not be counted again. If they are not, the list may be out of date until you next save a name or alias.",
      },
    },
  },
} as const;

let installed = false;

/** 両方の言語を、既存の値を置き換えない deep merge で足す。 */
export function ensureStructureHealthRecountTranslations(): void {
  if (installed) return;
  for (const [language, resources] of Object.entries(
    STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS,
  )) {
    i18next.addResourceBundle(language, "translation", resources, true, false);
  }
  installed = true;
}

ensureStructureHealthRecountTranslations();
