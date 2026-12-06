import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * `sharedDocument.ts` は動的 import で別 chunk にする。この file が値を import すると、
 * ProseMirror の部品などが起動時の chunk から別の chunk に割れ、起動時の読込みが増える
 * （試作で gzip +2,331 byte。依存を呼び手から渡す形は +431 byte）。値の依存は
 * `sharedDocumentDeps.ts` が束ね、この file は型だけを import する。
 */
describe("sharedDocument.ts は遅延 chunk の境界", () => {
  const source = readFileSync(
    new URL("./sharedDocument.ts", import.meta.url),
    "utf8",
  );

  it("import は型だけ（import type）", () => {
    const imports = source.match(/^import\b[^;]*;/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    for (const statement of imports) {
      expect(statement).toMatch(/^import type\b/);
    }
  });

  it("値の re-export も、動的 import も、require も持たない", () => {
    expect(source).not.toMatch(/^export\b[^;{]*\bfrom\b/m);
    expect(source).not.toMatch(/^export\s*\{[^}]*\}\s*from\b/m);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });
});
