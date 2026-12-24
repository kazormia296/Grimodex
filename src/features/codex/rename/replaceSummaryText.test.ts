import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { summaryDocFromPlain, summaryPlain } from "../../../../electron/shared/summaryDocument";
import type { FlatSpan } from "./applyReplacementsToDoc";
import { replaceSummaryText, SummaryHeldError } from "./replaceSummaryText";

const raw = '{ "type": "doc", "content": [\n  { "type": "paragraph", "content": [\n    { "type": "text", "text": "😀 Al", "marks": [{ "type": "authorship", "attrs": { "source": "ai", "originalLength": 9007199254740993 } }] },\n    { "text": "ice / Alice", "type": "text", "marks": [{ "type": "authorship", "attrs": { "source": "human", "originalLength": 1.0 } }] },\n    { "type": "hardBreak" },\n    { "type": "text", "text": "Alice" }\n  ] },\n  { "type": "paragraph" },\n  { "type": "paragraph", "content": [{ "type": "text", "text": "Alice の友人", "marks": [{ "type": "authorship", "attrs": { "source": "unknown" } }] }] }\n] }';
const expected = '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 ","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"type":"text","text":"Bobby"},{"text":" / ","type":"text","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"text","text":"Bobby"},{"type":"hardBreak"},{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice の友人","marks":[{"type":"authorship","attrs":{"source":"unknown"}}]}]}]}';

describe("replaceSummaryText", () => {
  it.each([
    ["選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま", raw, [{ from: 3, to: 8 }, { from: 11, to: 16 }, { from: 17, to: 22 }], expected, 3],
    ["絵文字の前後で置き換える", '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 Alice"}]}]}', [{ from: 3, to: 8 }], '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 Bobby"}]}]}', 1],
    ["空の段落の前後で置き換える", '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}', [{ from: 0, to: 5 }, { from: 6, to: 11 }], '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Bobby"}]}]}', 2],
  ])("%s", (_name, input, spans, value, applied) => expect(replaceSummaryText(input as string, spans as FlatSpan[], "Bobby")).toEqual({ value, applied }));

  it("数は元の表記のまま", () => {
    for (const number of ["9007199254740993", "1.0000000000000001", "1.0", "-0", "1e3", "1e400", "12"]) {
      const input = `{"type":"doc","n":${number},"content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}`;
      expect(replaceSummaryText(input, [{ from: 0, to: 5 }], "Bobby").value).toContain(`"n":${number}`);
    }
  });

  it("選んでいない箇所は保存値のまま", () => expect(replaceSummaryText(raw, [{ from: 3, to: 8 }], "Bobby").value).toContain('"text":"Alice の友人"'));
  it("同じ表記だけなら値を変えず、適用数は 0", () => expect(replaceSummaryText('{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}', [{ from: 0, to: 5 }], "Alice")).toEqual({ value: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}', applied: 0 }));

  it("選んだ文字は無印の新しい名前になり、範囲の外は保存値のまま", () => {
    const input = '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x Alice y","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]}]}';
    expect(replaceSummaryText(input, [{ from: 2, to: 7 }], "Bobby").value).toBe('{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x ","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]},{"type":"text","text":"Bobby"},{"type":"text","text":" y","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]}]}');
  });

  it.each([
    ["対応付けられない時は値を返さずに止まる", '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"paragraph","content":[{"type":"text","text":"ice"}]}]}', [{ from: 0, to: 5 }], "Bobby"],
    ["対応付けられない時は値を返さずに止まる", '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]}]}', [{ from: 2, to: 7 }], "Bobby"],
    ["数を元の表記で書けない時は値を返さずに止まる", '{"type":"doc","n":9007199254740993,"content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}', [{ from: 0, to: 5 }], "Bobby"],
  ])("%s", (_name, input, spans, name) => expect(() => replaceSummaryText(input as string, spans as FlatSpan[], name as string)).toThrow());

  it("fixture の組と同じ結果になる", () => {
    const path = fileURLToPath(new URL("../../../../src-tauri/crates/grimodex-db/tests/fixtures/codex_summary_rename_cases.json", import.meta.url));
    const fixture = JSON.parse(readFileSync(path, "utf8")) as { cases: { value: string; newName: string; spans: FlatSpan[]; expected: string; applied: number }[] };
    for (const item of fixture.cases) expect(replaceSummaryText(item.value, item.spans, item.newName)).toEqual({ value: item.expected, applied: item.applied });
  });

  it("正規化された平文から作った文書も置き換える", () => {
    const input = summaryDocFromPlain("Alice");
    expect(summaryPlain(replaceSummaryText(input, [{ from: 0, to: 5 }], "Bobby").value)).toBe("Bobby");
  });
  it("概要に関する値を例外文へ含めない", () => expect(() => replaceSummaryText("not json Alice", [{ from: 0, to: 5 }], "Bobby")).toThrow());
  it("親が段落でない範囲は専用例外になる", () => expect(() => replaceSummaryText('{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]}]}', [{ from: 2, to: 7 }], "Bobby")).toThrow(SummaryHeldError));
});
