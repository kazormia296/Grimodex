import { describe, expect, it, vi } from "vitest";
import { codexEntryBody } from "./codexEntryBody.js";

describe("codexEntryBody", () => {
  it("文字列でない本文は、抽出器にそのまま渡す", () => {
    const extract = vi.fn(() => "抽出");
    const raw = { type: "doc" } as unknown as string;
    expect(codexEntryBody(raw, new Map(), extract)).toBe("抽出");
    expect(extract).toHaveBeenCalledWith(raw);
  });
});
