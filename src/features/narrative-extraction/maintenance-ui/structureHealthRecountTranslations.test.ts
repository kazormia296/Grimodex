// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import i18next from "@/lib/i18n";
import jaLocale from "@/locales/ja.json";
import {
  STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS,
  ensureStructureHealthRecountTranslations,
} from "./structureHealthRecountTranslations";

const PREFIX = "narrativeMaintenance.health";
const KEYS = ["noteRestoreRecount", "noteBackupRestoreRecount"] as const;

// 問 479 で確定した、ワークスペース全体のバックアップ復元の注（英文は案 A。backup は画面の既存語）。
const CONFIRMED_BACKUP_NOTE = {
  ja: "ワークスペース全体をバックアップから復元した時は、注意と判断を数え直しません。ファイルに入っていた一覧と判断が、そのまま残ります。次に名前か別名を保存すると、注意を数え直します。",
  en: "When the entire workspace is restored from a backup, attention items and decisions are not counted again. The list and decisions saved in that backup are kept as they are. The next time you save a name or alias, attention items are counted again.",
} as const;

describe("structure health recount notes", () => {
  it("registers each key in ja and en without replacing the startup strings", () => {
    ensureStructureHealthRecountTranslations();

    for (const key of KEYS) {
      for (const lng of ["ja", "en"] as const) {
        expect(i18next.t(`${PREFIX}.${key}`, { lng })).toBe(
          STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS[lng].narrativeMaintenance
            .health[key],
        );
      }
    }
    // 起動時の辞書の既存の注は、登録の後も同じ文のまま。
    expect(i18next.t(`${PREFIX}.noteDecisionReset`, { lng: "ja" })).toBe(
      jaLocale.narrativeMaintenance.health.noteDecisionReset,
    );
  });

  it("keeps the confirmed wording of the workspace backup note", () => {
    ensureStructureHealthRecountTranslations();

    expect(i18next.t(`${PREFIX}.noteBackupRestoreRecount`, { lng: "ja" })).toBe(
      CONFIRMED_BACKUP_NOTE.ja,
    );
    expect(i18next.t(`${PREFIX}.noteBackupRestoreRecount`, { lng: "en" })).toBe(
      CONFIRMED_BACKUP_NOTE.en,
    );
  });

  it("registers again without changing the result", () => {
    ensureStructureHealthRecountTranslations();
    ensureStructureHealthRecountTranslations();

    for (const key of KEYS) {
      expect(i18next.t(`${PREFIX}.${key}`, { lng: "ja" })).toBe(
        STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS.ja.narrativeMaintenance.health[
          key
        ],
      );
    }
  });
});
