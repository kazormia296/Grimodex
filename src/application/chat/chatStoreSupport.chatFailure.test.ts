import "@/features/chat/cliFailureTranslations";
import { describe, expect, it } from "vitest";
import i18next, { changeUiLanguage } from "@/lib/i18n";
import { CodexContextReadError } from "@/features/chat/context/codexContextReadError";
import { cliFailureCases } from "@/features/chat/cliFailure.testSupport";
import { chatFailure } from "./chatStoreSupport";

describe("chatFailure", () => {
  it("CLI の識別子は文に変え、分類を持たない", () => {
    expect(chatFailure(new Error("CLI_OPENCODE_UNSUPPORTED"))).toEqual({
      msg: "CLI_OPENCODE_UNSUPPORTED",
      fixed: "この版では、OpenCode での送信に対応していません。",
      kind: null,
    });
  });

  it("文脈の読取失敗は CLI 識別子より優先する", () => {
    const error = new CodexContextReadError("CLI_OPENCODE_UNSUPPORTED");
    expect(chatFailure(error)).toEqual({
      msg: i18next.t("common.error"),
      fixed: null,
      kind: "context",
    });
  });

  it.each(["ja", "en"] as const)(
    "App Server が断った識別子は、%s の固定文になる",
    async (language) => {
      const expected = cliFailureCases.find(
        ([lang, code]) =>
          lang === language && code === "CLI_CODEX_FEATURES_UNVERIFIED",
      )?.[2];
      expect(expected).toBeDefined();
      await changeUiLanguage(language);
      try {
        const failure = chatFailure(new Error("CLI_CODEX_FEATURES_UNVERIFIED"));
        expect(failure).toEqual({
          msg: "CLI_CODEX_FEATURES_UNVERIFIED",
          fixed: expected,
          kind: null,
        });
      } finally {
        await changeUiLanguage("ja");
      }
    },
  );

  it("識別子以外は、文字列と分類を今のまま返す", () => {
    expect(chatFailure(new Error("ENOENT"))).toEqual({
      msg: "ENOENT",
      fixed: null,
      kind: "unknown",
    });
    expect(chatFailure("401 unauthorized")).toEqual({
      msg: "401 unauthorized",
      fixed: null,
      kind: "auth",
    });
  });
});
