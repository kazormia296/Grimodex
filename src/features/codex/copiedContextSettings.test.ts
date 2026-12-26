import { describe, expect, it } from "vitest";
import {
  copiedContextSettings,
  copiedImportContextMode,
} from "./copiedContextSettings";

describe("copiedContextSettings", () => {
  it.each([
    ["hidden", ["mentioned"], { contextMode: "hidden" }],
    ["unknown", ["suppress"], { contextMode: "hidden" }],
    ["suppress", ["always", "unknown"], { contextMode: "hidden" }],
    ["mentioned", ["suppress", ""], { contextMode: "hidden" }],
    ["suppress", ["hidden"], { contextMode: "suppress" }],
    ["always", [null, "suppress", "mentioned"], { contextMode: "suppress" }],
    ["mentioned", ["hidden", null, "always"], {}],
    ["always", [], {}],
  ] as const)("base %s・段階 %j の作成値", (contextMode, modes, expected) => {
    expect(
      copiedContextSettings(
        { contextMode, childrenBudget: "generous" },
        modes.map((contextModeOverride) => ({ contextModeOverride })),
      ),
    ).toStrictEqual(expected);
  });

  it("子項目の予算は none だけを指定する", () => {
    for (const childrenBudget of [
      "none",
      "compact",
      "standard",
      "generous",
      "unknown",
    ]) {
      expect(
        copiedContextSettings({ contextMode: "mentioned", childrenBudget }, []),
      ).toStrictEqual(childrenBudget === "none" ? { childrenBudget } : {});
    }
  });
});

describe("copiedImportContextMode", () => {
  it("段階の mentioned で always を mentioned に上げる", () => {
    expect(
      copiedImportContextMode({ contextMode: "always" }, [
        { contextModeOverride: "mentioned" },
      ]),
    ).toBe("mentioned");
  });

  it("段階の無い always はそのまま写す（段階の hidden は数えない）", () => {
    expect(copiedImportContextMode({ contextMode: "always" }, [])).toBe(
      "always",
    );
    expect(
      copiedImportContextMode({ contextMode: "always" }, [
        { contextModeOverride: null },
        { contextModeOverride: "hidden" },
      ]),
    ).toBe("always");
  });
});
