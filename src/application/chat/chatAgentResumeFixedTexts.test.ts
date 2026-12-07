import { afterEach, expect, it, vi } from "vitest";
import {
  AGENT_RUN_FIXED_TEXT_KEYS,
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
])("%s の固定の文は、main の要求の検査を通る", async (language, rejected) => {
  await i18next.changeLanguage(language);
  const fixedTexts = readResumeFixedTexts();

  expect(Object.keys(fixedTexts ?? {})).toEqual([...AGENT_RUN_FIXED_TEXT_KEYS]);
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
});

it("文が 1 つでも欠けていれば、何も載せない", () => {
  const exists = i18next.exists.bind(i18next);
  vi.spyOn(i18next, "exists").mockImplementation(
    ((key: string) =>
      key !== "chat.agentApproval.gate.staleResult" &&
      exists(key)) as typeof i18next.exists,
  );

  expect(readResumeFixedTexts()).toBeUndefined();
});
