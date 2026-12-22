import { describe, expect, it } from "vitest";
import type { CodexMatchRow } from "./api";
import {
  collectTakenSurfaces,
  normalizeEntrySurface,
  pickUntitledName,
} from "./newEntryName";

function row(
  name: string,
  overrides: Partial<CodexMatchRow> = {},
): CodexMatchRow {
  return {
    id: "entry-1",
    name,
    type: "character",
    aliases: "[]",
    excludedAliases: "[]",
    ...overrides,
  };
}

function pick(rows: readonly CodexMatchRow[]): string {
  return pickUntitledName(collectTakenSurfaces(rows));
}

describe("new entry name selection", () => {
  it("uses Untitled when there are no entries", () => {
    expect(pick([])).toBe("Untitled");
  });

  it("uses the next available suffix", () => {
    expect(pick([row("Untitled")])).toBe("Untitled 2");
    expect(pick([row("Untitled"), row("Untitled 2")])).toBe("Untitled 3");
  });

  it("fills the first gap in the suffix sequence", () => {
    expect(pick([row("Untitled"), row("Untitled 3")])).toBe("Untitled 2");
  });

  it("normalizes case and surrounding whitespace", () => {
    expect(pick([row("  untitled ")])).toBe("Untitled 2");
  });

  it("counts aliases across entry types", () => {
    expect(pick([row("宿", { type: "place", aliases: '["Untitled"]' })])).toBe(
      "Untitled 2",
    );
  });

  it("excludes excluded aliases but always counts the entry name", () => {
    expect(
      pick([
        row("X", {
          aliases: '["Untitled"]',
          excludedAliases: '["Untitled"]',
        }),
      ]),
    ).toBe("Untitled");
    expect(pick([row("Untitled", { excludedAliases: '["Untitled"]' })])).toBe(
      "Untitled 2",
    );
  });

  it("ignores aliases and exclusions on unreadable rows", () => {
    expect(pick([row("Other", { aliases: "{broken" })])).toBe("Untitled");
    expect(pick([row("Untitled", { aliases: "{broken" })])).toBe("Untitled 2");
    expect(pick([row("Untitled", { aliases: "[1]" })])).toBe("Untitled 2");
    expect(pick([row("Untitled", { aliases: '"x"' })])).toBe("Untitled 2");
    expect(
      pick([
        row("Other", {
          aliases: '["Untitled"]',
          excludedAliases: "{broken",
        }),
      ]),
    ).toBe("Untitled");
    expect(pick([row("Untitled", { aliases: "null" })])).toBe("Untitled 2");
  });

  it("treats empty alias values and null fields as no aliases", () => {
    expect(
      pick([
        row("Other", { aliases: "" }),
        row("Untitled", { aliases: "  " }),
        row("Elsewhere", { aliases: null, excludedAliases: null }),
      ]),
    ).toBe("Untitled 2");
  });

  it("does not treat an empty or blank name as a surface but still counts aliases", () => {
    expect(pick([row("", { aliases: '["Untitled"]' })])).toBe("Untitled 2");
    expect(pick([row("   ")])).toBe("Untitled");
  });
});

describe("entry surface normalization (the check's rule)", () => {
  it("trims, lowercases and composes to NFC", () => {
    expect(normalizeEntrySurface("  Untitled ")).toBe("untitled");
    expect(normalizeEntrySurface("カ\u3099")).toBe("ガ");
  });

  it("trims the whitespace that Rust's trim removes, and not the BOM", () => {
    expect(normalizeEntrySurface("Untitled\u0085")).toBe("untitled");
    expect(normalizeEntrySurface("\ufeffUntitled")).toBe("\ufeffuntitled");
  });

  it("does not fold full-width characters (NFC only, as the check does)", () => {
    expect(normalizeEntrySurface("Ｕｎｔｉｔｌｅｄ")).toBe("ｕｎｔｉｔｌｅｄ");
    expect(pick([row("Ｕｎｔｉｔｌｅｄ")])).toBe("Untitled");
  });
});
