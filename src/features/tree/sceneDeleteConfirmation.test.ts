import { describe, expect, it } from "vitest";
import { hasSceneDeleteContent } from "./sceneDeleteConfirmation";

describe("hasSceneDeleteContent", () => {
  it("treats placed beats as content and ignores an empty preview", () => {
    expect(hasSceneDeleteContent(0, null, '["frame"]')).toBe(true);
    expect(hasSceneDeleteContent(0, null, "[]")).toBe(false);
  });
});
