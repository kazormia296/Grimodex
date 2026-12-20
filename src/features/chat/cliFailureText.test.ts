import { describe, expect, it, vi } from "vitest";
import { cliFailureCases } from "./cliFailure.testSupport";

describe("CLI の送信の識別子に対応する文", () => {
  it("CLI の読込前は翻訳キーを返さず、読込後は固定文を返す", async () => {
    vi.resetModules();
    const { cliFailureText: translate } = await import("./cliFailureText");
    const [, code, expected] = cliFailureCases[0];
    expect(translate(code)).toBeNull();
    await import("./cliFailureTranslations");
    expect(translate(code)).toBe(expected);
  });

  it.each(cliFailureCases)(
    "%s の文を返す: %s",
    async (language, code, text) => {
      await import("./cliFailureTranslations");
      const { cliFailureText } = await import("./cliFailureText");
      const { changeUiLanguage } = await import("@/lib/i18n");
      await changeUiLanguage(language);
      try {
        expect(cliFailureText(code)).toBe(text);
      } finally {
        await changeUiLanguage("ja");
      }
    },
  );

  it.each([
    "ENOENT",
    "CLI_OPENCODE_UNSUPPORTED ",
    "cli_opencode_unsupported",
    "",
  ])("識別子以外（%j）は null を返す", async (message) => {
    await import("./cliFailureTranslations");
    const { cliFailureText } = await import("./cliFailureText");
    expect(cliFailureText(message)).toBeNull();
  });
});
