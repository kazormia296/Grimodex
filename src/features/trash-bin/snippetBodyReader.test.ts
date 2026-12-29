// @vitest-environment happy-dom
import { expect, it } from "vitest";
import {
  readSnippetBody,
  readSnippetBodyForAi,
  readSnippetMentionIdsForAi,
} from "./snippetBodyReader";
import { installSnippetBodyReader, snippetBodyText } from "./snippetBodyText";

const names = new Map([["v", "今の名"]]);
const html =
  '<p>@手書き<span data-type="mention" data-label="旧名" data-id="v">@旧名</span><span data-type="mention" data-id="h" data-label="秘">@秘</span><span data-type="mention" data-id="missing">@不明</span><span data-type="mention" data-label="なし">@なし</span></p>';
const json = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "本文" },
        { type: "mention", attrs: { id: "v", label: "旧名" } },
      ],
    },
  ],
});

it("未登録では AI の HTML だけ空。登録後も退避と挿入は保存時の名前を読む", () => {
  expect(readSnippetBody(html)).toBe(html);
  expect(readSnippetBodyForAi(html, names)).toBe("");
  expect(readSnippetMentionIdsForAi(html)).toEqual([]);
  for (const raw of [json, "@手書き"]) {
    expect(readSnippetBodyForAi(raw, names)).toBe(readSnippetBody(raw));
    expect(readSnippetMentionIdsForAi(raw)).toEqual([]);
  }
  installSnippetBodyReader();
  expect(readSnippetBody(html)).toContain("@旧名@秘");
  expect(snippetBodyText(html)).toBe(readSnippetBody(html));
  expect(readSnippetMentionIdsForAi(html + html)).toEqual([
    "v",
    "h",
    "missing",
  ]);
  expect(readSnippetBodyForAi(html, names)).toBe("@手書き@今の名");
  expect(readSnippetBodyForAi(json, names)).toBe("本文");
  expect(readSnippetMentionIdsForAi(json)).toEqual([]);
  const other =
    '<p><ruby data-base="語" data-annotation="ご">語<rt>ご</rt></ruby><br>次</p><p><span data-type="mention" data-kind="scene" data-id="s" data-label="場面">@場面</span></p>';
  expect(readSnippetBodyForAi(other, names)).toBe("語\n次\n@場面");
  expect(readSnippetMentionIdsForAi(other)).toEqual([]);
});
