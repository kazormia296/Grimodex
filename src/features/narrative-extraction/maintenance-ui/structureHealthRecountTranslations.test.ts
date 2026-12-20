// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import i18next from "@/lib/i18n";
import jaLocale from "@/locales/ja.json";
import {
  STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS,
  ensureStructureHealthRecountTranslations,
} from "./structureHealthRecountTranslations";

const KEY = "narrativeMaintenance.health.noteRestoreRecount";

describe("structure health recount note", () => {
  it("registers the same key in ja and en without replacing the startup strings", () => {
    ensureStructureHealthRecountTranslations();

    expect(i18next.t(KEY, { lng: "ja" })).toBe(
      STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS.ja.narrativeMaintenance.health
        .noteRestoreRecount,
    );
    expect(i18next.t(KEY, { lng: "en" })).toBe(
      STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS.en.narrativeMaintenance.health
        .noteRestoreRecount,
    );
    // 起動時の辞書の既存の注は、登録の後も同じ文のまま。
    expect(
      i18next.t("narrativeMaintenance.health.noteDecisionReset", { lng: "ja" }),
    ).toBe(jaLocale.narrativeMaintenance.health.noteDecisionReset);
  });

  it("registers again without changing the result", () => {
    ensureStructureHealthRecountTranslations();
    ensureStructureHealthRecountTranslations();

    expect(i18next.t(KEY, { lng: "ja" })).toBe(
      STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS.ja.narrativeMaintenance.health
        .noteRestoreRecount,
    );
  });
});
