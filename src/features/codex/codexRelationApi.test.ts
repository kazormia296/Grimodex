import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/db/client", () => ({
  db: {
    select: vi.fn(),
  },
}));

vi.mock("@/db/schema", () => ({
  codexRelations: {
    relationType: "relationType",
    fromCodexId: "fromCodexId",
    toCodexId: "toCodexId",
    createdAt: "createdAt",
    id: "id",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((...args: unknown[]) => ({ eq: args })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  asc: vi.fn((col: unknown) => ({ asc: col })),
}));

import { db } from "@/db/client";
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("./codexRelationEvents", () => ({
  notifyCodexRelationsChanged: vi.fn(),
}));
import { invoke } from "@/lib/tauri";
import { notifyCodexRelationsChanged } from "./codexRelationEvents";
import {
  findCodexRelationByEdgeEndpoints,
  setCodexRelationCategories,
} from "./codexRelationApi";

const mockDb = vi.mocked(db);

function mockSelectChain(rows: Record<string, unknown>[]) {
  const chain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(rows),
  };
  mockDb.select.mockReturnValue(chain as never);
  return chain;
}

describe("findCodexRelationByEdgeEndpoints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("matches reverse direction for the same relation type", async () => {
    mockSelectChain([
      {
        id: "rel-ab",
        fromCodexId: "a",
        toCodexId: "b",
        relationType: "custom",
      },
    ]);

    const found = await findCodexRelationByEdgeEndpoints("b", "a", "custom");

    expect(found?.id).toBe("rel-ab");
    const chain = mockDb.select.mock.results[0]?.value as {
      where: ReturnType<typeof vi.fn>;
      orderBy: ReturnType<typeof vi.fn>;
      limit: ReturnType<typeof vi.fn>;
    };
    expect(chain.where).toHaveBeenCalledOnce();
    expect(chain.orderBy).toHaveBeenCalledOnce();
    expect(chain.limit).toHaveBeenCalledWith(1);
  });
});

describe("setCodexRelationCategories", () => {
  it.each([true, false])(
    "分類が付いた場合だけ作品ごとに一度通知する (%s)",
    async (applied) => {
      vi.clearAllMocks();
      const ids = ["r1", "r2"];
      const result = applied
        ? { appliedIds: ids, skippedIds: [] }
        : { appliedIds: [], skippedIds: ids };
      vi.mocked(invoke).mockResolvedValueOnce(JSON.stringify(result));
      const items = ids.map((id) => ({ id, baseVersion: 1, category: "家族" }));
      expect(await setCodexRelationCategories("p", "ai", items)).toEqual(
        result,
      );
      expect(notifyCodexRelationsChanged).toHaveBeenCalledTimes(
        applied ? 1 : 0,
      );
      if (applied)
        expect(notifyCodexRelationsChanged).toHaveBeenCalledWith("p");
    },
  );
});
