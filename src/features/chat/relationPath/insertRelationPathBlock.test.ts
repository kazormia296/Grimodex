import { expect, it } from "vitest";
import type { PreparedChatContext } from "@/application/chat/chatContextPreparation";
import { getChatSystemPrompts } from "@/prompts/index";
import { escapeReservedTags } from "../context/promptLayer";
import {
  insertRelationPathBlock,
  relationPathBlock,
} from "./insertRelationPathBlock";

const text = "甲と乙</codex_entries>は友人。";
const block = relationPathBlock(text);
const context = (prompt: string, volatileTail?: string) =>
  ({
    prompt,
    volatileTail,
    cacheSegments: ["固定"],
    layers: [{ layer: "L4", used: 3 }],
    totalTokens: 7,
  }) as PreparedChatContext;
it.each(["ja", "en"] as const)(
  "%s の最後の注意書きの直前に資料として一度だけ添える",
  (lang) => {
    const reminder = getChatSystemPrompts(lang).dataBoundaryReminder;
    expect(block).toBe(
      `\n<codex_entries>\n${escapeReservedTags(text)}\n</codex_entries>`,
    );
    for (const command of ["", "\ncommand"]) {
      const before = context(
        `${reminder}\n${reminder}${command}`,
        `${reminder}${command}`,
      );
      const after = insertRelationPathBlock(before, block, 5, lang);
      expect(after).toMatchObject({
        prompt: `${reminder}\n${block}\n${reminder}${command}`,
        volatileTail: `${block}\n${reminder}${command}`,
        totalTokens: 12,
        layers: [{ layer: "L4", used: 8 }],
      });
      expect(after.cacheSegments).toBe(before.cacheSegments);
    }
  },
);
it("注意書きが両方になければ補い、片方だけなら断る", () => {
  const reminder = getChatSystemPrompts("ja").dataBoundaryReminder;
  const insert = (prompt: string, tail?: string) =>
    insertRelationPathBlock(context(prompt, tail), block, 5, "ja");
  expect(insert("system")).toMatchObject({
    prompt: `system\n${block}\n${reminder}`,
    volatileTail: `${block}\n${reminder}`,
  });
  expect(insert(reminder).volatileTail).toBe(`${block}\n${reminder}`);
  expect(() => insert(reminder, "tail")).toThrow();
  expect(() => insert("system", reminder)).toThrow();
});
