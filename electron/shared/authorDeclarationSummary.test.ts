import { describe, expect, it, vi } from "vitest";
import { dispatchInvoke, type NapiBackendLike } from "./ipcContract.js";

const command = "author_declaration_summary";
const projectId = "private-project-827";
const sample = "private-title-782 private-note-453";
const value = {
  notHandMade: 1,
  undeterminable: 2,
  notCounted: 3,
  fieldsUndeterminable: 4,
  matchedConfirmed: 5,
  matchedNotConfirmed: 6,
  textSame: 1,
  titleOnlyDiffers: 2,
  noteOnlyDiffers: 3,
  titleAndNoteDiffer: 4,
  textNotComparable: 1,
  titleCompared: 8,
  noteCompared: 9,
  candidatePending: 7,
  notComparable: 21,
  notComparableByReason: {
    sceneNotInScope: 1,
    runNotCompleted: 2,
    sceneNotInSnapshot: 3,
    bodyVersionMismatch: 4,
    unknown: 5,
    noBoundScene: 6,
  },
  declarationOnly: 8,
};

function invoke(
  backend: Pick<NapiBackendLike, "authorDeclarationSummary"> | null,
  args: Record<string, unknown> = { projectId },
) {
  return dispatchInvoke(command, args, {
    backend: backend as NapiBackendLike | null,
    shell: {},
  });
}

function failure(response: unknown, error: string, unavailable = false) {
  const errorInfo = {
    code: "IPC_BACKEND_UNAVAILABLE",
    outcome: "failed",
    retryable: false,
    message: error,
  };
  expect(response).toStrictEqual({
    ok: false,
    error,
    ...(unavailable ? { errorInfo } : {}),
  });
  for (const word of [projectId, ...sample.split(" ")]) {
    expect(JSON.stringify(response)).not.toContain(word);
  }
}

describe(command, () => {
  it("passes only the project id and returns exactly the counts", async () => {
    const authorDeclarationSummary = vi.fn(async () => JSON.stringify(value));
    const result = await invoke(
      { authorDeclarationSummary },
      { projectId, sample },
    );
    expect(result).toStrictEqual({ ok: true, value });
    for (const word of [projectId, ...sample.split(" ")]) {
      expect(JSON.stringify(result)).not.toContain(word);
    }
    expect(authorDeclarationSummary.mock.calls).toEqual([[projectId]]);
  });

  it.each([
    [{}, "a string"],
    [{ projectId: [projectId] }, "a string"],
    [{ projectId: ` ${projectId}` }, "a valid state id"],
  ] as const)("rejects invalid input %j", async (args, reason) => {
    const authorDeclarationSummary = vi.fn();
    failure(
      await invoke({ authorDeclarationSummary }, args),
      `invalid args \`projectId\` for command \`${command}\`: expected ${reason}`,
    );
    expect(authorDeclarationSummary).not.toHaveBeenCalled();
  });

  it("preserves backend and method availability errors", async () => {
    failure(await invoke(null), `IPC_BACKEND_UNAVAILABLE: ${command}`, true);
    failure(
      await invoke({}),
      "IPC_BACKEND_UNAVAILABLE: native method authorDeclarationSummary",
      true,
    );
  });

  it.each(["native", "database", "revision"])(
    "hides %s errors",
    async (kind) => {
      failure(
        await invoke({
          authorDeclarationSummary: async () => {
            throw new Error(`${kind} ${projectId} ${sample}`);
          },
        }),
        "AUTHOR_DECLARATION_SUMMARY_FAILED",
      );
    },
  );

  it.each([
    "{",
    "null",
    "[]",
    "{}",
    ...[
      { ...value, textSame: 2 },
      { ...value, titleCompared: 5 },
      { ...value, noteCompared: 6 },
      { ...value, titleCompared: 11 },
      { ...value, noteCompared: 11 },
      { ...value, declarationOnly: undefined, declarationOnlyX: 8 },
      { ...value, noteCompared: undefined, noteComparedX: 9 },
      {
        ...value,
        textSame: 7,
        titleOnlyDiffers: 0,
        titleAndNoteDiffer: 0,
        titleCompared: undefined,
      },
      { ...value, titleCompared: "8" },
      { ...value, titleCompared: -1 },
      { ...value, titleCompared: 8.5 },
      { ...value, extra: 1 },
      { ...value, extra: sample },
      { ...value, matchedConfirmed: undefined },
      { ...value, notHandMade: "1" },
      { ...value, notHandMade: -1 },
      { ...value, notHandMade: 1.5 },
      { ...value, notComparableByReason: [] },
      {
        ...value,
        notComparableByReason: { ...value.notComparableByReason, extra: 1 },
      },
      {
        ...value,
        notComparableByReason: {
          ...value.notComparableByReason,
          unknown: undefined,
        },
      },
      {
        ...value,
        notComparableByReason: {
          ...value.notComparableByReason,
          unknown: projectId,
        },
      },
    ].map((item) => JSON.stringify(item)),
  ])("rejects malformed wire result %#", async (wire) => {
    failure(
      await invoke({ authorDeclarationSummary: async () => wire }),
      "AUTHOR_DECLARATION_SUMMARY_FAILED",
    );
  });
});
