import { beforeEach, expect, it, vi } from "vitest";
import { updateCodexEntry } from "./api";
import {
  CodexEntryWriteUnverifiedError,
  isEntryUnverified,
} from "./entryExclusion";
import { returnedWrittenVersionOf } from "./writtenVersion";

const { read, invoke, notify, publish, rescan, index, ime } = vi.hoisted(
  () => ({
    read: vi.fn(),
    invoke: vi.fn(),
    notify: vi.fn(),
    publish: vi.fn(),
    rescan: vi.fn(),
    index: vi.fn(),
    ime: vi.fn(),
  }),
);
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: read }) }) },
}));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/features/timelapse/genesisBarrier", () => ({
  captureTimelapseDegradedWrite: () => notify,
  runAfterTimelapseGenesis: (_project: string, run: () => Promise<unknown>) =>
    run(),
}));
vi.mock("./mentionRescanQueue", () => ({ enqueueRescan: rescan }));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: index,
}));
vi.mock("@/features/ime/scheduler", () => ({ scheduleImeExportRefresh: ime }));
vi.mock("@/features/foreshadow/normalizeForeshadowRow", () => ({
  normalizeForeshadowRow: (id: string) => ({ id }),
}));
vi.mock("@/features/foreshadow/authoritativeRows", () => ({
  publishAuthoritativeForeshadowRows: publish,
}));

const first = new Error("読み直し失敗");
const before = { id: "entry", projectId: "project", name: "項目", version: 3 };
const rename = () => updateCodexEntry("project", "entry", { name: "名称" });

beforeEach(() => {
  vi.clearAllMocks();
  read.mockReset().mockResolvedValueOnce([before]);
  invoke.mockReset().mockResolvedValue({
    version: 4,
    relatedForeshadows: ["related"],
    changeEventUid: "event",
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  });
});

function failBoth() {
  read
    .mockRejectedValueOnce(first)
    .mockRejectedValueOnce(new Error("再試行失敗"));
}

it("確定後の読み直しが 2 回とも失敗した時は、確定版を持つ型で失敗する", async () => {
  failBoth();
  const error = await rename().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CodexEntryWriteUnverifiedError);
  expect(error).toMatchObject({
    id: "entry",
    version: 4,
    message: first.message,
  });
  expect((error as Error).cause).toBe(first);
  expect(read).toHaveBeenCalledTimes(3);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "codex_update",
    expect.objectContaining({
      payload: expect.objectContaining({ baseVersion: 3 }),
    }),
  );
});

it("読み直しの 1 回目だけ失敗し、再試行で行が返る時は、通常の結果を返す（印は付かない）", async () => {
  const after = { ...before, name: "名称", version: 4 };
  read.mockRejectedValueOnce(first).mockResolvedValueOnce([after]);
  const saved = await rename();
  expect(saved).toEqual(after);
  expect(returnedWrittenVersionOf(saved!)).toBe(4);
  expect(saved?.__writeReceipt.undoJournalId).toBe("journal");
  expect(read).toHaveBeenCalledTimes(3);
  expect(isEntryUnverified("entry")).toBe(false);
  expect(notify).toHaveBeenCalledOnce();
  for (const fn of [publish, rescan, index, ime])
    expect(fn).toHaveBeenCalledOnce();
});

it("読み直しが行を返さない時は、今までどおり undefined を返す", async () => {
  read.mockResolvedValueOnce([]);
  await expect(rename()).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
  for (const fn of [publish, rescan, index, ime, notify])
    expect(fn).not.toHaveBeenCalled();
});

it("読み直しが 2 回とも失敗しても、後続は今の条件で 1 回ずつ走る（行を使わない）", async () => {
  failBoth();
  const result = rename();
  await expect(result).rejects.toThrow(first.message);
  expect(publish).toHaveBeenCalledExactlyOnceWith([{ id: "related" }]);
  expect(rescan).toHaveBeenCalledExactlyOnceWith("entry");
  expect(index).toHaveBeenCalledExactlyOnceWith("entry");
  expect(ime).toHaveBeenCalledExactlyOnceWith("project");
});

it("確定後の読み直しが 2 回とも失敗した時、通知はちょうど 1 回で、CodexEntryWriteUnverifiedError で失敗する", async () => {
  failBoth();
  const error = await rename().catch((e: unknown) => e);
  expect.soft(notify).toHaveBeenCalledOnce();
  expect(error).toBeInstanceOf(CodexEntryWriteUnverifiedError);
});

it("確定しなかった失敗は、通知を 0 回、同じ例外で失敗する", async () => {
  const failure = new Error("書込み失敗");
  invoke.mockRejectedValueOnce(failure);
  const error = await rename().catch((e: unknown) => e);
  expect(error).toBe(failure);
  expect(error).not.toBeInstanceOf(CodexEntryWriteUnverifiedError);
  expect(notify).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
});
