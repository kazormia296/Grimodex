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
  '<span data-type="mention" data-id="x',
  '<span data-type="mention" data-id="x" data-label="名">@名',
  '<span data-type="mention" data-id="x" data-label="名">@名</sp',
  '<span data-label="名>名"',
])("切れたタグや言及は末尾まで除く: %s", (tail) => {
  expect(mentionIdsInHtml(tail)).toEqual([]);
  expect(replaceMentionSpansInHtml(`前${tail}`, name)).toBe("前");
});

it("意味づけの属性だけを指定時に外し、印のない文は保つ", () => {
  for (const raw of ['<span class="c">本文', "@手書き 1 < 2", link]) {
    expect(replaceMentionSpansInHtml(raw, name)).toBe(raw);
  }
  expect(
    replaceMentionSpansInHtml(link, name, { dropSemanticLinks: true }),
  ).toBe("地の文");
});
