import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  summaryDocFromPlain,
  summaryPlain,
} from "../../../../electron/shared/summaryDocument";
import { applyReplacementsToString } from "./applyReplacementsToDoc";
import type { FlatSpan } from "./applyReplacementsToDoc";
import { replaceSummaryText, SummaryHeldError } from "./replaceSummaryText";

vi.mock("./applyReplacementsToDoc", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./applyReplacementsToDoc")>();
  return {
    ...actual,
    applyReplacementsToString: vi.fn(actual.applyReplacementsToString),
  };
});

const raw =
  '{ "type": "doc", "content": [\n  { "type": "paragraph", "content": [\n    { "type": "text", "text": "😀 Al", "marks": [{ "type": "authorship", "attrs": { "source": "ai", "originalLength": 9007199254740993 } }] },\n    { "text": "ice / Alice", "type": "text", "marks": [{ "type": "authorship", "attrs": { "source": "human", "originalLength": 1.0 } }] },\n    { "type": "hardBreak" },\n    { "type": "text", "text": "Alice" }\n  ] },\n  { "type": "paragraph" },\n  { "type": "paragraph", "content": [{ "type": "text", "text": "Alice の友人", "marks": [{ "type": "authorship", "attrs": { "source": "unknown" } }] }] }\n] }';
const forward =
  '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 ","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"text":" / ","type":"text","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"hardBreak"},{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice の友人","marks":[{"type":"authorship","attrs":{"source":"unknown"}}]}]}]}';
const fixturePath = fileURLToPath(
  new URL(
    "../../../../src-tauri/crates/grimodex-db/tests/fixtures/codex_summary_rename_cases.json",
    import.meta.url,
  ),
);
const jsonWithRaw = JSON as typeof JSON & {
  rawJSON?: (text: string) => unknown;
};

