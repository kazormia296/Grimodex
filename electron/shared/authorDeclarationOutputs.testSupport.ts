import { expect } from "vitest";
import {
  dispatchInvoke,
  type Envelope,
  type NapiBackendLike,
  type ShellCommandHandlers,
} from "./ipcContract.js";

const COMMAND = "author_declaration_summary";
const FAILURE = { ok: false, error: "AUTHOR_DECLARATION_SUMMARY_FAILED" };
export const SUMMARY_SAMPLE = {
  notHandMade: 7340101,
  undeterminable: 7340203,
  notCounted: 7340309,
  fieldsUndeterminable: 7340411,
  matchedConfirmed: 7340513,
  matchedNotConfirmed: 7340617,
  textSame: 2936101,
  titleOnlyDiffers: 2936203,
  noteOnlyDiffers: 2936309,
  titleAndNoteDiffer: 2936411,
  textNotComparable: 2936106,
  titleCompared: 8808614,
  noteCompared: 8808720,
  candidatePending: 7340719,
  notComparable: 7340821,
  notComparableByReason: {
    sceneNotInScope: 7340927,
    runNotCompleted: 7341029,
    sceneNotInSnapshot: 7341131,
    bodyVersionMismatch: 7341233,
    unknown: 7341337,
    noBoundScene: 7341439,
  },
  declarationOnly: 7341541,
};
const { notComparableByReason, ...totals } = SUMMARY_SAMPLE;
export const COUNTS = [
  ...Object.values(totals),
  ...Object.values(notComparableByReason),
];
// unknown は一般の語なので親の notComparableByReason で調べる。
const WORDS = [
  COMMAND,
  "authorDeclarationSummary",
  FAILURE.error,
  ...Object.keys(SUMMARY_SAMPLE),
  ...Object.keys(notComparableByReason).filter((key) => key !== "unknown"),
];
const textKeys = [
  "textSame",
  "titleOnlyDiffers",
  "noteOnlyDiffers",
  "titleAndNoteDiffer",
  "textNotComparable",
  "titleCompared",
  "noteCompared",
];
const marker = "private-marker-";
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/giu;

export function summaryTraces(
  text: string,
  counts: readonly number[],
): string[] {
  // HTTP や JSONL の中でも、鍵と数値を残したまま JSON のエスケープを解く。
  const decoded = text.replace(/\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/gu, (escape) =>
    JSON.parse(`"${escape}"`),
  );
  const both = `${text}\n${decoded}`;
  const withoutIds = both.replace(UUID, "");
  return [
    ...WORDS.filter((word) => both.includes(word)),
    ...(both.includes(marker) ? ["work text"] : []),
    ...counts
      .filter((count) =>
        new RegExp(
          `(?<![0-9A-Za-z])(?:${count}|${count.toLocaleString("en-US")})(?![0-9A-Za-z])`,
          "u",
        ).test(withoutIds),
      )
      .map(String),
  ];
}

export async function exerciseSummary(
  projectId: string,
  {
    backend = {} as NapiBackendLike,
    shell = {},
  }: { backend?: NapiBackendLike; shell?: ShellCommandHandlers } = {},
) {
  const invoke = (authorDeclarationSummary: () => Promise<string>) => {
    backend.authorDeclarationSummary = authorDeclarationSummary;
    return dispatchInvoke(COMMAND, { projectId }, { backend, shell });
  };
  expect(summaryTraces(textKeys.join(" "), [])).toEqual(textKeys);
  expect(summaryTraces(`${marker}sample-note`, [])).toEqual(["work text"]);
  const success = await invoke(async () => JSON.stringify(SUMMARY_SAMPLE));
  expect(success).toEqual({ ok: true, value: SUMMARY_SAMPLE });
  expect(summaryTraces(JSON.stringify(success), COUNTS)).toEqual(
    expect.arrayContaining(["undeterminable", ...COUNTS.map(String)]),
  );
  expect(
    await invoke(async () => {
      throw new Error(`${projectId} Output project ${marker}sample-note`);
    }),
  ).toStrictEqual(FAILURE);
}

export async function exerciseNativeSummary(
  invoke: (command: string, args: { projectId: string }) => Promise<Envelope>,
  projectId: string,
  setAvailable: (available: boolean) => void | Promise<void>,
) {
  const read = () => invoke(COMMAND, { projectId });
  const success = await read();
  expect(success).toMatchObject({ ok: true, value: { undeterminable: 1543 } });
  expect(summaryTraces(JSON.stringify(success), [1543])).toEqual(
    expect.arrayContaining(["undeterminable", "1543"]),
  );
  // 切替の書込みが終わってから読む（書込みが非同期でも、読みとの順序を保つ）。
  await setAvailable(false);
  try {
    const response = await read();
    for (const word of [
      projectId,
      "Output project",
      "output-event-",
      "output-title-",
    ]) {
      expect(JSON.stringify(response)).not.toContain(word);
    }
    expect(response).toStrictEqual(FAILURE);
  } finally {
    await setAvailable(true);
  }
  expect(await read()).toStrictEqual(success);
}
