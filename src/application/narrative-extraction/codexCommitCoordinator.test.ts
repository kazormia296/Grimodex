import { beforeEach, describe, expect, it, vi } from "vitest";

const prepareMock = vi.hoisted(() => vi.fn());
const applyMock = vi.hoisted(() => vi.fn());
const statusMock = vi.hoisted(() => vi.fn());
const undoMock = vi.hoisted(() => vi.fn());
const redoMock = vi.hoisted(() => vi.fn());
const scheduleMock = vi.hoisted(() => vi.fn());

vi.mock("./nativeApi", () => ({
  narrativeExtractionPrepareCommit: prepareMock,
  narrativeExtractionApplyCommit: applyMock,
  narrativeExtractionGetCommitStatus: statusMock,
  narrativeExtractionUndoCommit: undoMock,
  narrativeExtractionRedoCommit: redoMock,
}));

vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfill: scheduleMock,
}));

vi.mock("./commitCoordinator", () => ({
  computePlanDigest: vi.fn(async () => "digest-fixed"),
}));

import {
  applyCodexCommit,
  CodexCommitScopeChangedError,
  prepareAndApplyCodexCommit,
  redoCodexCommit,
  undoCodexCommit,
} from "./codexCommitCoordinator";

const baseInput = {
  projectId: "p1",
  runId: "run-1",
  proposalSetId: "set-1",
  requestId: "req-1",
  sessionId: "sess-1",
  operations: [
    {
      operation: {
        kind: "codex.entry.create" as const,
        payload: {
          entryId: "entry-1",
          typeSlug: "character",
          name: "ライカ",
          summary: null,
          aliases: [] as const,
          parentId: null,
          content: '{"type":"doc","content":[]}' as const,
          narrativeEntityId: "ne-1",
        },
      },
      proposalId: "prop-1",
      revisionId: "rev-1",
    },
  ],
};

describe("prepareAndApplyCodexCommit status-first retry", () => {
  beforeEach(() => {
    prepareMock.mockReset();
    applyMock.mockReset();
    statusMock.mockReset();
    scheduleMock.mockReset();
  });

  it("returns stored receipt without prepare when request already applied", async () => {
    const receipt = {
      commitId: "commit-1",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "applied",
      created: [{ entityId: "entry-1" }],
    };
    statusMock.mockResolvedValue({
      found: true,
      commitId: "commit-1",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "applied",
      receipt,
    });

    const result = await prepareAndApplyCodexCommit(baseInput);

    expect(prepareMock).not.toHaveBeenCalled();
    expect(applyMock).not.toHaveBeenCalled();
    expect(result.applied.idempotentReplay).toBe(true);
    expect(result.applied.commitId).toBe("commit-1");
    expect(result.status.found).toBe(true);
    expect(scheduleMock).toHaveBeenCalledExactlyOnceWith("p1");
  });

  it("runs prepare→apply when status is not found", async () => {
    statusMock.mockResolvedValueOnce({ found: false }).mockResolvedValueOnce({
      found: true,
      status: "applied",
      commitId: "commit-2",
      requestId: "req-1",
      planDigest: "digest-fixed",
    });
    prepareMock.mockResolvedValue({
      ok: true,
      preparedCommitId: "prepared-2",
      requestId: "req-1",
      planDigest: "digest-fixed",
      operationCount: 1,
    });
    applyMock.mockResolvedValue({
      commitId: "commit-2",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "applied",
    });

    const result = await prepareAndApplyCodexCommit(baseInput);

    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(prepareMock).toHaveBeenCalledWith({
      projectId: "p1",
      runId: "run-1",
      proposalSetId: "set-1",
      requestId: "req-1",
      planDigest: "digest-fixed",
      sessionId: "sess-1",
      surface: undefined,
      operations: [
        {
          kind: "codex.entry.create",
          payload: baseInput.operations[0].operation.payload,
          proposalId: "prop-1",
          revisionId: "rev-1",
        },
      ],
      applications: [{ proposalId: "prop-1", revisionId: "rev-1" }],
      expectedTailOrdinal: null,
      entityBindings: [],
    });
    expect(applyMock).toHaveBeenCalledWith({
      projectId: "p1",
      preparedCommitId: "prepared-2",
      requestId: "req-1",
      sessionId: "sess-1",
      expectedVersion: undefined,
    });
    expect(result.applied.commitId).toBe("commit-2");
  });

  it("applies an existing prepared commit without preparing again", async () => {
    statusMock.mockResolvedValueOnce({
      found: true,
      commitId: "prepared-existing",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "prepared",
      version: 0,
    });
    applyMock.mockResolvedValue({
      commitId: "prepared-existing",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "applied",
    });
    statusMock.mockResolvedValueOnce({
      found: true,
      commitId: "prepared-existing",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "applied",
    });

    await prepareAndApplyCodexCommit(baseInput);

    expect(prepareMock).not.toHaveBeenCalled();
    expect(applyMock).toHaveBeenCalledWith({
      projectId: "p1",
      preparedCommitId: "prepared-existing",
      requestId: "req-1",
      sessionId: "sess-1",
      expectedVersion: 0,
    });
  });

  it("accepts the prepare result when applying a Codex commit", async () => {
    applyMock.mockResolvedValue({
      commitId: "commit-3",
      requestId: "req-1",
      planDigest: "digest-fixed",
      status: "applied",
    });

    await applyCodexCommit(baseInput, {
      preparedCommitId: "prepared-3",
      version: 2,
    });

    expect(applyMock).toHaveBeenCalledWith({
      projectId: "p1",
      preparedCommitId: "prepared-3",
      requestId: "req-1",
      sessionId: "sess-1",
      expectedVersion: 2,
    });
  });

  it("rejects when prior commit failed for the same requestId", async () => {
    statusMock.mockResolvedValue({
      found: true,
      status: "failed",
      errorMessage: "NEX_CODEX_SELF_RELATION",
      planDigest: "digest-fixed",
    });

    await expect(prepareAndApplyCodexCommit(baseInput)).rejects.toThrow(
      /NEX_CODEX_SELF_RELATION/,
    );
    expect(prepareMock).not.toHaveBeenCalled();
  });
});

