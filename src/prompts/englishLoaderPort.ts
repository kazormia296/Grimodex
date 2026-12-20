// 英語の指示文の読込の口。依存を持たない module。
// 作品を開く・執筆言語を切り替える側は、指示文の本体（`index.ts`）を直接 import せず、この口を通して読む。
// 直接 import すると、指示文の共有 chunk の分かれ方が変わり、画面の chunk が余分な参照を持つため。
// 読込の本体は起動時（`main.tsx`）と試験の setup が登録する。

let englishLoader: (() => Promise<void>) | null = null;

/** 英語の指示文の読込を登録する（起動時に一度）。 */
export function registerEnglishPromptLoader(load: () => Promise<void>): void {
  englishLoader = load;
}

/**
 * 英語の指示文を読む。登録が無ければ読めないので拒否する（日本語へは落とさない）。
 */
export function loadRegisteredEnglishPrompts(): Promise<void> {
  if (!englishLoader) {
    return Promise.reject(new Error("英語の指示文の読込が登録されていません"));
  }
  return englishLoader();
}
