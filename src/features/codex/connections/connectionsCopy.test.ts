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

const classification = {
  title: ["関係の名前を分類する", "Group relationship names"],
  names: ["AI に送る名前", "Names to send to AI"],
  description: [
    "送るのは、下の関係の名前と、今ある分類の名前だけです。項目の名前や本文は送りません。",
    "Only the relationship names and existing group names below are sent. Entry names and text are not sent.",
  ],
  destination: [
    "送り先：{{provider}}（{{model}}）",
    "Sent to: {{provider}} ({{model}})",
  ],
  existing: ["今ある分類", "Existing groups"],
  excluded: [
    "「AI から除外」や「手動のみ」の項目とだけ結ばれた名前など、{{count}} 件は送りません。",
    '{{count}} name is not sent, such as a name used only with entries set to "Exclude from AI" or "Manual only".',
    '{{count}} names are not sent, such as names used only with entries set to "Exclude from AI" or "Manual only".',
  ],
  deferred: [
    "1 回に送れる関係の名前は {{max}} 件までです。あと {{count}} 件は、次に分類できます。",
    "Up to {{max}} relationship names can be sent at once. {{count}} more can be grouped next time.",
    "Up to {{max}} relationship names can be sent at once. {{count}} more can be grouped next time.",
  ],
  send: ["この名前を AI に送る", "Send these names to AI"],
  notice: [
    "送った後は取り消せません。送った名前は AI 監査の記録に入り、項目や作品を消しても残ります。返った分類は、分類の無い関係にそのまま付きます。まとめて外すことはできませんが、関係ごとに直せます。",
    "Sending can't be undone. The names are kept in the AI audit log, even after you delete the entries or the work. The returned groups are added to ungrouped relationships right away. They can't be removed all at once, but you can change each one.",
  ],
  omit: ["この回は送らない", "Don't send this time"],
  edit: ["分類を変える", "Change group"],
  remove: ["未分類にする", "Remove from group"],
  sending: ["分類しています…", "Grouping…"],
  namesChanged: [
    "送る名前が変わりました。もう一度確かめてください。",
    "The names to send have changed. Please check them again.",
  ],
  confirmationFailed: [
    "除外の設定を確かめられないため、送りませんでした。",
    "Nothing was sent because the exclusion settings couldn't be checked.",
  ],
  empty: ["分類する名前はありません。", "There are no names to group."],
  done: [
    "{{count}} 件の関係に分類を付けました。",
    "A group was added to {{count}} relationship.",
    "Groups were added to {{count}} relationships.",
  ],
  skipped: [
    "途中で変わった {{count}} 件には付けていません。",
    "{{count}} relationship that changed in the meantime was skipped.",
    "{{count}} relationships that changed in the meantime were skipped.",
  ],
  partial: [
    "{{done}} 件に付けた所で止まりました。残りの {{count}} 件には付いていません。",
    "Stopped after adding groups to {{done}} relationships. {{count}} is still ungrouped.",
    "Stopped after adding groups to {{done}} relationships. {{count}} are still ungrouped.",
  ],
  failed: [
    "分類できませんでした。関係は変わっていません。",
    "Couldn't group the names. Your relationships are unchanged.",
  ],
  category: ["分類", "Group"],
  ungrouped: ["未分類", "Ungrouped"],
  ai: ["AI が付けた分類", "Added by AI"],
  human: ["自分で付けた分類", "Added by you"],
  noMatch: [
    "分類できる名前はありませんでした。関係は変わっていません。",
    "No names could be grouped. Your relationships are unchanged.",
  ],
  routeChanged: [
    "送り先が変わりました。もう一度確かめてください。",
    "The destination has changed. Please check it again.",
  ],
} as const;

function relationPath(locale: "ja" | "en") {
  return JSON.parse(readFileSync(`src/locales/${locale}.json`, "utf8")).chat
    .relationPath as Record<string, string>;
}

describe("つながり画面の文", () => {
  it("画面の文に道・段・path の言い方が残らない", () => {
    const { classify: jaLabels, ...jaOther } = ja.codex.connections;
    const { classify: enLabels, ...enOther } = en.codex.connections;
    const values = [
      ...Object.values(jaLabels),
      ...Object.values(enLabels),
      ...Object.values(jaOther),
      ...Object.values(enOther),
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

  it("分類の文と単数・複数の表記がそろう", () => {
    const japanese: Record<string, string> = {};
    const english: Record<string, string> = {};
    for (const [key, [jaText, one, other]] of Object.entries(classification)) {
      japanese[key] = jaText;
      if (other) {
        english[key + "_one"] = one;
        english[key + "_other"] = other;
      } else english[key] = one;
    }
    expect(ja.codex.connections.classify).toEqual(japanese);
    expect(en.codex.connections.classify).toEqual(english);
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
