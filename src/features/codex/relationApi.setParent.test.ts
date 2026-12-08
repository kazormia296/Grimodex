import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), announce: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke: mocks.invoke }));
vi.mock("./announceOwnWrite", () => ({ announceOwnWrite: mocks.announce }));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ projectId: "p", version: 4 }],
        }),
      }),
    }),
  },
}));

import { setParentRelation } from "./relationApi";

describe("setParentRelation の通知", () => {
  it("書いた版を知らせ、拒まれた時は知らせない", async () => {
    mocks.invoke.mockResolvedValueOnce({ version: 5 });
    await setParentRelation("child", "parent");
    expect(mocks.invoke.mock.calls[0]![1]).toMatchObject({
      payload: { entryId: "child", baseVersion: 4 },
    });
    expect(mocks.announce).toHaveBeenCalledWith("codex", "child", 5);

    mocks.announce.mockClear();
    mocks.invoke.mockRejectedValueOnce(new Error("version conflict"));
    await expect(setParentRelation("child", null)).rejects.toThrow();
    expect(mocks.announce).not.toHaveBeenCalled();
  });
});
