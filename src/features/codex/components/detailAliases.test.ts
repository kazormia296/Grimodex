import { describe, expect, it } from "vitest";
import { detailAliases, displayAliases } from "./detailAliases";

describe("detailAliases の読み方", () => {
  it.each([
    { raw: null, values: [] },
    { raw: undefined, values: [] },
    { raw: "", values: [] },
    { raw: "   ", values: [] },
    { raw: "[]", values: [] },
    { raw: '["別名"]', values: ["別名"] },
    { raw: '["別名",1,true]', values: ["別名", 1, true] },
  ])("$raw は読める列として扱う", ({ raw, values }) => {
    expect(detailAliases(raw).values).toEqual(values);
  });

  it.each([
    "[",
    "{}",
    '"x"',
    '["別名",null]',
    '["別名",{"a":1}]',
    '["別名",["入れ子"]]',
  ])("%s は読めない列として扱う", (raw) => {
    expect(detailAliases(raw).values).toBeNull();
  });

  it("数値と真偽値は画面に出る文字として表す", () => {
    expect(displayAliases(["別名", 1, true])).toEqual(["別名", "1", "true"]);
  });
});
