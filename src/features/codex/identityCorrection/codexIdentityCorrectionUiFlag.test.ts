import { describe, expect, it } from "vitest";
import {
  CODEX_IDENTITY_CORRECTION_UI_ENV,
  isCodexIdentityCorrectionUiEnabled,
} from "./codexIdentityCorrectionUiFlag";

describe("isCodexIdentityCorrectionUiEnabled", () => {
  it("指定が無い時と、真でない値の時は閉じている", () => {
    expect(isCodexIdentityCorrectionUiEnabled({})).toBe(false);
    for (const value of ["false", "0", "", "yes", "TRUE", false, 0]) {
      expect(
        isCodexIdentityCorrectionUiEnabled({
          [CODEX_IDENTITY_CORRECTION_UI_ENV]: value,
        }),
      ).toBe(false);
    }
  });

  it("true と 1 だけが開く", () => {
    for (const value of [true, "true", "1"]) {
      expect(
        isCodexIdentityCorrectionUiEnabled({
          [CODEX_IDENTITY_CORRECTION_UI_ENV]: value,
        }),
      ).toBe(true);
    }
  });
});
