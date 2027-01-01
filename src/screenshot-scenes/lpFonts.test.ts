import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { fontCharacters } from "../../docs/lp/build-fonts.mjs";

const html = readFileSync(resolve(process.cwd(), "docs/lp/index.html"), "utf8");
const js = readFileSync(resolve(process.cwd(), "docs/lp/assets/lp.js"), "utf8");
const included: Record<string, string> = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "docs/lp/assets/fonts/characters.json"),
    "utf8",
  ),
);

describe("LP fonts", () => {
  it.each(Object.entries(fontCharacters(html, js)))(
    "%s has every character the page uses (if not, run node docs/lp/build-fonts.mjs)",
    (name, wanted) => {
      const have = new Set(included[name]);
      expect([...wanted].filter((character) => !have.has(character))).toEqual(
        [],
      );
      expect(
        existsSync(
          resolve(process.cwd(), `docs/lp/assets/fonts/${name}.woff2`),
        ),
      ).toBe(true);
    },
  );
});
