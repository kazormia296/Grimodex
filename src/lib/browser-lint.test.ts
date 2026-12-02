import { describe, expect, it } from "vitest";
import type { LintResponse } from "@/features/lint/types";
import { lintTextBrowser } from "./browser-lint";

type LintArgs = Parameters<typeof lintTextBrowser>[0];
type Block = LintArgs["blocks"][number];

function block(
  text: string,
  offset = 20,
  kind: Block["kind"] = "paragraph",
): Block {
  return { id: offset, kind, text, str_offset_start: offset };
}

const patternRules = [
  {
    id: "ja/consecutive-punct",
    hit: "、、",
    clean: "、。",
    severity: "error",
    end: 24,
    replacement: "、",
  },
  {
    id: "ja/ellipsis-single",
    hit: "…",
    clean: "……",
    severity: "error",
    end: 23,
    replacement: "……",
  },
  {
    id: "ja/ellipsis-odd",
    hit: "………",
    clean: "…………",
    severity: "warning",
    end: 25,
    replacement: "……",
  },
  {
    id: "ja/dash-single",
    hit: "—",
    clean: "——",
    severity: "error",
    end: 23,
    replacement: "——",
  },
  {
    id: "ja/halfwidth-kana",
    hit: "ｶﾞ",
    clean: "ガ",
    severity: "error",
    end: 24,
  },
  {
    id: "en/straight-quotes",
    hit: '"yes"',
    clean: "“yes”",
    severity: "warning",
    end: 27,
    replacement: "“yes”",
  },
  {
    id: "en/ellipsis",
    hit: "....",
    clean: "…",
    severity: "info",
    end: 26,
    replacement: "…",
  },
  {
    id: "en/double-space",
    hit: ".  ",
    clean: ". ",
    severity: "warning",
    end: 25,
    replacement: ". ",
  },
  {
    id: "en/em-dash",
    hit: "a - b",
    clean: "a-b",
    severity: "info",
    end: 27,
    replacement: "a—b",
  },
];

describe.each(patternRules)(
  "$id",
  ({ id, hit, clean, severity, end, replacement }) => {
    const language = id.startsWith("ja/") ? "ja" : "en";
    const range = { start: 22, end };

    it("絵文字の後ろをブロック起点からの UTF-16 位置で検出する", () => {
      const { diagnostics } = lintTextBrowser({
        blocks: [block(`🌕${hit}文`)],
        language,
        config: {},
      });

      expect(diagnostics).toMatchObject([{ rule_id: id, severity, range }]);
      if (replacement !== undefined) {
        expect(diagnostics[0]?.fix).toMatchObject({ replacement, range });
      }
    });

    it("対象外の入力を検出しない", () => {
      expect(
        lintTextBrowser({
          blocks: [block(`🌕${clean}文`)],
          language,
          config: {},
        }).diagnostics,
      ).toEqual([]);
    });

    it("enabled が false のとき検出しない", () => {
      expect(
        lintTextBrowser({
          blocks: [block(hit)],
          language,
          config: { rules: { [id]: { enabled: false } } },
        }).diagnostics,
      ).toEqual([]);
    });

    it("severity の上書きを返す", () => {
      const override = severity === "error" ? "info" : "error";
      expect(
        lintTextBrowser({
          blocks: [block(hit)],
          language,
          config: { rules: { [id]: { severity: override } } },
        }).diagnostics,
      ).toMatchObject([{ rule_id: id, severity: override }]);
    });
  },
);

