import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  CODEX_STATE_HISTORY_LIST_COMMAND,
  CODEX_STATE_HISTORY_PAGE_SIZE,
  codexStateHistoryFailureReason,
  listCodexStateHistory,
} from "./codexStateHistory";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);

const request = {
  projectId: "project-1",
  entryId: "entry-1",
  includeDeleted: false,
  limit: 50,
  cursor: null,
};

const changeWire = {
  kind: "change",
  changeId: "change:1",
  version: 2,
  deleted: false,
  facetKey: "role.current",
  sceneId: "scene-1",
  startUtf16: 0,
  placement: { kind: "inReadingOrder", rank: 3 },
  before: { kind: "unknown" },
  after: { kind: "text", text: "新しい値" },
};

beforeEach(() => {
  invokeMock.mockReset();
});

describe("listCodexStateHistory", () => {
  it("sends the arguments under the names the IPC contract uses", async () => {
    invokeMock.mockResolvedValue({ items: [], nextCursor: null });

    await listCodexStateHistory(request);

    expect(invokeMock).toHaveBeenCalledWith(CODEX_STATE_HISTORY_LIST_COMMAND, {
      projectId: "project-1",
      entryId: "entry-1",
      includeDeleted: false,
      limit: 50,
      cursor: null,
    });
  });

  it("uses a page size of 50, inside the IPC range of 1 to 100", () => {
    expect(CODEX_STATE_HISTORY_PAGE_SIZE).toBe(50);
  });

  it.each([0, -1, 101, 1.5, Number.NaN])(
    "refuses limit %s before calling IPC (no rounding)",
    async (limit) => {
      await expect(
        listCodexStateHistory({ ...request, limit }),
      ).rejects.toBeInstanceOf(RangeError);
      expect(invokeMock).not.toHaveBeenCalled();
    },
  );

  it("passes the other arguments through unchecked, since the IPC contract validates them", async () => {
    invokeMock.mockResolvedValue({ items: [], nextCursor: null });
    const longCursor = "x".repeat(5000);

    await listCodexStateHistory({
      ...request,
      entryId: "",
      cursor: longCursor,
    });

    expect(invokeMock).toHaveBeenCalledWith(
      CODEX_STATE_HISTORY_LIST_COMMAND,
      expect.objectContaining({ entryId: "", cursor: longCursor }),
    );
  });

  it.each([1, 100])("accepts the range edge limit %s", async (limit) => {
    invokeMock.mockResolvedValue({ items: [], nextCursor: null });

    await listCodexStateHistory({ ...request, limit });

    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("returns an empty page as a success", async () => {
    invokeMock.mockResolvedValue({ items: [], nextCursor: null });

    await expect(listCodexStateHistory(request)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it("passes a continuation cursor through without reading it", async () => {
    invokeMock.mockResolvedValue({ items: [changeWire], nextCursor: "opaque" });

    const page = await listCodexStateHistory({ ...request, cursor: "prev" });

    expect(invokeMock).toHaveBeenCalledWith(
      CODEX_STATE_HISTORY_LIST_COMMAND,
      expect.objectContaining({ cursor: "prev" }),
    );
    expect(page.nextCursor).toBe("opaque");
    expect(page.items).toEqual([
      {
        kind: "change",
        changeId: "change:1",
        version: 2,
        deleted: false,
        facetKey: "role.current",
        sceneId: "scene-1",
        startUtf16: 0,
        placement: { kind: "inReadingOrder", rank: 3 },
        before: { kind: "unknown" },
        after: { kind: "text", text: "新しい値" },
      },
    ]);
  });

  it("keeps an unreadable row as its id only", async () => {
    invokeMock.mockResolvedValue({
      items: [{ kind: "unreadable", changeId: "change:9" }],
      nextCursor: null,
    });

    const page = await listCodexStateHistory(request);

    expect(page.items).toEqual([{ kind: "unreadable", changeId: "change:9" }]);
  });

  it.each([
    ["a null response", null],
    ["items that is not an array", { items: "x", nextCursor: null }],
    ["a non-string cursor", { items: [], nextCursor: 3 }],
    [
      "an unknown row kind",
      { items: [{ kind: "bogus", changeId: "c" }], nextCursor: null },
    ],
    [
      "a change missing its version",
      {
        items: [{ ...changeWire, version: undefined }],
        nextCursor: null,
      },
    ],
    [
      "an unknown placement",
      {
        items: [{ ...changeWire, placement: { kind: "somewhere" } }],
        nextCursor: null,
      },
    ],
    [
      "an unknown state value",
      { items: [{ ...changeWire, after: { kind: "blob" } }], nextCursor: null },
    ],
  ])("rejects a response with %s", async (_name, raw) => {
    invokeMock.mockResolvedValue(raw);

    await expect(listCodexStateHistory(request)).rejects.toThrow(
      "unexpected response shape",
    );
  });
});

describe("codexStateHistoryFailureReason", () => {
  it.each(["EntryNotFound", "InvalidCursor", "StaleCursor", "Unavailable"])(
    "keeps the reason %s when the message is exactly that",
    (reason) => {
      expect(codexStateHistoryFailureReason(new Error(reason))).toBe(reason);
    },
  );

  it("does not match a reason by substring", () => {
    expect(
      codexStateHistoryFailureReason(new Error("EntryNotFound: detail")),
    ).toBe("Unavailable");
  });

  it("maps an unknown reason such as InvalidArgument to Unavailable", () => {
    expect(codexStateHistoryFailureReason(new Error("InvalidArgument"))).toBe(
      "Unavailable",
    );
  });

  it("maps a value that is neither an error nor a string to Unavailable", () => {
    expect(codexStateHistoryFailureReason(undefined)).toBe("Unavailable");
    expect(codexStateHistoryFailureReason({ message: "EntryNotFound" })).toBe(
      "Unavailable",
    );
  });
});
