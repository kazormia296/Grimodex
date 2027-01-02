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

describe("chatFailure: 上限超過の文を当てる文と当てない文", () => {
  const text = () => i18next.t("chat.contextLimitExceeded");

  // 当てる: 入力の全体が上限を超えたと明言する文（repo の試験・自前の文で確かめたもの）。
  it.each([
    "AI_CONTEXT_WINDOW_EXCEEDED",
    "AI context window exceeded by 1,429 tokens",
    "context_length_exceeded",
    "required focus context exceeds the available budget",
  ])("%s は、Mastra と直接の経路の両方で上限超過の文", (message) => {
    expect(chatFailure(new Error(message), true)).toEqual({
      msg: text(),
      fixed: text(),
      kind: null,
    });
    expect(chatFailure(new Error(message), false)).toEqual({
      msg: text(),
      fixed: text(),
      kind: null,
    });
  });

  // 当てない: 単独の長さの語、出力の上限、道具の引数や名前の長さ。生の文のまま。
  it.each([
    "too long",
    "token limit reached",
    "content too large",
    "max_tokens is too large",
    "string too long",
    "tool name is too long",
  ])("%s は、生の文のまま（上限超過の文に替えない）", (message) => {
    const failure = chatFailure(new Error(message), false);
    expect(failure.msg).toBe(message);
    expect(failure.fixed).toBeNull();
  });

  it("本物の 429（1 分あたりの token の上限）は、上限超過の文に替えず rate_limit のまま", () => {
    const failure = chatFailure(
      new Error("429 Too Many Requests: input tokens per minute limit reached"),
      false,
    );
    expect(failure.kind).toBe("rate_limit");
    expect(failure.msg).not.toBe(text());
  });

  it("401 は auth のまま", () => {
    const failure = chatFailure(new Error("401 unauthorized"), false);
    expect(failure.kind).toBe("auth");
    expect(failure.msg).not.toBe(text());
  });
});

describe("chatFailure: Ollama の診断は、完全一致の文のまま出す", () => {
  it.each([
    "Ollama context allocation is unknown for llama3. Check num_ctx.",
    "Ollama effective context window is 4,096 tokens",
    "Ollama model maximum context window is 131,072 tokens",
  ])("%s は、生の文のまま（kind は context_length）", (message) => {
    expect(chatFailure(new Error(message), true)).toEqual({
      msg: message,
      fixed: null,
      kind: "context_length",
    });
  });
});

describe("chatFailure: 上限超過の文に生の文が含まれない", () => {
  it("返す文は、生のエラー文を含まない", () => {
    const raw = "AI_CONTEXT_WINDOW_EXCEEDED";
    const failure = chatFailure(new Error(raw), false);
    expect(failure.msg).not.toContain(raw);
    expect(failure.fixed).not.toContain(raw);
  });
});
