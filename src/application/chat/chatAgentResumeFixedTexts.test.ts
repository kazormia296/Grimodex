import { afterEach, expect, it, vi } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "@/../electron/shared/agentRunFixedTextLocales";
import {
  AGENT_RUN_FIXED_TEXT_KEYS,
  FIXED_TEXT_MAX_BYTES,
  parseAgentRunResumeRequest,
} from "@/../electron/shared/agentRunResumeWire";
import i18next from "@/lib/i18n";
import { readResumeFixedTexts } from "./chatAgentResumeFixedTexts";

const initialLanguage = i18next.language;

afterEach(async () => {
  vi.restoreAllMocks();
  await i18next.changeLanguage(initialLanguage);
});

it.each([
  ["ja", "作者が拒否したため、この書き換えは実行していません。"],
  ["en", "The author rejected this change, so nothing was changed."],
] as const)(
  "%s の固定の文は、main の要求の検査を通る",
  async (language, rejected) => {
    await i18next.changeLanguage(language);
    const fixedTexts = readResumeFixedTexts();

    expect(Object.keys(fixedTexts ?? {})).toEqual([
      ...AGENT_RUN_FIXED_TEXT_KEYS,
    ]);
    expect(fixedTexts).toStrictEqual(AGENT_RUN_FIXED_TEXT_LOCALES[language]);
    expect(fixedTexts?.rejected).toBe(rejected);
    expect(
      parseAgentRunResumeRequest("agent_run_resume", {
        projectId: "project",
        chatSessionId: "session",
        expectedWorkspacePath: "/workspace",
        runId: "run",
        expectedVersion: 3,
        operationId: "operation",
        requestId: "operation",
        fixedTexts,
      })?.fixedTexts,
    ).toEqual(fixedTexts);
  },
);

// main の状態の照会は、上限の長さの代わりの文で大きさを見積もる（DR-A3R-22 の 5）。
// JSON にすると伸びる文や、上限に近い文を足すと、その見積もりが成り立たなくなる。
it.each(["ja", "en"])(
  "%s の固定の文は、JSON にしても伸びず、上限の半分に収まる",
  async (language) => {
    await i18next.changeLanguage(language);
    const texts = Object.values(readResumeFixedTexts() ?? {});

    expect(texts).toHaveLength(AGENT_RUN_FIXED_TEXT_KEYS.length);
    for (const text of texts) {
      expect(JSON.stringify(text)).toBe(`"${text}"`);
      expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
        FIXED_TEXT_MAX_BYTES / 2,
      );
    }
  },
);

it("文が 1 つでも欠けていれば、何も載せない", () => {
  const exists = i18next.exists.bind(i18next);
  vi.spyOn(i18next, "exists").mockImplementation(
    ((key: string) =>
      key !== "chat.agentApproval.gate.staleResult" &&
      exists(key)) as typeof i18next.exists,
  );

  expect(readResumeFixedTexts()).toBeUndefined();
});
