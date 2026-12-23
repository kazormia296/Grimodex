import i18next from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";

// 字句は決まった文のまま。数字だけが件数に入る。
describe("読みをまとめて追加した結果の文", () => {
  let instance: ReturnType<typeof i18next.createInstance>;

  beforeAll(async () => {
    instance = i18next.createInstance();
    await instance.init({
      lng: "ja",
      fallbackLng: "ja",
      resources: { ja: { translation: ja }, en: { translation: en } },
      interpolation: { escapeValue: false },
    });
  });

  const say = (lng: "ja" | "en", key: string, values: Record<string, number>) =>
    String(instance.t(key, { ...values, lng }));

  it("一部が保存できなかった時の文（ja）", () => {
    expect(
      say("ja", "codex.readings.backfillPartial", { count: 8, failed: 2 }),
    ).toBe(
      "8 件の読みを追加しました。2 件は保存できませんでした。もう一度実行すると保存できることがあります。",
    );
  });

  it("一部が保存できなかった時の文（en）", () => {
    expect(
      say("en", "codex.readings.backfillPartial", { count: 8, failed: 2 }),
    ).toBe(
      "Added 8 readings. 2 could not be saved. Running it again may save them.",
    );
  });

  it("途中で失敗した時の文（ja）", () => {
    expect(say("ja", "codex.readings.backfillInterrupted", { count: 8 })).toBe(
      "読みの追加に失敗しました（8 件は追加済みです）。",
    );
  });

  it("途中で失敗した時の文（en）", () => {
    expect(say("en", "codex.readings.backfillInterrupted", { count: 8 })).toBe(
      "Failed to add readings (8 were already added).",
    );
  });

  it("一つも保存できなかった時は、件数を入れない元の失敗の文（ja・en）", () => {
    expect(instance.t("codex.readings.backfillFailed", { lng: "ja" })).toBe(
      "読みの一括推定に失敗しました",
    );
    expect(instance.t("codex.readings.backfillFailed", { lng: "en" })).toBe(
      "Bulk reading estimation failed",
    );
  });

  it("全部保存できた時は、今の文のまま（ja・en）", () => {
    expect(say("ja", "codex.readings.backfillDone", { count: 8 })).toBe(
      "8 件の読みを登録しました",
    );
    expect(say("en", "codex.readings.backfillDone", { count: 8 })).toBe(
      "Registered 8 readings",
    );
  });
});
