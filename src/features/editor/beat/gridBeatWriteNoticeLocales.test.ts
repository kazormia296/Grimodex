import i18next from "@/lib/i18n";
import { describe, expect, it } from "vitest";
import startupEnText from "@/locales/en.json?raw";
import startupJaText from "@/locales/ja.json?raw";
import en from "./gridBeatWriteNoticeLocales/en.json";
import ja from "./gridBeatWriteNoticeLocales/ja.json";
import { ensureGridBeatWriteNoticeTranslations } from "./gridBeatWriteNoticeI18n";

type Dict = Record<string, unknown>;

function flatKeys(dict: Dict, prefix = ""): string[] {
  return Object.entries(dict).flatMap(([key, value]) =>
    value !== null && typeof value === "object"
      ? flatKeys(value as Dict, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

const jaSection: Dict = ja.gridBeatWriteNotice;
const enSection: Dict = en.gridBeatWriteNotice;

describe("gridBeatWriteNotice の文言", () => {
  it("has the same keys in ja and en", () => {
    expect(flatKeys(enSection).sort()).toEqual(flatKeys(jaSection).sort());
  });

  it("has no empty value in either language", () => {
    for (const dict of [jaSection, enSection]) {
      for (const key of flatKeys(dict)) {
        const value = key
          .split(".")
          .reduce<unknown>((node, part) => (node as Dict)[part], dict);
        expect(value, key).toBeTruthy();
      }
    }
  });

  // 問412 で承認された四つの文。ja と en の両方を固定する（英語の C・D も含む）。
  // 文言を変えるには、もう一度の確認が要る。
  it("keeps the four approved wordings exactly in ja and en", () => {
    expect(jaSection).toEqual({
      changedElsewhere:
        "他の窓や別の操作で Beat が変わったか見つからないため、保存しませんでした。シーンを開き直してから、もう一度お試しください。",
      placed: "この Beat は本文に配置されているため、ここでは変更できません。",
      sceneUnavailable:
        "このシーンは見つからないか、アーカイブされているため、Beat を保存できませんでした。",
      dataUnreadable:
        "保存データを読めなかったため、Beat を保存できませんでした。もう一度お試しください。",
    });
    expect(enSection).toEqual({
      changedElsewhere:
        "The Beat was changed in another window or by another action, or could not be found, so it was not saved. Reopen the scene and try again.",
      placed:
        "This Beat is already placed in the scene body, so it cannot be changed here.",
      sceneUnavailable:
        "This scene was not found or is archived, so the Beat was not saved.",
      dataUnreadable:
        "The saved data could not be read, so the Beat was not saved. Please try again.",
    });
  });

  // 起動時に読まれる辞書へ入れると、旗が閉じていても起動時 JS の上限を超える（予算の上限は変えない）。
  // ファイルの中身を見る。import した値は、登録（深い結合）で同じ参照のまま書き換わるため。
  it("is kept out of the startup dictionaries", () => {
    expect(JSON.parse(startupJaText)).not.toHaveProperty("gridBeatWriteNotice");
    expect(JSON.parse(startupEnText)).not.toHaveProperty("gridBeatWriteNotice");
  });

  // 文を出す時に読まれると、ja と en の両方が翻訳の辞書に載る。
  it("registers both languages with the translation store", () => {
    ensureGridBeatWriteNoticeTranslations();
    expect(
      i18next.getResource("ja", "translation", "gridBeatWriteNotice.placed"),
    ).toBe(ja.gridBeatWriteNotice.placed);
    expect(
      i18next.getResource("en", "translation", "gridBeatWriteNotice.placed"),
    ).toBe(en.gridBeatWriteNotice.placed);
  });
});
