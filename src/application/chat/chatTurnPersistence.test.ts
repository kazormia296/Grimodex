import { describe, expect, it } from "vitest";
import { shouldPersistChatTurnInRenderer } from "./chatTurnPersistence.js";

describe("renderer chat persistence ownership", () => {
  it("skips renderer persistence only for a confirmed save", () => {
    expect(shouldPersistChatTurnInRenderer(undefined)).toBe(true);
    expect(shouldPersistChatTurnInRenderer(false)).toBe(true);
    expect(shouldPersistChatTurnInRenderer(true)).toBe(false);
  });
});