describe("replaceSummaryText", () => {
  beforeEach(() => {
    vi.mocked(applyReplacementsToString).mockClear();
  });

  it.each([
    [
      "選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま",
      raw,
      [
        { from: 3, to: 8 },
        { from: 11, to: 16 },
        { from: 17, to: 22 },
      ],
      forward,
      3,
    ],
    [
      "選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 Alice"}]}]}',
      [{ from: 3, to: 8 }],
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 Bobby"}]}]}',
      1,
    ],
    [
      "選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}',
      [
        { from: 0, to: 5 },
        { from: 7, to: 12 },
      ],
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Bobby"}]}]}',
      2,
    ],
  ])("%s", (_name, input, spans, value, applied) => {
    expect(
      replaceSummaryText(input as string, spans as FlatSpan[], "Bobby"),
    ).toEqual({ value, applied });
  });

  it("選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま", () => {
    const input =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"xAl","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":"i"},{"type":"text","text":"cey","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}';
    expect(replaceSummaryText(input, [{ from: 1, to: 6 }], "Bobby")).toEqual({
      value:
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":"y","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}',
      applied: 1,
    });
  });

  it("選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま", () => {
    const plain = "Alice and Alice";
    expect(
      replaceSummaryText(
        summaryDocFromPlain(plain),
        [
          { from: 0, to: 5 },
          { from: 10, to: 15 },
        ],
        "Bobby",
      ),
    ).toEqual({ value: summaryDocFromPlain("Bobby and Bobby"), applied: 2 });
    const input =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"},{"type":"text","text":"ice x"},{"type":"hardBreak"},{"type":"text","text":"Alice y"}]}]}';
    expect(
      replaceSummaryText(
        input,
        [
          { from: 0, to: 5 },
          { from: 8, to: 13 },
        ],
        "Bobby",
      ),
    ).toEqual({
      value:
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Bobby"},{"type":"text","text":" x"},{"type":"hardBreak"},{"type":"text","text":"Bobby y"}]}]}',
      applied: 2,
    });
  });

  it("選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま", () => {
    const input =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x\\r\\nAlice y"}]}]}';
    expect(replaceSummaryText(input, [{ from: 3, to: 8 }], "Bobby")).toEqual({
      value:
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x\\r\\nBobby y"}]}]}',
      applied: 1,
    });
  });

  it("選んだ範囲の文字だけが新しい名前になり、ほかの文字と属性は保存値のまま", () => {
    for (const [text, expected] of [
      ["Alice Alice", "Bobby Bobby"],
      ["Alice Alice", "Al Al"],
    ]) {
      const newName = expected === "Bobby Bobby" ? "Bobby" : "Al";
      const actual = replaceSummaryText(
        summaryDocFromPlain(text),
        [
          { from: 0, to: 5 },
          { from: 6, to: 11 },
        ],
        newName,
      );
      expect(summaryPlain(actual.value)).toBe(expected);
      expect(actual.applied).toBe(2);
    }
  });

  it("同じ表記だけなら値を変えず、適用数は 0", () => {
    const input =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}';
    expect(replaceSummaryText(input, [{ from: 0, to: 5 }], "Alice")).toEqual({
      value: input,
      applied: 0,
    });
  });

  it("数は元の表記のまま", () => {
    for (const number of [
      "9007199254740993",
      "1.0000000000000001",
      "1.0",
      "-0",
      "1e3",
      "1e400",
      "12",
    ]) {
      const input = `{"type":"doc","n":${number},"content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}`;
      const result = replaceSummaryText(input, [{ from: 0, to: 5 }], "Bobby");
      expect(result.applied).toBe(1);
      expect(result.value).toContain(`"n":${number}`);
      expect(result.value).toContain('"text":"Bobby"');
    }
  });

  it("選んでいない箇所は保存値のまま", () => {
    const input =
      '{"type":"doc","extra":"Alice","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice / "},{"type":"text","text":"memo","marks":[{"type":"link","attrs":{"href":"https://example.invalid/"}}]},{"type":"text","text":" b","marks":"broken"},{"type":"text","text":" c","extra":{"note":"Alice","n":1.0}}]},{"type":"x","note":"Alice","content":[{"type":"text","text":"d"},{"type":"text","text":"e","marks":"broken"}]}]}';
    const expected =
      '{"type":"doc","extra":"Alice","content":[{"type":"paragraph","content":[{"type":"text","text":"Bobby / "},{"type":"text","text":"memo","marks":[{"type":"link","attrs":{"href":"https://example.invalid/"}}]},{"type":"text","text":" b","marks":"broken"},{"type":"text","text":" c","extra":{"note":"Alice","n":1.0}}]},{"type":"x","note":"Alice","content":[{"type":"text","text":"d"},{"type":"text","text":"e","marks":"broken"}]}]}';
    expect(replaceSummaryText(input, [{ from: 0, to: 5 }], "Bobby")).toEqual({
      value: expected,
      applied: 1,
    });
  });

  it("選んでいない箇所は保存値のまま", () => {
    const input =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":""},{"type":"text","text":"x Al"},{"type":"text","text":"","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":"ice y"},{"type":"text","text":""}]}]}';
    const expected =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":""},{"type":"text","text":"x Bobby"},{"type":"text","text":"","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":" y"},{"type":"text","text":""}]}]}';
    expect(replaceSummaryText(input, [{ from: 2, to: 7 }], "Bobby")).toEqual({
      value: expected,
      applied: 1,
    });
  });

  it.each([
    [
      "段落の境目",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"paragraph","content":[{"type":"text","text":"ice"}]}]}',
      [{ from: 0, to: 5 }],
      "Bobby",
      false,
    ],
    [
      "hardBreak をまたぐ",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"},{"type":"hardBreak"},{"type":"text","text":"ice"}]}]}',
      [{ from: 0, to: 6 }],
      "Bobby",
      false,
    ],
    [
      "別の親をまたぐ",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"text","text":"ice"}]}]}',
      [{ from: 0, to: 5 }],
      "Bobby",
      false,
    ],
    [
      "別の親をまたぐ",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"text","text":"ice"}]}]}',
      [{ from: 0, to: 5 }],
      "Alice",
      false,
    ],
    [
      "間に text でない子",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"},{"type":"x"},{"type":"text","text":"ice"}]}]}',
      [{ from: 0, to: 5 }],
      "Bobby",
      false,
    ],
    [
      "親が段落でない範囲",
      '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]}]}',
      [{ from: 2, to: 7 }],
      "Bobby",
      true,
    ],
    [
      "親が段落でない範囲",
      '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y","marks":[{"type":"authorship"}]}]}]}',
      [{ from: 2, to: 7 }],
      "Bobby",
      true,
    ],
    [
      "範囲外",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}',
      [{ from: 0, to: 6 }],
      "Bobby",
      false,
    ],
    [
      "重なり",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice Alice"}]}]}',
      [
        { from: 0, to: 5 },
        { from: 4, to: 9 },
      ],
      "Bobby",
      false,
    ],
    [
      "長さ 0",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}',
      [{ from: 1, to: 1 }],
      "Bobby",
      false,
    ],
    [
      "サロゲートの途中",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 Alice"}]}]}',
      [{ from: 1, to: 3 }],
      "Bobby",
      false,
    ],
    [
      "範囲の終わりが段落の境の改行",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]},{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}',
      [{ from: 0, to: 6 }],
      "Bobby",
      false,
    ],
    [
      "範囲の始まりが段落の境の改行",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]},{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}',
      [{ from: 1, to: 7 }],
      "Bobby",
      false,
    ],
    [
      "範囲の終わりが hardBreak",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"},{"type":"hardBreak"},{"type":"text","text":"x"}]}]}',
      [{ from: 0, to: 6 }],
      "Bobby",
      false,
    ],
    [
      "親が段落でない範囲と、終わりが改行の範囲",
      '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"Alice"}]},{"type":"paragraph","content":[{"type":"text","text":"Alice"}]},{"type":"paragraph","content":[{"type":"text","text":"z"}]}]}',
      [
        { from: 0, to: 5 },
        { from: 6, to: 12 },
      ],
      "Bobby",
      false,
    ],
    [
      "新しい名前が改行を含む範囲と同じ表記",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]},{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}',
      [{ from: 0, to: 6 }],
      "Alice\n",
      false,
    ],
  ])(
    "対応付けられない時は値を返さずに止まる (%s)",
    (_label, input, spans, name, held) => {
      let thrown: unknown;
      try {
        replaceSummaryText(input, spans, name);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown instanceof SummaryHeldError).toBe(held);
      // どの行も、最後の照合より前で止まる。
      expect(applyReplacementsToString).not.toHaveBeenCalled();
    },
  );

  it("対応付けられない時は値を返さずに止まる (結果の照合)", () => {
    vi.mocked(applyReplacementsToString).mockReturnValueOnce("x");
    let thrown: unknown;
    try {
      replaceSummaryText(
        summaryDocFromPlain("Alice"),
        [{ from: 0, to: 5 }],
        "Bobby",
      );
    } catch (error) {
      thrown = error;
    }
    expect(applyReplacementsToString).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(SummaryHeldError);
  });

  it("数を元の表記で書けない時は値を返さずに止まる", () => {
    const rawJson = jsonWithRaw.rawJSON;
    try {
      jsonWithRaw.rawJSON = undefined;
      for (const number of ["9007199254740993", "1.0000000000000001", "1.0"]) {
        const input = `{"type":"doc","n":${number},"content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}`;
        expect(() =>
          replaceSummaryText(input, [{ from: 0, to: 5 }], "Bobby"),
        ).toThrow();
      }
      const ordinary =
        '{"type":"doc","n":14,"content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}';
      expect(
        replaceSummaryText(ordinary, [{ from: 0, to: 5 }], "Bobby").applied,
      ).toBe(1);
    } finally {
      jsonWithRaw.rawJSON = rawJson;
    }
    const originalParse = JSON.parse;
    try {
      JSON.parse = ((
        text: string,
        reviver?: (this: unknown, key: string, value: unknown) => unknown,
      ) =>
        originalParse(
          text,
          reviver
            ? function (this: unknown, key, value) {
                return reviver.call(this, key, value);
              }
            : undefined,
        )) as typeof JSON.parse;
      const numeric =
        '{"type":"doc","n":14,"content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}';
      expect(() =>
        replaceSummaryText(numeric, [{ from: 0, to: 5 }], "Bobby"),
      ).toThrow();
      expect(
        replaceSummaryText(
          '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice"}]}]}',
          [{ from: 0, to: 5 }],
          "Bobby",
        ).applied,
      ).toBe(1);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it("選んだ文字の新しい名前は覆う範囲の出どころの印を持ち、範囲の外は保存値のまま", () => {
    const input =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x Alice y","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]},{"type":"paragraph","content":[{"type":"text","text":"Alice","marks":"broken","extra":1},{"type":"text","text":" z","marks":"broken","extra":1}]}]}';
    const expected =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x ","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":" y","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]},{"type":"paragraph","content":[{"type":"text","text":"Bobby"},{"type":"text","text":" z","marks":"broken","extra":1}]}]}';
    expect(
      replaceSummaryText(
        input,
        [
          { from: 2, to: 7 },
          { from: 10, to: 15 },
        ],
        "Bobby",
      ),
    ).toEqual({ value: expected, applied: 2 });
  });

  it("fixture の組と同じ結果になる", () => {
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      cases: {
        value: string;
        newName: string;
        spans: FlatSpan[];
        expected: string;
        applied: number;
      }[];
    };
    for (const item of fixture.cases)
      expect(replaceSummaryText(item.value, item.spans, item.newName)).toEqual({
        value: item.expected,
        applied: item.applied,
      });
  });

  it("改名の前後の値は、正規化を通しても変わらない", () => {
    const result = replaceSummaryText(
      summaryDocFromPlain("Alice"),
      [{ from: 0, to: 5 }],
      "Bobby",
    );
    expect(summaryPlain(result.value)).toBe("Bobby");
  });

  it("対応付けられない時は値を返さずに止まる", () => {
    for (const value of ["private Alice value", "not a document Alice"]) {
      let thrown: unknown;
      try {
        replaceSummaryText(value, [{ from: 0, to: 5 }], "private Bobby");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).not.toContain("Alice");
      expect((thrown as Error).message).not.toContain("Bobby");
      expect((thrown as Error).message).not.toContain(value);
    }
  });
});
