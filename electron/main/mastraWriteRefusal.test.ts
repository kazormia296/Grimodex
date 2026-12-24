import { expect, it } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { runMastraWriteForAgent } from "./mastraWriteRefusal.js";

it.each(["ja", "en"] as const)(
  "削除の断りは固定の文と一致する: %s",
  async (language) => {
    for (const code of [
      "NEX_FIELD_AUTHORITY_DENIED",
      "EVENT_AUTHOR_REVEAL_DELETE_DENIED",
    ]) {
      const error = new Error(`agent_event_delete: ${code}: failed`);
      const run = () => Promise.reject(error);
      await expect(
        runMastraWriteForAgent("agent_event_delete", language, run),
      ).rejects.toEqual(
        new Error(AGENT_RUN_FIXED_TEXT_LOCALES[language].executionFailed),
      );
    }
  },
);

it("update_event は元の例外のまま", async () => {
  const error = new Error("NEX_FIELD_AUTHORITY_DENIED");
  for (const command of ["update_event", "agent_event_update"]) {
    await expect(
      runMastraWriteForAgent(command, "ja", () => Promise.reject(error)),
    ).rejects.toBe(error);
  }
});

it("版の競合は元の例外のまま", async () => {
  const error = new Error("version conflict");
  await expect(
    runMastraWriteForAgent("agent_event_delete", "en", () =>
      Promise.reject(error),
    ),
  ).rejects.toBe(error);
});

it("成功した値をそのまま返す", async () => {
  const value = {};
  expect(
    await runMastraWriteForAgent("agent_event_delete", "ja", async () => value),
  ).toBe(value);
});
