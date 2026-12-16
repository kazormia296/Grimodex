import i18next from "@/lib/i18n";
import { describe, expect, it } from "vitest";
import startupEnText from "@/locales/en.json?raw";
import startupJaText from "@/locales/ja.json?raw";
import en from "./stateHistoryLocales/en.json";
import ja from "./stateHistoryLocales/ja.json";
import { ensureStateHistoryTranslations } from "./stateHistoryI18n";

type Dict = Record<string, unknown>;

function flatKeys(dict: Dict, prefix = ""): string[] {
  return Object.entries(dict).flatMap(([key, value]) =>
    value !== null && typeof value === "object"
      ? flatKeys(value as Dict, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

const jaSection: Dict = ja.codex.stateHistory;
const enSection: Dict = en.codex.stateHistory;

describe("codex.stateHistory の文言", () => {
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

  // 問410（回答済み）の 4 つ。文言を変えるには、もう一度の確認が要る。
  it("keeps the four wordings approved in question 410 exactly", () => {
    expect(jaSection.empty).toBe("この項目の変化は、まだありません。");
    expect(jaSection.entryNotFound).toBe(
      "この項目は、この作品に見つかりません。",
    );
    expect(jaSection.invalidCursor).toBe(
      "続きを読めませんでした。先頭から読み直してください。",
    );
    expect(jaSection.unavailable).toBe(
      "履歴を開けませんでした。もう一度お試しください。",
    );
  });

  // 起動時に読まれる辞書へ入れると、旗が閉じていても起動時 JS の上限を超える（予算の上限は変えない）。
  // ファイルの中身を見る。import した値は、登録（深い結合）で同じ参照のまま書き換わるため。
  it("is kept out of the startup dictionaries", () => {
    expect(JSON.parse(startupJaText).codex).not.toHaveProperty("stateHistory");
    expect(JSON.parse(startupEnText).codex).not.toHaveProperty("stateHistory");
  });

  // 節の module を読むと、ja と en の両方が翻訳の辞書に載る。
  it("registers both languages with the translation store", () => {
    ensureStateHistoryTranslations();
    expect(
      i18next.getResource("ja", "translation", "codex.stateHistory.title"),
    ).toBe(ja.codex.stateHistory.title);
    expect(
      i18next.getResource("en", "translation", "codex.stateHistory.title"),
    ).toBe(en.codex.stateHistory.title);
  });
});
