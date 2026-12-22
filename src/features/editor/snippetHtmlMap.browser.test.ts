import { expect, it } from "vitest";
import {
  acceptedIds,
  cases,
  checkAccepted,
  read,
} from "./__tests__/snippetHtmlMapCases";

it.each(acceptedIds)("Chromium で %s の全文字と位置が一致する", checkAccepted);

it("混在した大小文字や段落の終了省略も reader 自体は読める", () => {
  const y = read(cases.held["mixed-case-close"].html).child(0).child(1);
  expect(y.text).toBe("Y");
  expect(y.marks.map((mark) => mark.type.name)).toEqual(["bold"]);
  const doc = read(cases.held["omitted-paragraph-before-paragraph"].html);
  expect(
    doc.children.map((node) => [node.type.name, node.textContent]),
  ).toEqual([
    ["paragraph", "A"],
    ["paragraph", "B"],
  ]);
});

it("深さ上限の pre/code でも同じ文字を指す", () => {
  const doc = read(
    "<blockquote>".repeat(62) +
      "<pre><code>X</code></pre>" +
      "</blockquote>".repeat(62),
  );
  expect(doc.textBetween(63, 64)).toBe("X");
});

it("保留した末尾の属性を reader はそのまま保持しない", () => {
  const block = read(cases.held["late-modified"].html).child(1);
  expect(block.attrs.modified).toBe(false);
  const mention = read(cases.held["late-mention-ids"].html).child(1).child(0);
  expect(mention.attrs).toMatchObject({ id: "a", label: "N" });
});