describe("ja/sentence-length", () => {
  const id = "ja/sentence-length";
  const thresholds = { warnAt: 4, errorAt: 6 };
  const config = { rules: { [id]: { options: thresholds } } };

  it("既定のしきい値未満の文を検出しない", () => {
    expect(
      lintTextBrowser({
        blocks: [block("あ".repeat(79))],
        language: "ja",
        config: {},
      }).diagnostics,
    ).toEqual([]);
  });

  it.each([
    { length: 80, severity: "warning" },
    { length: 119, severity: "warning" },
    { length: 120, severity: "error" },
  ])(
    "既定設定で $length 文字の文を $severity にする",
    ({ length, severity }) => {
      expect(
        lintTextBrowser({
          blocks: [block("あ".repeat(length))],
          language: "ja",
          config: {},
        }).diagnostics,
      ).toMatchObject([
        { rule_id: id, severity, range: { start: 20, end: 20 + length } },
      ]);
    },
  );

  it("warnAt と errorAt を使い、終端記号を含む文と末尾の未終端文を別々に検出する", () => {
    const { diagnostics } = lintTextBrowser({
      blocks: [block("短い。🌕あ！長い文ですね")],
      language: "ja",
      config,
    });

    expect(diagnostics).toMatchObject([
      { rule_id: id, severity: "warning", range: { start: 23, end: 27 } },
      { rule_id: id, severity: "error", range: { start: 27, end: 33 } },
    ]);
    expect(diagnostics[0]?.fix).toBeUndefined();
    expect(diagnostics[1]?.fix).toBeUndefined();
  });

  it("文字数に達しても空白だけの文を検出しない", () => {
    expect(
      lintTextBrowser({
        blocks: [block("      ")],
        language: "ja",
        config,
      }).diagnostics,
    ).toEqual([]);
  });

  it("enabled が false のとき検出しない", () => {
    expect(
      lintTextBrowser({
        blocks: [block("長い文ですね")],
        language: "ja",
        config: { rules: { [id]: { enabled: false, options: thresholds } } },
      }).diagnostics,
    ).toEqual([]);
  });

  it("段落と引用だけを検査する", () => {
    const { diagnostics } = lintTextBrowser({
      blocks: [
        block("長い文ですね", 20, "paragraph"),
        block("長い文ですね", 30, "heading"),
        block("長い文ですね", 40, "blockquote"),
        block("長い文ですね", 50, "listItem"),
        block("長い文ですね", 60, "tableCell"),
      ],
      language: "ja",
      config,
    });

    expect(diagnostics).toMatchObject([
      { rule_id: id, range: { start: 20, end: 26 } },
      { rule_id: id, range: { start: 40, end: 46 } },
    ]);
  });
});

describe("lintTextBrowser の入力と返り値", () => {
  it.each([
    { name: "ブロックなし", blocks: [] },
    { name: "空文字のブロック", blocks: [block("")] },
  ])("$name から空の LintResponse を返す", ({ blocks }) => {
    expect(
      lintTextBrowser({ blocks, language: "ja", config: {} }),
    ).toStrictEqual({
      diagnostics: [],
      warnings: [],
      incremental_scope: "block",
      computed_at: expect.any(Number),
    } satisfies LintResponse);
  });

  it("連続するブロックの境界をまたいで一致を作らない", () => {
    const { diagnostics } = lintTextBrowser({
      blocks: [block("文.", 20), block("..文", 22)],
      language: "en",
      config: {},
    });

    expect(diagnostics).toEqual([]);
  });

  it("診断をブロックの入力順にかかわらずシーン内の位置順に返す", () => {
    const { diagnostics } = lintTextBrowser({
      blocks: [block('.."後"', 30, "heading"), block('"先".', 26, "tableCell")],
      language: "en",
      config: {},
    });

    expect(diagnostics).toMatchObject([
      { rule_id: "en/straight-quotes", range: { start: 26, end: 29 } },
      { rule_id: "en/straight-quotes", range: { start: 32, end: 35 } },
    ]);
  });

  it("指定言語のルールだけを適用する", () => {
    const blocks = [block('… "yes"')];
    expect(
      lintTextBrowser({ blocks, language: "ja", config: {} }).diagnostics,
    ).toMatchObject([{ rule_id: "ja/ellipsis-single" }]);
    expect(
      lintTextBrowser({ blocks, language: "en", config: {} }).diagnostics,
    ).toMatchObject([{ rule_id: "en/straight-quotes" }]);
  });

  it("診断、修正、無効なセレクターの警告を LintResponse の形で返す", () => {
    const result: LintResponse = lintTextBrowser({
      blocks: [block('🌕"yes"')],
      language: "en",
      config: {},
      disables: [{ rules: [], range: { start: 20, end: 27 } }],
    });

    expect(result).toStrictEqual({
      diagnostics: [
        {
          rule_id: "en/straight-quotes",
          severity: "warning",
          message: "Use curly quotes “…” in prose",
          range: { start: 22, end: 27 },
          fix: {
            label: "Replace with curly quotes",
            replacement: "“yes”",
            range: { start: 22, end: 27 },
          },
        },
      ],
      warnings: [
        {
          rule_id: "core/disables",
          kind: "invalidOption",
          message: 'rules must not be empty (use ["*"] for all)',
        },
      ],
      incremental_scope: "block",
      computed_at: expect.any(Number),
    } satisfies LintResponse);
  });

  it("無効化の範囲が診断全体を含み、ルール ID が一致するときだけ除外する", () => {
    const { diagnostics, warnings } = lintTextBrowser({
      blocks: [block('"a" ... "b" ...')],
      language: "en",
      config: {},
      disables: [
        { rules: ["en/straight-quotes"], range: { start: 20, end: 27 } },
        { rules: ["*"], range: { start: 29, end: 35 } },
      ],
    });

    expect(diagnostics).toMatchObject([
      { rule_id: "en/ellipsis", range: { start: 24, end: 27 } },
      { rule_id: "en/straight-quotes", range: { start: 28, end: 31 } },
    ]);
    expect(warnings).toEqual([]);
  });
});
