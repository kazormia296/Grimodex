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

  it.each([
    [
      "ja",
      "前の Codex の停止を確認できないため、送信できません。アプリを再起動してください。",
    ],
    [
      "en",
      "The previous Codex process could not be confirmed to have stopped, so nothing was sent. Restart the app.",
    ],
  ] as const)(
    "前の Codex の停止を確認できない断りは、%s の専用の文になる",
    async (language, expected) => {
      await changeUiLanguage(language);
      try {
        expect(chatFailure(new Error("CLI_CODEX_STOP_UNCONFIRMED"))).toEqual({
          msg: "CLI_CODEX_STOP_UNCONFIRMED",
          fixed: expected,
          kind: null,
        });
      } finally {
        await changeUiLanguage("ja");
      }
    },
  );

  it.each(["ja", "en"] as const)(
    "汎用の断りは、%s でも専用の文にならない",
    async (language) => {
      await changeUiLanguage(language);
      try {
        expect(
          chatFailure(
            new Error("Codex App Server cannot start this turn right now."),
          ),
        ).toEqual({
          msg: "Codex App Server cannot start this turn right now.",
          fixed: null,
          kind: "unknown",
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

describe("chatFailure: 上限超過は経路によらず同じ文を出す", () => {
  const raw = [
    new Error("AI_CONTEXT_WINDOW_EXCEEDED"),
    new Error("context length exceeded for model"),
  ];

  it.each(raw.map((e) => [e.message, e] as const))(
    "%s は、Mastra と直接の経路の両方で上限超過の文だけを返す",
    (_message, error) => {
      const text = i18next.t("chat.contextLimitExceeded");
      expect(chatFailure(error, true)).toEqual({
        msg: text,
        fixed: text,
        kind: null,
      });
      expect(chatFailure(error, false)).toEqual({
        msg: text,
        fixed: text,
        kind: null,
      });
    },
  );

  it("生のエラー文は、返す文のどこにも入らない", () => {
    const failure = chatFailure(new Error("context length exceeded"), false);
    expect(failure.msg).not.toMatch(/exceeded/);
    expect(failure.fixed).not.toMatch(/exceeded/);
  });
});

describe("chatFailure: Ollama の診断は置き換えない", () => {
  it.each([
    "OLLAMA_CONTEXT_WINDOW_UNKNOWN",
    "Ollama context allocation is unknown for this model",
    "Ollama effective context window is 4,096 tokens",
  ])("%s の文は、上限超過の文に置き換えない", (message) => {
    const failure = chatFailure(new Error(message), true);
    expect(failure.msg).not.toBe(i18next.t("chat.contextLimitExceeded"));
    expect(failure.fixed).not.toBe(i18next.t("chat.contextLimitExceeded"));
  });
});
