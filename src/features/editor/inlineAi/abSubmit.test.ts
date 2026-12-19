import { beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type {
  InlineAiCommand,
  InlineAiContext,
} from "@/features/editor/inlineAi/inlineAiTypes";
import { blockEnglishAb, buildAbMessages } from "./abSubmit";

const englishPrompts = vi.hoisted(() => ({
  unloaded: false,
  load: vi.fn(() => Promise.resolve()),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/prompts/index", async (original) => ({
  ...(await original<typeof import("@/prompts/index")>()),
  englishPromptsPending: (lang: string) =>
    englishPrompts.unloaded && lang === "en",
  loadEnglishPrompts: englishPrompts.load,
}));
vi.mock("@/features/editor/inlineAi/inlineAiApi", () => ({
  buildSystemPrompt: (_command: unknown, _ctx: unknown, lang: string) =>
    `system:${lang}`,
  buildUserPrompt: (_command: unknown, _ctx: unknown, lang: string) =>
    `user:${lang}`,
}));

beforeEach(() => {
  englishPrompts.unloaded = false;
  englishPrompts.load.mockClear();
  vi.mocked(toast.error).mockClear();
});

it("英語の指示文が未読込なら、読込を始めて通知し、止める", () => {
  englishPrompts.unloaded = true;
  expect(blockEnglishAb("en")).toBe(true);
  expect(englishPrompts.load).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalledTimes(1);
});

it("読込済みの英語と日本語は止めず、通知もしない", () => {
  expect(blockEnglishAb("en")).toBe(false);
  expect(blockEnglishAb("ja")).toBe(false);
  expect(englishPrompts.load).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("A/B の messages は system と user の二つを、作品の言語で組み立てる", () => {
  const messages = buildAbMessages(
    {} as InlineAiCommand,
    {} as InlineAiContext,
    "ja",
  );
  expect(messages).toEqual([
    { role: "system", content: "system:ja" },
    { role: "user", content: "user:ja" },
  ]);
});
