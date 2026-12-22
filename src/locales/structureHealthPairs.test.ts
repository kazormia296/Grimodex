import { describe, expect, it } from "vitest";
import en from "./en.json";
import ja from "./ja.json";

const HEALTH_KEYS = [
  "fresh",
  "reanchorable",
  "contentStale",
  "contextStale",
  "coverageStale",
  "sourceMissing",
  "rowTitle",
  "rowCount",
  "rowCountOnlyNote",
  "rowSupplement",
  "uncheckedLabel",
  "unrecordedLabel",
  "stateConfirmed",
  "stateDismissed",
  "stateSnoozed",
  "listNote",
  "incompleteNote",
  "showMore",
  "noteSameName",
  "noteAliasConflict",
  "noteDecisionReset",
  "snoozeButton",
  "confirmButton",
  "dismissButton",
  "reopenButton",
  "snoozeWeek",
  "snoozeMonth",
  "decisionRefused",
  "decisionStale",
] as const satisfies readonly (keyof typeof ja.narrativeMaintenance.health)[];

const messagePairs = [
  ...HEALTH_KEYS.map((key) => ({
    key: `narrativeMaintenance.health.${key}`,
    ja: ja.narrativeMaintenance.health[key],
    en: en.narrativeMaintenance.health[key],
  })),
  {
    key: "narrativeMaintenance.previewNote",
    ja: ja.narrativeMaintenance.previewNote,
    en: en.narrativeMaintenance.previewNote,
  },
  {
    key: "narrativeMaintenance.principles",
    ja: ja.narrativeMaintenance.principles,
    en: en.narrativeMaintenance.principles,
  },
  {
    key: "narrativeMaintenance.inbox.partialNote",
    ja: ja.narrativeMaintenance.inbox.partialNote,
    en: en.narrativeMaintenance.inbox.partialNote,
  },
] as const;

function placeholders(value: string): string[] {
  return [
    ...new Set(value.match(/\{\{(?:name|count|date|value)\}\}/gu) ?? []),
  ].sort();
}

describe("構造健全性の日本語・英語翻訳", () => {
  it("健全性の全鍵と変更した3鍵が両言語の同じ位置にあり、空でない", () => {
    const expectedHealthKeys = [...HEALTH_KEYS].sort();
    expect(Object.keys(ja.narrativeMaintenance.health).sort()).toEqual(
      expectedHealthKeys,
    );
    expect(Object.keys(en.narrativeMaintenance.health).sort()).toEqual(
      expectedHealthKeys,
    );

    for (const { key, ja: japanese, en: english } of messagePairs) {
      expect(japanese.trim(), `${key} (ja)`).not.toBe("");
      expect(english.trim(), `${key} (en)`).not.toBe("");
    }
  });

  it("差し込み記号の集合が日英で一致する", () => {
    for (const { key, ja: japanese, en: english } of messagePairs) {
      expect(placeholders(japanese), key).toEqual(placeholders(english));
    }
  });
});
