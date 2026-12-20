import i18next from "@/lib/i18n";

/**
 * 構造の健全性の一覧に出す、復元のあとの数え直しの注（作品内のスナップショットの復元と、ワークスペース
 * 全体のバックアップの復元）。一覧を開いた時にしか要らないので、起動時の辞書（`src/locales/*.json`）に
 * 入れず、この一覧の遅延 chunk で登録する。
 */
export const STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS = {
  ja: {
    narrativeMaintenance: {
      health: {
        noteRestoreRecount:
          "コーデックスを含めてスナップショットから復元した時は、同じ名前・別名の注意を数え直せないことがあります。その場合、一覧は次に名前か別名を保存するまで古いことがあります。",
        noteBackupRestoreRecount:
          "ワークスペース全体をバックアップから復元した時は、注意と判断を数え直しません。ファイルに入っていた一覧と判断が、そのまま残ります。次に名前か別名を保存すると、注意を数え直します。",
      },
    },
  },
  en: {
    narrativeMaintenance: {
      health: {
        noteRestoreRecount:
          "When a snapshot is restored with Codex included, attention items may not be counted again. If they are not, the list may be out of date until you next save a name or alias.",
        noteBackupRestoreRecount:
          "When the entire workspace is restored from a backup, attention items and decisions are not counted again. The list and decisions saved in that backup are kept as they are. The next time you save a name or alias, attention items are counted again.",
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
