import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ja from "./connectionsLocales/ja.json";
import en from "./connectionsLocales/en.json";

const copy = {
  title: ["つながりを調べる", "See how two entries are connected"],
  entryHint: [
    "この項目と別の項目が、どの関係でつながっているかを調べます。",
    "See which relations connect this entry to another one.",
  ],
  thisEntry: ["この項目：{{name}}", "This entry: {{name}}"],
  otherEntry: ["相手の項目：{{name}}", "Other entry: {{name}}"],
  otherEntryLabel: ["相手の項目", "Other entry"],
  searchPlaceholder: ["名前で検索...", "Search by name..."],
  pickNone: ["一致する項目はありません。", "No matching entries."],
  pickSame: [
    "同じ項目は選べません。別の項目を選んでください。",
    "You can't choose the same entry. Choose a different one.",
  ],
  pickChange: ["選び直す", "Change"],
  excludedTag: ["（AI から除外）", "(Exclude from AI)"],
  kindCharacter: ["人物", "Character"],
  kindLocation: ["場所", "Location"],
  kindItem: ["物", "Item"],
  kindLore: ["設定", "Lore"],
} as const;

function relationPath(locale: "ja" | "en") {
  return JSON.parse(readFileSync(`src/locales/${locale}.json`, "utf8")).chat
    .relationPath as Record<string, string>;
}

describe("つながり画面の文", () => {
  it("画面の文に道・段・path の言い方が残らない", () => {
    const values = [
      ...Object.values(ja.codex.connections),
      ...Object.values(en.codex.connections),
      ...Object.values(relationPath("ja")),
      ...Object.values(relationPath("en")),
    ];
    expect(
      values.filter((value) => /道|段|リレーションパス|path|step/i.test(value)),
    ).toEqual([]);
  });

  it("日本語と英語の鍵が対応する", () => {
    const normalize = (keys: string[]) =>
      keys.map((key) => key.replace(/_(one|other)$/, "")).sort();
    expect(normalize(Object.keys(ja.codex.connections))).toEqual(
      normalize(Object.keys(en.codex.connections)),
    );
  });

  it("決まった文を一字ずつ保つ", () => {
    Object.entries(copy).forEach(([key, [japanese, english]]) => {
      expect(
        ja.codex.connections[key as keyof typeof ja.codex.connections],
      ).toBe(japanese);
      expect(
        en.codex.connections[key as keyof typeof en.codex.connections],
      ).toBe(english);
    });
    const expected = {
      add: ["次の送信に添える", "Add to next message"],
      notice8: [
        "「AI から除外」の項目を通るため、AI に渡せません",
        'This connection includes an entry set to "Exclude from AI", so it can\'t be sent to AI.',
      ],
      notice9: [
        "選んだつながりが見つかりません。もう一度調べてください",
        "The selected connection can't be found. Search again.",
      ],
      notice14: [
        "送り直しには、選んだつながりを添えませんでした",
        "The selected connection wasn't added when the message was sent again.",
      ],
    };
    for (const [key, [japanese, english]] of Object.entries(expected)) {
      expect(relationPath("ja")[key]).toBe(japanese);
      expect(relationPath("en")[key]).toBe(english);
    }
  });
});
