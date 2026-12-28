import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createPhase, updatePhase } from "./phaseApi";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/db/client", () => ({
  db: {
    select: (fields?: { projectId?: unknown }) => ({
      from: () => ({
        where: () =>
          fields
            ? { limit: () => [{ projectId: getCurrentProjectId() }] }
            : [{ id: "phase", entryId: "entry", version: 1 }],
      }),
    }),
  },
}));

beforeEach(() => {
  invoke.mockReset().mockResolvedValue({
    entityId: "phase",
    version: 1,
    changeEventUid: "event",
    maintenanceTransactionId: "tx",
  });
});

describe.each(["create", "update"])("phase.%s の概要の形式", (operation) => {
  async function write(
    data: { summaryOverride?: string | null },
    options: {
      replay?: { origin: "undo" | "redo"; originalTransactionId: string };
      storedSummaryForm?: boolean;
    } = {},
  ) {
    if (operation === "create") {
      await createPhase(
        { id: "phase", entryId: "entry", label: "段階", ...data },
        options,
      );
    } else {
      await updatePhase("phase", data, { baseVersion: 0, ...options });
    }
    expect(invoke).toHaveBeenCalledExactlyOnceWith("codex_mutate", {
      payload: expect.objectContaining({ operation: `phase.${operation}` }),
    });
    return invoke.mock.calls[0]![1].payload;
  }

  const redo = {
    replay: { origin: "redo", originalTransactionId: "tx" },
    storedSummaryForm: true,
  } as const;

  it.each(["保存値", ""])("文字列 %j は保存形式を指定できる", async (value) => {
    const payload = await write({ summaryOverride: value }, redo);
    expect(payload).toMatchObject({
      origin: "redo",
      summaryOverride: value,
      summaryForm: "stored",
    });
  });

  it.each([{ summaryOverride: null }, {}])(
    "文字列を送らない時は形式の鍵を含めない（%j）",
    async (data) => {
      const payload = await write(data, redo);
      expect("summaryForm" in payload).toBe(false);
      if (operation === "create" || "summaryOverride" in data) {
        expect(payload.summaryOverride).toBeNull();
      } else {
        expect("summaryOverride" in payload).toBe(false);
      }
    },
  );

  it("Undo は文字列にも形式を指定しない", async () => {
    const payload = await write(
      { summaryOverride: "更新前" },
      { replay: { origin: "undo", originalTransactionId: "tx" } },
    );
    expect(payload).toMatchObject({
      origin: "undo",
      summaryOverride: "更新前",
    });
    expect(payload).not.toHaveProperty("summaryForm");
  });

  it("通常の書込みは形式を指定しない", async () => {
    const payload = await write({ summaryOverride: "入力" });
    expect(payload.summaryOverride).toBe("入力");
    expect("summaryForm" in payload).toBe(false);
  });
});
