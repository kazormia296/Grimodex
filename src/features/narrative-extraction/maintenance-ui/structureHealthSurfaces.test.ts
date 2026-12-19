import { describe, expect, it } from "vitest";
import type { CodexMatchRow } from "@/features/codex/codexMatchTargets";
import { collectTakenSurfaces } from "@/features/codex/newEntryName";
import { surfaceRowsFromStored } from "./structureHealthSurfaces";

describe("surfaceRowsFromStored", () => {
  it("keeps a readable row with its alias and exclusion values", () => {
    expect(
      surfaceRowsFromStored([
        {
          id: "a",
          name: "Ana",
          aliases: '["Anna"]',
          excludedAliases: '["Ann"]',
        },
      ]),
    ).toEqual([
      { id: "a", name: "Ana", aliases: ["Anna"], excludedAliases: ["Ann"] },
    ]);
  });

  it("treats a null or blank column as readable and empty", () => {
    expect(
      surfaceRowsFromStored([
        { id: "a", name: "Ana", aliases: "  ", excludedAliases: null },
      ]),
    ).toEqual([{ id: "a", name: "Ana", aliases: [], excludedAliases: [] }]);
  });

  it("drops the whole entry, name included, when its aliases cannot be read", () => {
    expect(
      surfaceRowsFromStored([
        { id: "broken", name: "Bo", aliases: "[", excludedAliases: null },
        { id: "ok", name: "Cy", aliases: null, excludedAliases: null },
      ]),
    ).toEqual([{ id: "ok", name: "Cy", aliases: [], excludedAliases: [] }]);
  });

  it("drops the whole entry when its exclusions cannot be read", () => {
    expect(
      surfaceRowsFromStored([
        {
          id: "broken",
          name: "Bo",
          aliases: '["Bob"]',
          excludedAliases: '{"x":1}',
        },
      ]),
    ).toEqual([]);
  });

  it("drops an entry whose id or name is null, as Rust counts it unchecked, and keeps the readable rows", () => {
    expect(
      surfaceRowsFromStored([
        { id: null, name: "Dee", aliases: null, excludedAliases: null },
        { id: "nameless", name: null, aliases: null, excludedAliases: null },
        { id: "ok", name: "Cy", aliases: null, excludedAliases: null },
      ]),
    ).toEqual([{ id: "ok", name: "Cy", aliases: [], excludedAliases: [] }]);
  });

  it("pins the one difference from the #1913 new-name rule: an unreadable row keeps its name there and is dropped here", () => {
    const broken: CodexMatchRow = {
      id: "broken",
      name: "Bo",
      type: "character",
      aliases: "[",
      excludedAliases: null,
    };

    expect([...collectTakenSurfaces([broken])]).toEqual(["bo"]);
    expect(
      surfaceRowsFromStored([
        { id: "broken", name: "Bo", aliases: "[", excludedAliases: null },
      ]),
    ).toEqual([]);
  });
});
