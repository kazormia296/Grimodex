import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHANGE_SINCE_LABELS } from "./chronicleChangeTranslations";

// 登録（addResourceBundle）は読み込み済みの辞書の object を書き換えるため、import した JSON ではなく、
// ディスクの原本を読んで、既存の辞書に同じキーが無いことを確かめる。
function sourceLocale(name: "ja" | "en"): Record<string, unknown> {
  const file = fileURLToPath(
    new URL(`../../locales/${name}.json`, import.meta.url),
  );
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

describe("取り込んだ時との違いの文言", () => {
  it("ja と en が同じキーを持つ", () => {
    expect(Object.keys(CHANGE_SINCE_LABELS.en).sort()).toEqual(
      Object.keys(CHANGE_SINCE_LABELS.ja).sort(),
    );
  });

  it("既存の辞書と同じキーを持たない（登録は overwrite=false のため、衝突すると後から入った値は使われない）", () => {
    for (const name of ["ja", "en"] as const) {
      const chronicle = sourceLocale(name).chronicle as
        | Record<string, unknown>
        | undefined;
      expect(chronicle?.changeSince).toBeUndefined();
    }
  });
});
