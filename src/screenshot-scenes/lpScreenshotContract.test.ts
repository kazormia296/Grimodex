import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SCREENSHOT_CAPTURES } from "./captureManifest";

const lpDir = resolve(process.cwd(), "docs/lp");
const lpAssetsDir = resolve(process.cwd(), "docs/lp/assets");
const lpHtml = readFileSync(
  resolve(process.cwd(), "docs/lp/index.html"),
  "utf8",
);

const captureStems = SCREENSHOT_CAPTURES.map((capture) =>
  capture.id.replace(/-\d+x\d+$/, ""),
);

/** `<img class="j|e" src="assets/shots/<stem>[-en]-<width>.webp">` in document order. */
const shots = Array.from(
  lpHtml.matchAll(
    /<img class="([je])" src="assets\/shots\/([a-z-]+?)(-en)?-(\d+)\.webp"([^>]*)>/g,
  ),
  ([, lang, stem, en, width, rest]) => ({
    lang,
    stem,
    en: Boolean(en),
    width,
    rest,
  }),
);

describe("LP screenshot contract", () => {
  it("keeps Japanese and English source captures for every screenshot", () => {
    for (const stem of captureStems) {
      for (const name of [`${stem}.png`, `${stem}-en.png`]) {
        expect(existsSync(resolve(lpAssetsDir, name)), name).toBe(true);
      }
    }
  });

  it("shows only known captures, each in both languages with its own alt text", () => {
    expect(shots.length).toBe(
      lpHtml.match(/assets\/shots\/[^" ]+\.webp" (?:srcset|width)/g)?.length,
    );

    const japanese = shots.filter((shot) => shot.lang === "j");
    const english = shots.filter((shot) => shot.lang === "e");
    expect(japanese.length).toBeGreaterThan(0);
    expect(english.map((shot) => shot.stem)).toEqual(
      japanese.map((shot) => shot.stem),
    );
    expect(japanese.every((shot) => !shot.en)).toBe(true);
    expect(english.every((shot) => shot.en)).toBe(true);

    for (const shot of shots) {
      expect(captureStems).toContain(shot.stem);
      expect(shot.rest).toMatch(/\salt="[^"]+"/);
    }
  });

  it("references only files that exist next to the page", () => {
    const files = Array.from(
      lpHtml.matchAll(
        /(?<=["\s,/])assets\/[\w./-]+\.(?:webp|png|svg|css|js|woff2)/g,
      ),
      (match) => match[0],
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(existsSync(resolve(lpDir, file)), file).toBe(true);
    }
  });
});
