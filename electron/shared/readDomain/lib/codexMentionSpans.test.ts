import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  escapeHtmlText,
  mentionIdsInHtml,
  replaceMentionSpansInHtml,
} from "./codexMentionSpans.js";

const mention =
  '<span data-label="旧>名" data-id="x" data-type="mention"><span>内</span>@旧名</span>';
const scene =
  '<span data-type="mention" data-kind="scene" data-id="s">@場面</span>';
const link =
  '<span data-codex-semantic-link="" data-codex-entry-label="旧名">地の文</span>';
const name = (id: string | null) => (id === "x" ? "@今の名" : "");
const cases = JSON.parse(
  readFileSync(new URL("./mentionSpanCases.json", import.meta.url), "utf8"),
) as { input: string; expected: string; names: Record<string, string> }[];

it("reads the shared mention span cases", () => {
  for (const testCase of cases) {
    expect(
      replaceMentionSpansInHtml(testCase.input, (id) =>
        id ? (testCase.names[id] ?? "") : "",
      ),
      testCase.input,
    ).toBe(testCase.expected);
  }
});

it("keeps generated outside text and removes generated private names", () => {
  let seed = 0x51f15e;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  const fragments = [
    (name: string) => `<span data-type="mention" data-id="h">${name}</span>`,
    (name: string) => `<SPAN data-id='h' data-type='mention'>${name}</SPAN>`,
    (name: string) => `<span data-type="mention" data-id="h" <span>${name}</span>`,
    (name: string) => `<span data-type = "mention" data-id="h">${name}`,
    (name: string) => `x<y="a <span data-type="mention" data-id="h">${name}</SPAN>`,
  ];
  for (let i = 0; i < 2000; i += 1) {
    const secret = `secret-${i}-${next().toString(16)}`;
    const outsideBefore = `outside-${i}-before`;
    const outsideAfter = `outside-${i}-after`;
    const fragment = fragments[next() % fragments.length]!(secret);
    const output = replaceMentionSpansInHtml(
      `${outsideBefore}${fragment}${outsideAfter}`,
      () => "",
    );
    expect(output, `private name ${i}`).not.toContain(secret);
    expect(output, `outside text ${i}`).toContain(`${outsideBefore}${outsideAfter}`);
  }
});

it("印だけを判定し、属性順・引用符・深さを考慮して完全な言及だけを数える", () => {
  const outer = '<span data-entry-id="x" data-role="mentioned">';
  const missing = '<span data-type="mention">@旧名</span>';
  const hidden =
    '<span data-type="mention" data-kind="codex" data-id="y">@秘</span>';
  const raw = `${outer}<mark class="m">${mention}</mark>${scene}${hidden}${missing}${mention}@手書き</span>`;
  expect(mentionIdsInHtml(raw)).toEqual(["x", "y"]);
  expect(replaceMentionSpansInHtml(raw, name)).toBe(
    `${outer}<mark class="m">@今の名</mark>${scene}@今の名@手書き</span>`,
  );
  expect(escapeHtmlText('A&<>"')).toBe("A&amp;&lt;&gt;&quot;");
});

it.each([
  "HP<MAX の時に鍵が光る。第三章で回収",
  "I </3 you と書かれた手紙が鍵になる",
  "前<spanish",
  "前<SPAN",
])("手書きの意図で span ではない < を残す: %s", (raw) => {
  expect(replaceMentionSpansInHtml(raw, name)).toBe(raw);
});

const hiddenMention =
  '<span data-type="mention" data-id="hidden-id" data-label="隠した名">隠した名</span>';

it("比較の後ろの言及も判定し、非表示の名前を除く", () => {
  const raw = `a<b と ${hiddenMention}で終わる`;
  expect(mentionIdsInHtml(raw)).toEqual(["hidden-id"]);
  expect(replaceMentionSpansInHtml(raw, name)).toBe("a<b と で終わる");
});

it("属性の引用符の中の < は別のタグの始まりにしない", () => {
  const raw = hiddenMention.replace('data-label="', 'data-label="<b>');
  expect(replaceMentionSpansInHtml(`${raw}後`, name)).toBe("後");
});

it("どこで切った言及にも非表示の名前や id を残さない", () => {
  for (let end = hiddenMention.length; end >= 0; end--) {
    const raw = `前${hiddenMention.slice(0, end)}`;
    expect(replaceMentionSpansInHtml(raw, name), `end=${end}`).toBe(
      end === 1 ? "前<" : "前",
    );
  }
});

it.each([
  "</",
  "</s",
  "</sp",
  "</spa",
  "</span",
  '<span data-type="mention" data-id="x',
  '<span data-type="mention" data-id="x" data-label="名">@名',
  '<span data-type="mention" data-id="x" data-label="名">@名</sp',
  '<span data-label="名>名"',
])("切れたタグや言及は末尾まで除く: %s", (tail) => {
  expect(mentionIdsInHtml(tail)).toEqual([]);
  expect(replaceMentionSpansInHtml(`前${tail}`, name)).toBe("前");
});

it("引用が次のタグを飲み込まず、閉じるタグの大小文字も扱う", () => {
  const raw = 'x<y="a <span data-type="mention" data-id="x">@旧名</SPAN>';
  expect(replaceMentionSpansInHtml(raw, name)).toBe('x<y="a @今の名');
  for (const text of ["HP<MAX", "A</B", "<3", "a<b>c"]) {
    expect(replaceMentionSpansInHtml(text, name)).toBe(text);
  }
});

it("意味づけの属性だけを指定時に外し、印のない文は保つ", () => {
  for (const raw of ['<span class="c">本文', "@手書き 1 < 2", link]) {
    expect(replaceMentionSpansInHtml(raw, name)).toBe(raw);
  }
  expect(
    replaceMentionSpansInHtml(link, name, { dropSemanticLinks: true }),
  ).toBe("地の文");
});
