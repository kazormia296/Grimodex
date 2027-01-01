import { describe, expect, it } from "vitest";
import { replaceSummaryText } from "./replaceSummaryText";

type Source = "human" | "ai" | "unknown";

const t = (text: string, source?: Source) =>
  source
    ? { type: "text", text, marks: [{ type: "authorship", attrs: { source } }] }
    : { type: "text", text };

/** 1 段落の概要（保存の形）を作る。 */
const summary = (...content: unknown[]) =>
  JSON.stringify({ type: "doc", content: [{ type: "paragraph", content }] });

/** 改名し、1 段落目の内容を返す。 */
function renamedParagraph(raw: string, from: number, to: number): unknown[] {
  const result = replaceSummaryText(raw, [{ from, to }], "Bobby");
  expect(result.applied).toBe(1);
  const parsed = JSON.parse(result.value) as {
    content: { content: unknown[] }[];
  };
  return parsed.content[0]!.content;
}

describe("概要の改名で入る新しい名前の作者の印", () => {
  it("覆う範囲に AI が 1 字でもあれば、新しい名前の全体が AI", () => {
    const content = renamedParagraph(
      summary(t("Ali", "human"), t("ce", "ai")),
      0,
      5,
    );
    expect(content).toEqual([t("Bobby", "ai")]);
  });

  it("AI が無く不明があれば、新しい名前の全体が不明", () => {
    const content = renamedParagraph(
      summary(t("Ali", "human"), t("ce", "unknown")),
      0,
      5,
    );
    expect(content).toEqual([t("Bobby", "unknown")]);
  });

  it("どちらも無く人だけなら、新しい名前の全体が人", () => {
    const content = renamedParagraph(summary(t("Alice", "human")), 0, 5);
    expect(content).toEqual([t("Bobby", "human")]);
  });

  it("印が無い範囲には、新しい名前に印を足さない", () => {
    const content = renamedParagraph(summary(t("Alice")), 0, 5);
    expect(content).toEqual([t("Bobby")]);
  });

  it("先頭の字に印が無くても、後ろに AI があれば AI", () => {
    const content = renamedParagraph(summary(t("Al"), t("ice", "ai")), 0, 5);
    expect(content).toEqual([t("Bobby", "ai")]);
  });

  it("覆う範囲の外の印は、新しい名前に移らない", () => {
    const content = renamedParagraph(
      summary(t("x ", "ai"), t("Alice", "human"), t(" y", "ai")),
      2,
      7,
    );
    expect(content).toEqual([
      t("x ", "ai"),
      t("Bobby", "human"),
      t(" y", "ai"),
    ]);
  });

  it("覆う範囲に属性の違う AI の印が並ぶとき、新しい名前の印は最初の字の属性を取る", () => {
    const content = renamedParagraph(
      summary(
        {
          type: "text",
          text: "Al",
          marks: [
            { type: "authorship", attrs: { source: "ai", model: "first" } },
          ],
        },
        {
          type: "text",
          text: "ice",
          marks: [
            { type: "authorship", attrs: { source: "ai", model: "second" } },
          ],
        },
      ),
      0,
      5,
    );
    expect(content).toEqual([
      {
        type: "text",
        text: "Bobby",
        marks: [
          { type: "authorship", attrs: { source: "ai", model: "first" } },
        ],
      },
    ]);
  });
});
