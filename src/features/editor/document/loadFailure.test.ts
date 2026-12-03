import { describe, expect, it } from "vitest";
import type { DocumentKey } from "./documentKey";
import { isSameDocumentAsShown } from "./loadFailure";
import type { EditorDocumentTarget } from "./types";

const treeTarget = (storage: "database" | "file"): EditorDocumentTarget => ({
  kind: "tree",
  id: "a",
  nodeType: "scene",
  storage,
});
const codexTarget = (
  phase: Extract<EditorDocumentTarget, { kind: "codex" }>["phase"],
): EditorDocumentTarget => ({ kind: "codex", id: "a", phase });
const snippet = (id: string): DocumentKey => ({ kind: "snippet", id });

describe("isSameDocumentAsShown（読込み先が解決する前の失敗：読む対象から比べる）", () => {
  it("残っている本文が無い、または確かめられない時は別の文書", () => {
    expect(
      isSameDocumentAsShown(null, null, { kind: "snippet", id: "a" }),
    ).toBe(false);
  });

  it("断片・年表の出来事は id が同じなら同じ文書、違えば別の文書", () => {
    expect(
      isSameDocumentAsShown(snippet("a"), null, { kind: "snippet", id: "a" }),
    ).toBe(true);
    expect(
      isSameDocumentAsShown(snippet("a"), null, { kind: "snippet", id: "b" }),
    ).toBe(false);
    expect(
      isSameDocumentAsShown({ kind: "chronicle-event", id: "a" }, null, {
        kind: "chronicle-event",
        id: "a",
      }),
    ).toBe(true);
  });

  it("種類が違えば、id が同じでも別の文書", () => {
    expect(
      isSameDocumentAsShown(snippet("a"), null, {
        kind: "chronicle-event",
        id: "a",
      }),
    ).toBe(false);
  });

  it("場面は保存先（database／file）まで同じ時だけ同じ文書", () => {
    const shown: DocumentKey = { kind: "tree", id: "a", storage: "database" };
    expect(isSameDocumentAsShown(shown, null, treeTarget("database"))).toBe(
      true,
    );
    expect(isSameDocumentAsShown(shown, null, treeTarget("file"))).toBe(false);
  });

  it("Codex は Phase まで同じ時だけ同じ文書。自動の Phase は確かめられないので別の文書", () => {
    const base: DocumentKey = { kind: "codex", id: "a", phaseId: null };
    const phase: DocumentKey = { kind: "codex", id: "a", phaseId: "p1" };
    expect(
      isSameDocumentAsShown(base, null, codexTarget({ mode: "base" })),
    ).toBe(true);
    expect(
      isSameDocumentAsShown(
        phase,
        null,
        codexTarget({ mode: "explicit", phaseId: "p1" }),
      ),
    ).toBe(true);
    expect(
      isSameDocumentAsShown(
        phase,
        null,
        codexTarget({ mode: "explicit", phaseId: "p2" }),
      ),
    ).toBe(false);
    expect(
      isSameDocumentAsShown(phase, null, codexTarget({ mode: "base" })),
    ).toBe(false);
    expect(
      isSameDocumentAsShown(
        base,
        null,
        codexTarget({ mode: "auto", sceneId: "s1" }),
      ),
    ).toBe(false);
  });
});

describe("isSameDocumentAsShown（読込み先が解決した後の失敗：解決済みの key で比べる）", () => {
  it("Codex の自動の Phase でも、解決後の Phase が同じなら同じ文書", () => {
    const shown: DocumentKey = { kind: "codex", id: "a", phaseId: "p1" };
    const auto = codexTarget({ mode: "auto", sceneId: "s1" });
    expect(
      isSameDocumentAsShown(
        shown,
        { kind: "codex", id: "a", phaseId: "p1" },
        auto,
      ),
    ).toBe(true);
    expect(
      isSameDocumentAsShown(
        shown,
        { kind: "codex", id: "a", phaseId: null },
        auto,
      ),
    ).toBe(false);
  });

  it("残っている本文が無ければ、解決済みでも別の文書", () => {
    expect(
      isSameDocumentAsShown(null, snippet("a"), { kind: "snippet", id: "a" }),
    ).toBe(false);
  });
});
