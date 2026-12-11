import { expect, it } from "vitest";
import {
  acceptedIds,
  cases,
  checkAccepted,
  read,
} from "./__tests__/snippetHtmlMapCases";

it.each(acceptedIds)("Chromium で %s の全文字と位置が一致する", checkAccepted);

it("保留した末尾の属性を reader はそのまま保持しない", () => {
  const block = read(cases.held["late-modified"].html).child(1);
  expect(block.attrs.modified).toBe(false);
  const mention = read(cases.held["late-mention-ids"].html).child(1).child(0);
  expect(mention.attrs).toMatchObject({ id: "a", label: "N" });
});
