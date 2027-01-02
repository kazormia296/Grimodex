import { expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { invoke } from "@/lib/tauri";
import { createCodexEntry, updateCodexEntry } from "./api";

const where = vi.fn();
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where }) }) },
}));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));

const entry = { projectId: "p", id: "e", type: "character", name: "項目" };

async function sendSummary(
  summary: string | null | undefined,
  options?: { summaryForm?: "stored" },
) {
  publishCurrentProjectId("p");
  const row = { ...entry, version: 1, summary: summaryDocFromPlain("文A") };
  where.mockImplementation(async () => [{ ...row }]);
  const write = {
    entityId: "e",
    version: 2,
    changeEventUid: "event",
    maintenanceTransactionId: "tx",
    undoJournalId: "journal",
  };
  const bridge = vi.mocked(invoke).mockClear().mockResolvedValue(write);
  const payload = () =>
    (bridge.mock.lastCall?.[1] as { payload: Record<string, unknown> }).payload;
  await createCodexEntry({ ...entry, summary }, options);
  const create = payload();
  await updateCodexEntry("p", "e", { summary }, options);
  expect(bridge.mock.calls.map(([command]) => command)).toEqual([
    "codex_create",
    "codex_update",
  ]);
  return [create, payload()];
}

it("指定がないときは概要の入力形式の鍵を送らない", async () => {
  const summary = summaryDocFromPlain("文A");
  const [create, update] = await sendSummary(summary);
  for (const payload of [create, update]) {
    expect("summaryForm" in payload).toBe(false);
    expect(payload.summary).toBe(summary);
  }
});

it("指定がないとき文書に見える入力も文字として差分を記録する", async () => {
  const [, update] = await sendSummary(summaryDocFromPlain("文A"));
  expect(update.canonicalPayload).toMatchObject({
    fields: ["summary"],
    diffs: { summary: expect.any(Object) },
  });
});

it("概要がなくても明示された指定を契約に渡す", async () => {
  const [create, update] = await sendSummary(undefined, {
    summaryForm: "stored",
  });
  expect(create).toMatchObject({ summary: null, summaryForm: "stored" });
  expect(update).toHaveProperty("summaryForm", "stored");
  expect(update).not.toHaveProperty("summary");
});

it.each(["", 0, false, null, "text", "stored"])(
  "指定の値 %j と null の概要は変換せずに契約へ渡す",
  async (summaryForm) => {
    const payloads = await sendSummary(null, {
      summaryForm: summaryForm as "stored",
    });
    for (const payload of payloads) {
      expect(payload).toHaveProperty("summaryForm", summaryForm);
      expect(payload.summary).toBeNull();
    }
  },
);

it.each([
  ["甲\r\n新", undefined],
  [summaryDocFromPlain("甲\n新"), { summaryForm: "stored" }],
] as const)(
  "文書の概要の変更記録は平文の差だけにし、送る値は変えない (%s)",
  async (summary, options) => {
    publishCurrentProjectId("p");
    const entry = { projectId: "p", id: "e", version: 1 };
    where.mockResolvedValueOnce([
      { ...entry, summary: summaryDocFromPlain("甲\r旧") },
    ]);
    where.mockResolvedValueOnce([{ ...entry, summary, version: 2 }]);
    vi.mocked(invoke).mockResolvedValueOnce({
      entityId: "e",
      version: 2,
      changeEventUid: "event",
      maintenanceTransactionId: "transaction",
      undoJournalId: "journal",
    });

    const updated = await updateCodexEntry("p", "e", { summary }, options);
    expect(updated?.summary).toBe(summary);
    expect(invoke).toHaveBeenLastCalledWith("codex_update", {
      payload: expect.objectContaining({
        summary,
        ...options,
        canonicalPayload: {
          fields: ["summary"],
          diffs: {
            summary: {
              segments: [
                [0, "甲\n"],
                [-1, "旧"],
                [1, "新"],
              ],
            },
          },
        },
      }),
    });
  },
);

const document = summaryDocFromPlain("文A");
it.each(["stored", "", null, false, 0])(
  "概要の指定を作成・更新の契約へ渡す（%s）",
  async (summaryForm) => {
    const [create, update] = await sendSummary(document, { summaryForm } as {
      summaryForm: "stored";
    });
    expect(create).toMatchObject({ summaryForm, summary: document });
    expect(update).toMatchObject({ summaryForm, summary: document });
  },
);
