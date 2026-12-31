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
  cannotVerifyTag: ["確かめられません", "Can't verify"],
  cannotVerifyNotice: [
    "除外の確認ができないため、この項目は AI に渡せません。",
    "This item can't be sent to AI because its exclusion status couldn't be checked.",
  ],
  kindCharacter: ["人物", "Character"],
  kindLocation: ["場所", "Location"],
  kindItem: ["物", "Item"],
  kindLore: ["設定", "Lore"],
  filterName: ["関係の名前", "Relation name"],
  filterDirection: ["向き", "Direction"],
  filterKind: ["間に入る項目の種類", "Kinds of entries in between"],
  filterEvidence: ["根拠の記録", "Evidence record"],
  filterRecorded: ["記録あり", "Recorded"],
  filterUnrecorded: ["記録なし", "Not recorded"],
  showEvidence: ["根拠を見る", "Show evidence"],
  hideEvidence: ["根拠を閉じる", "Hide evidence"],
  evidenceRecorded: [
    "根拠の記録あり（本文から自動で取り出した時の記録です。本文の引用ではありません）",
    "Evidence recorded (from automatic extraction from the text; not a quote)",
  ],
  evidenceUnrecorded: [
    "根拠の記録なし（自動で取り出した記録がない関係です）",
    "No evidence record (no automatic extraction record for this relation)",
  ],
  filterAll: ["全部", "All"],
  filterActive: ["絞り込み中", "Filtered"],
  filterClear: ["絞り込みを解除", "Clear filters"],
  dirForward: ["登録の向きどおり", "Along the direction you set"],
  dirReverse: ["逆向き", "Reverse"],
  dirNone: ["向きなし", "No direction"],
  filterZero: [
    "絞り込みに合うつながりが見つかりません。",
    "No connections match the filters.",
  ],
  filterZeroHint: [
    "絞り込みを解除すると、つながりが出ます。",
    "Clear the filters to see the connections.",
  ],
  searching: ["つながりを調べています…", "Looking for connections…"],
  listHeading: [
    "見つかったつながり（間の項目が少ない順）",
    "Connections found (fewest entries in between first)",
  ],
  depthNote: [
    "登録した関係をたどって見つけた、間に {{max}} 項目まで入るつながりです。それより多く入る物は出ません。",
    "Connections found by following your relations, with up to {{max}} entries in between. Longer ones are not shown.",
  ],
  arrowNote: [
    "→ は登録した時の向きどおり。← は逆向き。↔ は向きの無い関係。",
    "→ follows the direction you set. ← is the reverse. ↔ has no direction.",
  ],
  direct: ["直接つながっている", "Directly connected"],
  between: ["間に {{count}} 項目", "{{count}} entry in between"],
  link: [
    " {{arrow}}（{{label}}）{{arrow}} ",
    " {{arrow}} ({{label}}) {{arrow}} ",
  ],
  notConnected: [
    "この 2 つの項目は、つながっていません。",
    "These two entries are not connected.",
  ],
  notConnectedHint: [
    "関係を足すと、つながることがあります。",
    "Adding a relation may connect them.",
  ],
  tooFar: [
    "この 2 つの項目はつながっていますが、間に {{min}} 項目以上入るため、ここには出ません。",
    "These two entries are connected, but with more than {{max}} entries in between, so the connection is not shown here.",
  ],
  cutoffHeading: ["これ以上は調べていません", "The search stopped here"],
  cutoffPaths: [
    "つながりが {{limit}} 件見つかったので、ここで止めています。",
    "The search stopped after finding {{limit}} connections.",
  ],
  cutoffExpansions: [
    "調べる量が上限に達したため、ここで止めています。",
    "The search reached its limit, so it stopped here.",
  ],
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
      [...new Set(keys.map((key) => key.replace(/_(one|other)$/, "")))].sort();
    expect(normalize(Object.keys(ja.codex.connections))).toEqual(
      normalize(Object.keys(en.codex.connections)),
    );
  });

  it("決まった文を一字ずつ保つ", () => {
    Object.entries(copy).forEach(([key, [japanese, english]]) => {
      expect(
        ja.codex.connections[key as keyof typeof ja.codex.connections],
      ).toBe(japanese);
      if (key === "between") {
        expect(en.codex.connections.between_one).toBe(
          "{{count}} entry in between",
        );
        expect(en.codex.connections.between_other).toBe(
          "{{count}} entries in between",
        );
      } else {
        expect(
          en.codex.connections[key as keyof typeof en.codex.connections],
        ).toBe(english);
      }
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
