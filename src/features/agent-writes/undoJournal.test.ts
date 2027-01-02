import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const recorderMocks = vi.hoisted(() => ({
  getRecorderSessionId: vi.fn(() => "session-1"),
  flushStrict: vi.fn(() => Promise.resolve()),
  acquireTimelapseReplacementFence: vi.fn(() => ({
    commit: vi.fn(),
    release: vi.fn(),
  })),
}));

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));
vi.mock("@/features/timelapse/recorder", () => recorderMocks);

import { invoke } from "@/lib/tauri";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { _resetTimelapseGenesisBarriersForTests } from "@/features/timelapse/genesisBarrier";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { applyUndoJournal } from "./undoJournal";

function requestIds(): string[] {
  return (invoke as Mock).mock.calls.map(
    (call) => call[1].payload.requestId as string,
  );
}

beforeEach(() => {
  _resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId("project-1");
  setCurrentWorkspaceIdentity({
    path: "/workspace/undo-journal.test.gdx",
    openRevision: 1,
  });

  recorderMocks.flushStrict.mockClear();
  recorderMocks.acquireTimelapseReplacementFence.mockClear();
  (invoke as Mock).mockReset().mockResolvedValue(undefined);
});

describe("applyUndoJournal request identity lease", () => {
  it("retains the same requestId after a rejected replay", async () => {
    (invoke as Mock).mockRejectedValueOnce(new Error("outcome unknown"));

    await expect(applyUndoJournal("journal-1", "undo")).rejects.toThrow(
      "outcome unknown",
    );
    await applyUndoJournal("journal-1", "undo");

    expect(requestIds()).toHaveLength(2);
    expect(requestIds()[1]).toBe(requestIds()[0]);
  });

  it("rotates after a confirmed refusal for added Codex content", async () => {
    const refused = Object.assign(
      new Error("CODEX_HISTORY_CONTENT_ADDED: refused"),
      {
        code: "CODEX_HISTORY_CONTENT_ADDED",
      },
    );
    (invoke as Mock).mockRejectedValueOnce(refused);
    await expect(applyUndoJournal("journal-refused", "undo")).rejects.toBe(
      refused,
    );
    await applyUndoJournal("journal-refused", "undo");
    expect(requestIds()[1]).not.toBe(requestIds()[0]);
  });

  it("rotates after success for undo -> redo -> undo logical cycles", async () => {
    await applyUndoJournal("journal-cycle", "undo");
    await applyUndoJournal("journal-cycle", "redo");
    await applyUndoJournal("journal-cycle", "undo");

    const [firstUndo, redo, nextUndo] = requestIds();
    expect(redo).not.toBe(firstUndo);
    expect(nextUndo).not.toBe(firstUndo);
  });

  it("やり直しで収集した受け取り ID を次の取り消しで指定する", async () => {
    const linkSnapshot = { receiptId: "receipt", count: 1, unreadable: 0 };
    const undoJournalId = "journal-links";
    const result = { undoJournalId, linksExpired: true, skippedLinks: [] };
    (invoke as Mock)
      .mockResolvedValueOnce({ undoJournalId, linkSnapshot })
      .mockResolvedValueOnce(result);
    const redo = await applyUndoJournal(undoJournalId, "redo", {
      collectLinks: true,
    });
    expect(redo?.linkSnapshot).toEqual(linkSnapshot);
    expect((invoke as Mock).mock.calls[0][1].payload).toMatchObject({
      direction: "redo",
      collectLinks: true,
    });
    const undo = await applyUndoJournal(undoJournalId, "undo", {
      linkReceiptId: redo?.linkSnapshot?.receiptId,
    });
    expect(undo).toEqual(result);
    expect((invoke as Mock).mock.calls[1][1].payload).toMatchObject({
      direction: "undo",
      linkReceiptId: "receipt",
    });
  });

  it("respects and retains an explicit requestId until success", async () => {
    (invoke as Mock).mockRejectedValueOnce(new Error("retry me"));
    await expect(
      applyUndoJournal("journal-explicit", "redo", "caller-request-1"),
    ).rejects.toThrow("retry me");

    await applyUndoJournal("journal-explicit", "redo");
    expect(requestIds()).toEqual(["caller-request-1", "caller-request-1"]);
  });
});

describe("applyUndoJournal version result", () => {
  it("returns the version the replay wrote for the same journal", async () => {
    (invoke as Mock).mockResolvedValueOnce({
      undoJournalId: "journal-version",
      resultVersion: 7,
    });
    await expect(applyUndoJournal("journal-version", "undo")).resolves.toBe(7);
  });

  it("returns nothing for another journal or a response without a version", async () => {
    (invoke as Mock).mockResolvedValueOnce({
      undoJournalId: "other-journal",
      resultVersion: 7,
    });
    await expect(
      applyUndoJournal("journal-version", "undo"),
    ).resolves.toBeUndefined();

    (invoke as Mock).mockResolvedValueOnce({
      undoJournalId: "journal-version",
    });
    await expect(
      applyUndoJournal("journal-version", "redo"),
    ).resolves.toBeUndefined();
  });
});
