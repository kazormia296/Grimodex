import { describe, expect, it } from "vitest";
import { isCodexStructureSourceStale } from "./codexStructureSaveFailure";

describe("isCodexStructureSourceStale", () => {
  it("解析の後に本文か Codex が変わった拒否を見分ける（Error でも、一括の結果の文字列でも）", () => {
    expect(
      isCodexStructureSourceStale(
        new Error(
          "NEX_READ_SET_STALE: input 'project:codex-catalog:p' expected 'sha256:a' but found 'sha256:b'",
        ),
      ),
    ).toBe(true);
    expect(
      isCodexStructureSourceStale(
        "NEX_SOURCE_MISSING: scene 'scene-1' was not found",
      ),
    ).toBe(true);
  });

  it("ほかの失敗は見分けない", () => {
    expect(
      isCodexStructureSourceStale(
        new Error("NEX_PROPOSAL_REVISION_CONFLICT: expected current revision"),
      ),
    ).toBe(false);
    expect(isCodexStructureSourceStale("db down")).toBe(false);
    expect(isCodexStructureSourceStale(undefined)).toBe(false);
  });
});
