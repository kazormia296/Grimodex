import { beforeEach, describe, expect, it, vi } from "vitest";
import { pushCommittedWriteHistory } from "./committedWriteHistory";

const h = vi.hoisted(() => ({
  capture: vi.fn(async (_id: string, _keys: unknown) => undefined),
  restore: vi.fn(async (_id: string) => undefined),
  apply: vi.fn(
    async (_journal: string, _direction: string) =>
      undefined as number | undefined,
  ),
  pushed: undefined as
    | { undo: () => Promise<void>; redo: () => Promise<void> }
    | undefined,
}));

vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture: h.capture, restore: h.restore }),
}));
vi.mock("./undoJournal", () => ({ applyUndoJournal: h.apply }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p1",
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => ({
      isReplaying: false,
      push: (command: NonNullable<typeof h.pushed>) => {
        h.pushed = command;
      },
    }),
  },
}));

const command = {
  kind: "snippets" as const,
  label: "created",
  operationId: "journal-1",
  entityId: "snippet-1",
};
const keys = [{ kind: "snippet" as const, id: "snippet-1" }];
const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
  mock.mock.invocationCallOrder.at(-1)!;

beforeEach(() => {
  vi.clearAllMocks();
  h.pushed = undefined;
});

describe("pushCommittedWriteHistory and editor stickies", () => {
  it("reads a created owner's stickies before the undo and restores after the redo", async () => {
    pushCommittedWriteHistory("p1", command, vi.fn(), () => keys);

    await h.pushed!.undo();
    expect(h.capture).toHaveBeenCalledWith("snippet-1", keys);
    expect(order(h.capture)).toBeLessThan(order(h.apply));
    expect(h.restore).not.toHaveBeenCalled();

    await h.pushed!.redo();
    expect(h.restore).toHaveBeenCalledWith("snippet-1");
    expect(order(h.restore)).toBeGreaterThan(order(h.apply));
  });

  it("never reads stickies for a write whose undo keeps the owner", async () => {
    pushCommittedWriteHistory("p1", command, vi.fn());

    await h.pushed!.undo();
    await h.pushed!.redo();

    expect(h.capture).not.toHaveBeenCalled();
  });
});

describe("pushCommittedWriteHistory and the remembered version", () => {
  const memory = (before: number | undefined) => ({
    before: vi.fn((_direction: "undo" | "redo") => before),
    settle: vi.fn((_direction: "undo" | "redo", _written: number) => undefined),
  });

  it("settles the version when the replay wrote the one right after the remembered version", async () => {
    const versions = memory(3);
    h.apply.mockResolvedValueOnce(4);
    pushCommittedWriteHistory("p1", command, vi.fn(), undefined, versions);

    await h.pushed!.undo();
    expect(versions.settle).toHaveBeenCalledWith("undo", 4);
  });

  it("does not settle when the replay wrote nothing", async () => {
    const versions = memory(3);
    h.apply.mockResolvedValueOnce(undefined);
    pushCommittedWriteHistory("p1", command, vi.fn(), undefined, versions);

    await h.pushed!.redo();
    expect(versions.settle).not.toHaveBeenCalled();
  });

  it("does not settle when the written version is not one past the remembered version", async () => {
    const versions = memory(3);
    h.apply.mockResolvedValueOnce(5);
    pushCommittedWriteHistory("p1", command, vi.fn(), undefined, versions);

    await h.pushed!.undo();
    expect(versions.settle).not.toHaveBeenCalled();
  });

  it("does not settle without a remembered version", async () => {
    const versions = memory(undefined);
    h.apply.mockResolvedValueOnce(4);
    pushCommittedWriteHistory("p1", command, vi.fn(), undefined, versions);

    await h.pushed!.undo();
    expect(versions.settle).not.toHaveBeenCalled();
  });
});
