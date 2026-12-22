import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rows: [] as { id: string }[] }));

vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => mocks.rows }),
    }),
  },
}));

import { filterOverridesWithDefinition } from "./phaseApi";

describe("段階の削除の取り消し：欄の定義の絞り込み", () => {
  it("今もある欄の独自項目だけを、元の順と値のまま返す", async () => {
    mocks.rows = [{ id: "def-3" }, { id: "def-1" }];

    await expect(
      filterOverridesWithDefinition([
        { definitionId: "def-1", value: "一" },
        { definitionId: "def-2", value: "二" },
        { definitionId: "def-3", value: "三" },
      ]),
    ).resolves.toEqual([
      { definitionId: "def-1", value: "一" },
      { definitionId: "def-3", value: "三" },
    ]);
  });
});
