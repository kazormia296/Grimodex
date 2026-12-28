// 英語の指示文の読込の失敗と再試行（B4）、日本語の作品で英語を読まないこと（B5）。
// 読込の差し替えは、この試験の中だけで行う（他の試験に残さない）。
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("英語の指示文の読込（失敗・日本語）", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("B4: 読込が失敗したら、次の呼出しでやり直す（成功するまで未読込のまま）", async () => {
    let attempts = 0;
    vi.doMock("./en/lazyCatalog", async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("chunk load failed");
      const actual =
        await vi.importActual<typeof import("./en/lazyCatalog")>(
          "./en/lazyCatalog",
        );
      return actual;
    });
    const prompts = await import("@/prompts/index");

    // vitest は factory の例外を包んで投げるため、ここでは拒否されたことだけを確かめる。
    await expect(prompts.loadEnglishPrompts()).rejects.toThrow();
    expect(prompts.isEnglishPromptsLoaded()).toBe(false);
    expect(() => prompts.getPromptCatalog("en")).toThrow();

    await prompts.loadEnglishPrompts();
    expect(prompts.isEnglishPromptsLoaded()).toBe(true);
    expect(attempts).toBe(2);
  });

  it("B4b: 同時に 2 回呼んでも、読込は 1 回で、同じ約束を返す", async () => {
    let loads = 0;
    vi.doMock("./en/lazyCatalog", async () => {
      loads += 1;
      return await vi.importActual<typeof import("./en/lazyCatalog")>(
        "./en/lazyCatalog",
      );
    });
    const prompts = await import("@/prompts/index");

    const first = prompts.loadEnglishPrompts();
    const second = prompts.loadEnglishPrompts();
    expect(second).toBe(first);
    await first;
    expect(loads).toBe(1);
  });

  it("B5: 日本語の作品では、英語の読込が一度も起きない", async () => {
    let loads = 0;
    vi.doMock("./en/lazyCatalog", async () => {
      loads += 1;
      return await vi.importActual<typeof import("./en/lazyCatalog")>(
        "./en/lazyCatalog",
      );
    });
    const prompts = await import("@/prompts/index");

    expect(() => prompts.getPromptCatalog("ja")).toThrow("日本語の指示文");
    await prompts.ensurePromptsForLanguage("ja");
    expect(prompts.getPromptCatalog("ja").chatSystem).toBeDefined();
    expect(prompts.getAgentControlPrompts("ja")).toBeDefined();
    expect(loads).toBe(0);
  });
});

it("日本語の同時読込は Promise を共有し、失敗の後だけ読み直す", async () => {
  vi.resetModules();
  let attempts = 0;
  vi.doMock("./ja/lazyCatalog", async () => {
    if (++attempts === 1) throw new Error("chunk load failed");
    return vi.importActual<typeof import("./ja/lazyCatalog")>(
      "./ja/lazyCatalog",
    );
  });
  try {
    const prompts = await import("./index");
    const first = prompts.loadJaPrompts();
    expect(prompts.loadJaPrompts()).toBe(first);
    await expect(first).rejects.toThrow();
    expect(() => prompts.getPromptCatalog("ja")).toThrow("日本語の指示文");
    await prompts.ensurePromptsForLanguage("ja");
    const catalog = prompts.getPromptCatalog("ja");
    await prompts.loadJaPrompts();
    expect(prompts.getPromptCatalog("ja")).toBe(catalog);
    expect(attempts).toBe(2);
  } finally {
    vi.doUnmock("./ja/lazyCatalog");
  }
});
