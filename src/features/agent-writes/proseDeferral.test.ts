import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "default-project",
}));

import {
  deferredProseKey,
  isProseDeferred,
  markProseDeferred,
} from "./proseDeferral";

// Uses the browser-mock DB (in-memory SQLite via sql.js)

beforeEach(async () => {
  const { db } = await import("@/db/client");
  const { projectSettings } = await import("@/db/schema");
  await db.delete(projectSettings);
});

describe("proseDeferral (「あとで」印)", () => {
  it("deferredProseKey は prefix + stagingId を返す", () => {
    expect(deferredProseKey("stg-1")).toBe("editor.deferredProse.stg-1");
  });

  it("markProseDeferred を保存すると isProseDeferred が真になる", async () => {
    expect(await isProseDeferred("default-project", "stg-1")).toBe(false);
    await markProseDeferred("stg-1");
    expect(await isProseDeferred("default-project", "stg-1")).toBe(true);
    // 他の提案や他の project には影響しない
    expect(await isProseDeferred("default-project", "stg-2")).toBe(false);
    expect(await isProseDeferred("other-project", "stg-1")).toBe(false);
  });
});
