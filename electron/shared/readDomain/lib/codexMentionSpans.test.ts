import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  escapeHtmlText,
  mentionIdsInHtml,
  mentionSearchSecrets,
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

it.each(cases)(
  "reads the shared mention span case: $input",
  ({ input, expected, names }) => {
    expect(
      replaceMentionSpansInHtml(input, (id) => (id ? (names[id] ?? "") : "")),
    ).toBe(expected);
  },
);

it("keeps generated outside text and removes generated private names", () => {
  let seed = 0x51f15e;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  // kept は言及の外の手書きとして残る部分。閉じていない言及は後ろの文も隠す。
  const fragments = [
    {
      build: (name: string) =>
        `<span data-type="mention" data-id="h">${name}</span>`,
      kept: "",
      tail: true,
    },
    {
      build: (name: string) =>
        `<SPAN data-id='h' data-type='mention'>${name}</SPAN>`,
      kept: "",
      tail: true,
    },
    {
      build: (name: string) =>
        `<span data-type="mention" data-id="h" <span>${name}</span>`,
      kept: "",
      tail: false,
    },
    {
      build: (name: string) =>
        `<span data-type = "mention" data-id="h">${name}`,
      kept: "",
      tail: false,
    },
    {
      build: (name: string) =>
        `x<y="a <span data-type="mention" data-id="h">${name}</SPAN>`,
      kept: 'x<y="a ',
      tail: true,
    },
  ];
  for (let i = 0; i < 2000; i += 1) {
    const secret = `secret-${i}-${next().toString(16)}`;
    const outsideBefore = `outside-${i}-before`;
    const outsideAfter = `outside-${i}-after`;
    const fragment = fragments[next() % fragments.length]!;
    const output = replaceMentionSpansInHtml(
      `${outsideBefore}${fragment.build(secret)}${outsideAfter}`,
      () => "",
    );
    expect(output, `private name ${i}`).not.toContain(secret);
    expect(output, `outside text ${i}`).toBe(
      `${outsideBefore}${fragment.kept}${fragment.tail ? outsideAfter : ""}`,
    );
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

it("閉じていない言及は位置を進め、非表示の名前の候補を空文字にしない", () => {
  const body = '<p>KEY<span data-type = "mention" data-id="k_y';
  expect(mentionIdsInHtml(body)).toEqual([]);
  expect(mentionSearchSecrets(body)).toEqual([
    '<span data-type = "mention" data-id="k_y',
  ]);
  expect(
    replaceMentionSpansInHtml(body, (id) => `[${id}]`, { escapeTextLt: true }),
  ).toBe("<p>KEY[null]");
});

it("属性値に < を含む言及は、どこで切っても名前を残さない", () => {
  const full =
    '<span data-label="<秘<b>密" data-type="mention" data-id="h">秘密</span>';
  for (let end = full.length; end >= 2; end--) {
    const raw = `前${full.slice(0, end)}`;
    expect(
      replaceMentionSpansInHtml(raw, () => ""),
      `end=${end}`,
    ).toBe("前");
  }
});

it.each([
  ['<span data-type="mention" data-id="h" <span class="a">秘密', "前[null]"],
  ['<span data-type="mention" data-id="h"><em>秘密</em>', "前[null]"],
  ['<span data-type="mention" data-id="h" <b>秘密</b>後', "前[null]"],
  ['<span data-type="mention" data-id="h" <b>秘密</b>', "前[null]"],
  ['<span data-type="mention" data-id="h" </span>秘密</span>後', "前[null]"],
  [
    '<span data-type="mention" data-id="h" <span class="a">秘密</span>残り</span>後',
    "前[null]",
  ],
  ['<span data-type="mention" data-label="秘密\n</p>後', "前[null]"],
  [
    '<span data-id="h"\ndata-type="mention" <b>秘密</b></p><p>後</p>',
    "前[null]",
  ],
  ['<span data-label="a<span>b" data-type="mention" <b>秘密</b>後', "前[null]"],
  [
    '<span data-type="mention" data-label="x <span class="a">秘密</span>後',
    "前[null]",
  ],
  [
    '<span data-type="mention" data-id="h">秘密<span data-type="mention" <b></span>残り</span>後',
    "前[null]",
  ],
  [
    '<span data-type="mention" data-id="h"><span data-x="<span ">内</span>秘密</span>後',
    "前[h]後",
  ],
  ['<span data-type="mention" data-id="h">伏\n秘密</span>', "前[h]"],
])("壊れた言及や改行を含む言及の名前を残さない: %j", (tail, expected) => {
  const raw = `前${tail}`;
  expect(replaceMentionSpansInHtml(raw, (id) => `[${id}]`)).toBe(expected);
  expect(
    mentionSearchSecrets(raw).some((value) => value.includes("秘密")),
  ).toBe(true);
});

it("空の言及から空文字の候補を作らない", () => {
  for (const raw of [
    '<span data-type="mention" data-id="h"></span>',
    '<span data-type="mention" data-id="h">',
    '<span data-type="mention" data-id="">\n本文',
    '<span data-type="mention" <span></span>',
  ]) {
    expect(mentionSearchSecrets(raw), raw).not.toContain("");
  }
});

it.each([
  [
    '<span data-label="a<span>秘密" data-type="mention" data-id="h">名</span>後',
    "[h]後",
  ],
  [
    '<span data-type="mention" data-id="h">伏<!-- </span> -->秘密</span>後',
    "[h]後",
  ],
  ['<span data-type="mention" data-id="h">秘密</span>後\n次', "[h]後\n次"],
  [
    '<span data-type="other" data-type="mention">本文</span>後',
    '<span data-type="other" data-type="mention">本文</span>後',
  ],
  ['<span data-type="mention" data-id="h" /><em>秘密</em></span>後', "[h]後"],
  [
    '<span data-type="mention" data-id="h">秘密</h2><p>後</p>',
    "[null]</h2><p>後</p>",
  ],
])("読める言及は閉じタグまでを扱い、後ろを残す: %j", (raw, expected) => {
  expect(replaceMentionSpansInHtml(raw, (id) => `[${id}]`)).toBe(expected);
});

it("上書きされた属性の値と見慣れない属性名も照合の候補にする", () => {
  const raw =
    '<span data-type="mention" data-id="h" data-label="甲" data-label="乙" 丙>名</span>';
  expect(mentionSearchSecrets(raw)).toEqual(
    expect.arrayContaining(["甲", "乙", "丙", "名"]),
  );
});

it("data-kind が scene の言及は中の言及を判定し、未知の kind は番号を使わない", () => {
  const scenes =
    '<span data-type="mention" data-kind="scene" data-id="s">@場面<span data-type="mention" data-id="h">秘密</span></span>';
  const unknown =
    '<span data-type="mention" data-kind="Scene" data-id="u">秘密</span>';
  const raw = `${scenes}${unknown}後`;
  expect(mentionIdsInHtml(raw)).toEqual(["h"]);
  expect(replaceMentionSpansInHtml(raw, (id) => `[${id}]`)).toBe(
    '<span data-type="mention" data-kind="scene" data-id="s">@場面[h]</span>[null]後',
  );
  const secrets = mentionSearchSecrets(raw);
  expect(secrets).toContain("秘密");
  expect(secrets.some((value) => value.includes("@場面"))).toBe(false);
});

const PERF_BYTES = 200_000;
const repeated = (unit: string) =>
  unit.repeat(Math.ceil(PERF_BYTES / unit.length));
const elapsed = (run: () => unknown) => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

it("閉じタグの形の繰り返しを 1 秒以内に読む", () => {
  const raw = `前${repeated("</span ")}`;
  let output = "";
  expect(
    elapsed(() => {
      output = replaceMentionSpansInHtml(raw, () => "");
    }),
  ).toBeLessThan(1000);
  expect(output).toBe("前");
});

it("属性名や値の途中の < の繰り返しを 1 秒以内に読む", () => {
  for (const unit of ["<a b", '<b x=" y', "<span b", "<a x=y"]) {
    const raw = repeated(unit);
    expect(
      elapsed(() => replaceMentionSpansInHtml(raw, () => "")),
      unit,
    ).toBeLessThan(1000);
  }
});
