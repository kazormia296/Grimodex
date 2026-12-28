import { ensureLocale } from "@/lib/i18n";
import { loadEnglishPrompts, loadJaPrompts } from "@/prompts/index";
import { registerEnglishPromptLoader } from "@/prompts/englishLoaderPort";
import { expect, vi } from "vitest";

// 製品は英語の辞書を後から読む。試験は `changeLanguage("en")` を直接呼ぶものがあるので、
// 先に入れておく（vitest では locale は fs 読みで、変換の費用はかからない）。
await ensureLocale("en");
// 試験では言語を直接切り替えるので、両方の目録を先に読む。
await Promise.all([loadEnglishPrompts(), loadJaPrompts()]);
registerEnglishPromptLoader(loadEnglishPrompts);

// Mock @tanstack/react-virtual for jsdom (no ResizeObserver / element dimensions)
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (opts: { count: number; estimateSize: () => number }) => {
    const size = opts.estimateSize();
    const items = Array.from({ length: opts.count }, (_, i) => ({
      index: i,
      start: i * size,
      size,
      key: i,
    }));
    return {
      getVirtualItems: () => items,
      getTotalSize: () => opts.count * size,
      measureElement: vi.fn(),
      scrollToIndex: vi.fn(),
    };
  },
}));

if (typeof document !== "undefined") {
  // DOM／axe の matcher はコンポーネント試験でだけ登録する。
  if (expect.getState().testPath?.endsWith(".tsx")) {
    await import("@testing-library/jest-dom/vitest");
    // vitest-axe 0.1.0 の extend-expect.js は no-op なので手動で登録する。
    expect.extend(await import("vitest-axe/matchers"));
  }

  // CI の待機時間は維持し、Testing Library を使う試験でだけ設定する。
  if (process.env.CI) {
    vi.doMock(import("@testing-library/react"), async (importOriginal) => {
      const testingLibrary = await importOriginal();
      testingLibrary.configure({ asyncUtilTimeout: 5_000 });
      return testingLibrary;
    });
  }

  // ProseMirror の .ts 試験でもレイアウト API の代替が必要。
  document.elementFromPoint = () => null;
  const emptyDOMRectList = {
    length: 0,
    item: () => null,
    [Symbol.iterator]: Array.prototype[Symbol.iterator],
  } as unknown as DOMRectList;
  Range.prototype.getClientRects = () => emptyDOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  HTMLElement.prototype.getClientRects = () => emptyDOMRectList;
}

// happy-dom 21 の Animation.cancel() は finished promise を AbortError で reject するが、
// Web Animations の仕様（cancel の手順で finished promise の [[PromiseIsHandled]] を true にする）
// と違って handled にしない。motion の stop() が cancel() を呼ぶたびに unhandled rejection に
// なるので、仕様どおり handled にする。finished を await する側には reject がそのまま届く。
if (typeof Animation !== "undefined") {
  const cancel = Animation.prototype.cancel;
  Animation.prototype.cancel = function (this: Animation) {
    this.finished.catch(() => {});
    return cancel.call(this);
  };
}