describe("prepareAndApplyCodexCommit: 送る直前の照合", () => {
  let current = true;
  const isCurrent = () => current;
  const run = () => prepareAndApplyCodexCommit(baseInput, { isCurrent });

  beforeEach(() => {
    current = true;
    prepareMock.mockReset().mockResolvedValue({
      ok: true,
      preparedCommitId: "commit-1",
      requestId: "req-1",
      planDigest: "digest-fixed",
      operationCount: 1,
      version: 1,
    });
    applyMock.mockReset().mockResolvedValue({ commitId: "commit-1" });
    statusMock.mockReset().mockResolvedValue({ found: false });
  });

  it("状態を読む間に変わったら、prepare も apply も送らない", async () => {
    statusMock.mockImplementationOnce(async () => {
      current = false;
      return { found: false };
    });
    await expect(run()).rejects.toBeInstanceOf(CodexCommitScopeChangedError);
    expect(prepareMock).not.toHaveBeenCalled();
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("prepare の間に変わったら、apply を送らない", async () => {
    prepareMock.mockImplementationOnce(async () => {
      current = false;
      return { ok: true, preparedCommitId: "commit-1", version: 1 };
    });
    await expect(run()).rejects.toBeInstanceOf(CodexCommitScopeChangedError);
    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("prepare 済みの再開でも、変わっていれば apply を送らない", async () => {
    statusMock.mockImplementationOnce(async () => {
      current = false;
      return {
        found: true,
        commitId: "commit-1",
        planDigest: "digest-fixed",
        status: "prepared",
        version: 1,
      };
    });
    await expect(run()).rejects.toBeInstanceOf(CodexCommitScopeChangedError);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("変わらなければ、prepare と apply を 1 回ずつ送る", async () => {
    await run();
    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
  });
});

describe("確定の後の言及の補い", () => {
  const prepared = { preparedCommitId: "prepared-1", version: 1 };
  const replay = {
    projectId: "p1",
    sessionId: "sess-1",
    commitId: "commit-1",
    requestId: "req-2",
  };
  const routes = [
    ["確定", applyMock, () => applyCodexCommit(baseInput, prepared)],
    ["取り消し", undoMock, () => undoCodexCommit(replay)],
    ["やり直し", redoMock, () => redoCodexCommit(replay)],
  ] as const;

  beforeEach(() => {
    for (const [, native] of routes) native.mockReset();
    scheduleMock.mockReset();
  });

  it.each(routes)("%s が書けた後に予約する", async (_, native, run) => {
    native.mockImplementation(async () => {
      expect(scheduleMock).not.toHaveBeenCalled();
      return { commitId: "commit-1" };
    });
    await expect(run()).resolves.toEqual({ commitId: "commit-1" });
    expect(scheduleMock).toHaveBeenCalledExactlyOnceWith("p1");
  });

  it.each(routes)("%s が失敗したら予約しない", async (_, native, run) => {
    native.mockRejectedValue(new Error("conflict"));
    await expect(run()).rejects.toThrow("conflict");
    expect(scheduleMock).not.toHaveBeenCalled();
  });
});
