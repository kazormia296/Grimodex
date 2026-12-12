import { expect, it } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import { buildAgentRunAdoptBatch } from "./agentRunAdoptBatch.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import {
  buildAgentRunCutCheckpoint,
  buildInitialAgentRunCheckpoint,
  type AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import {
  buildAdoptedBatchCheckpoint,
  markAdoptedCheckpointAwaiting,
} from "./agentRunResumeAdopted.js";
import { assembleBatchResume } from "./agentRunResumeAssemble.js";
import { toBatchFixedTexts } from "./agentRunResumeFixedTexts.js";

type AssembleInput = Parameters<typeof assembleBatchResume>[1];
type AssembleDeps = Parameters<typeof assembleBatchResume>[0];
type Result = AgentRunCheckpointV1["conversation"][number]["results"][number];

const fixedTexts = toBatchFixedTexts({
  alreadyExecuted: "実行済み",
  executionFailed: "失敗",
  rejected: "却下",
  notExecuted: "未実行",
  staleResult: AGENT_RUN_FIXED_TEXT_LOCALES.ja.staleResult,
});

const exposure = (entryId: string) => ({
  entryId,
  entryVersion: 1,
  appliedPhases: [],
  released: false,
});
const basis = (sourceId: string) => ({
  sourceKind: "codex_entry" as const,
  sourceId,
  version: "1",
});
const saved = (toolUseId: string) => ({
  toolUseId,
  content: `${toolUseId} の本文`,
  isError: false,
  summary: `${toolUseId} の要約`,
  tokensUsed: 4,
});
const codexResult = (toolUseId: string, sourceId: string): Result => ({
  ...saved(toolUseId),
  content: JSON.stringify({
    id: sourceId,
    body: toolUseId,
    children: [],
    details: [],
  }),
  exposure: [exposure(sourceId)],
  basis: [basis(sourceId)],
});
const fixed = (toolUseId: string, summary: string, isError = true) => ({
  toolUseId,
  content: isError ? `Error: ${summary}` : summary,
  isError,
  summary,
  tokensUsed: 0,
});

function fixture() {
  const createdAt = "2026-12-04T00:00:00.000Z";
  const { checkpoint } = buildInitialAgentRunCheckpoint({
    userMessageId: "user",
    userMessage: "依頼",
    assistantMessageId: "assistant",
    w0: {
      userCreatedAt: createdAt,
      assistantCreatedAt: createdAt,
      turn: {
        activeSceneId: "scene",
        effectiveSceneId: "scene",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        commandInstruction: null,
      },
      limits: { tokenBudget: 1000, maxToolCalls: 12, maxUserQuestions: 3 },
    },
  })!;
  const { content: _content, ...search } = saved("search");
  const cases: {
    id: string;
    name: string;
    history?: true;
    before?: Result;
    after?: Result;
    interaction?: "approved" | "rejected" | "pending";
  }[] = [
    {
      id: "historical",
      name: "get_codex_entry",
      history: true,
      before: codexResult("historical", "changed"),
      after: {
        ...fixed("historical", fixedTexts.stripped),
        exposure: [exposure("changed")],
      },
    },
    {
      id: "kept",
      name: "get_codex_entry",
      before: codexResult("kept", "current"),
      after: codexResult("kept", "current"),
    },
    {
      id: "search",
      name: "search_events",
      before: { ...search, contentOmitted: true },
    },
    {
      id: "stale",
      name: "get_codex_entry",
      before: codexResult("stale", "changed"),
    },
    {
      id: "rejected",
      name: "update_foreshadow",
      interaction: "rejected",
      after: fixed("rejected", fixedTexts.fixed_rejected),
    },
    {
      id: "executed",
      name: "update_foreshadow",
      interaction: "approved",
      before: saved("executed"),
      after: fixed("executed", fixedTexts.fixed_executed, false),
    },
    {
      id: "card",
      name: "update_foreshadow",
      interaction: "pending",
      before: saved("card"),
    },
    { id: "ask", name: "ask_user" },
  ];
  const ledger = cases.map(
    ({ id, name, history, interaction }): AgentRunLedgerEntry => ({
      executionId: history ? "earlier" : "latest",
      toolCallId: id,
      name,
      chatMessageId: "assistant",
      model: "fixture",
      canonicalArgs:
        name === "get_codex_entry"
          ? { id: id === "kept" ? "current" : "changed" }
          : {},
      argsDigest: "digest",
      mainOwnedProvenanceId: "",
      capabilityState: interaction === "approved" ? "consumed" : "not_issued",
      executionState: interaction === "approved" ? "committed" : "pending",
    }),
  );
  const groups = [
    cases.filter(({ history }) => history),
    cases.filter(({ history }) => !history),
  ];
  const input: AssembleInput = {
    projectId: "project",
    ledger,
    fixedTexts,
    maxBytes: 40_000,
    checkpoint: {
      ...checkpoint,
      phase: "approval",
      counters: { ...checkpoint.counters, totalCalls: 1, totalTokens: 4 },
      injection: { items: [exposure("current")], unrecorded: false },
      conversation: groups.map((rows, index) => ({
        executionId: index === 0 ? "earlier" : "latest",
        text: "応答",
        thinkingBlocks: [],
        toolUseIds: rows.map(({ id }) => id),
        results: rows
          .flatMap(({ before }) => (before ? [before] : []))
          .reverse(),
      })),
    },
  };
  const deps: AssembleDeps = {
    readCurrent: async () => ({
      kind: "ok",
      now: {
        entries: ["current", "changed"].map((id, index) => ({
          id,
          version: index + 1,
          contextMode: "always",
          content: "設定資料",
          summary: null,
        })),
        phases: [],
        resolutionMode: { kind: "resolved", mode: "reading" },
        sceneTimeIndex: {
          ...buildSceneTimeIndex([]),
          readingOrder: new Map([["scene", 0]]),
          liveSceneCount: 1,
        },
      },
      current: new Map([
        ["codex_entry:current", "1"],
        ["codex_entry:changed", "2"],
      ]),
    }),
    readInteractionStates: async () => (id) =>
      cases.find((row) => row.id === id)?.interaction ?? "none",
  };
  return {
    input,
    deps,
    expected: groups.map((rows) =>
      rows.flatMap(({ after }) => (after ? [after] : [])),
    ),
  };
}

async function batchFixture() {
  const f = fixture();
  const folded = await assembleBatchResume(f.deps, f.input);
  if (folded.kind !== "ok") throw new Error(folded.reason);
  return { ...f, batch: folded.batch };
}

it("fold の順で結果を採用し、露出と入力を保つ", async () => {
  const { input, batch, expected, deps } = await batchFixture();
  const { checkpoint } = input;
  const before = structuredClone({ checkpoint, batch });
  const candidate = buildAdoptedBatchCheckpoint(checkpoint, batch)!;
  const adopted = markAdoptedCheckpointAwaiting(candidate, 4);

  expect({ checkpoint, batch }).toEqual(before);
  expect(adopted).toEqual({
    ...checkpoint,
    conversation: checkpoint.conversation.map((response, index) => ({
      ...response,
      results: expected[index],
    })),
    injection: {
      items: checkpoint.injection!.items,
      unrecorded: false,
      awaiting: 4,
    },
    phase: "batch",
    question: null,
  });
  expect(adopted.conversation[1].results[0]).toBe(
    checkpoint.conversation[1].results.find(
      ({ toolUseId }) => toolUseId === "kept",
    ),
  );
  expect(adopted.conversation[0].results[0]).not.toHaveProperty("basis");
  expect(adopted.conversation[0].results[0]).not.toHaveProperty(
    "contentOmitted",
  );

  const reread = await assembleBatchResume(deps, {
    ...input,
    checkpoint: candidate,
  });
  if (reread.kind !== "ok") throw new Error(reread.reason);
  expect(reread.batch).toEqual(batch);
});

it("再実行・出し直しの結果を順に記録し、画面と同じ計数を受理する", async () => {
  const { input, batch } = await batchFixture();
  const adopted = buildAdoptedBatchCheckpoint(input.checkpoint, batch)!;
  const cutBatch = buildAgentRunAdoptBatch(adopted, input.ledger);
  // Electron の NodeNext 解決から renderer モジュールを外し、Vitest で解決する。
  const rendererModule = "../../src/features/chat/agent/agentLoopResume.ts";
  const { rebuildAgentLoopResume } = await import(rendererModule);
  const { resume } = rebuildAgentLoopResume({
    ...batch,
    currentLimits: batch.savedLimits,
    callLimitMessage: "",
    tokenBudgetMessage: "",
  });
  const counters = {
    ...batch.counters,
    totalCalls: resume.totalCalls,
    userQuestionCalls: resume.userQuestionCalls,
    totalTokens: resume.totalTokens,
  };
  expect([...resume.batch.done.keys()]).toEqual([
    "kept",
    "rejected",
    "executed",
  ]);
  let checkpoint = adopted;
  const remaining = batch.turns[1].toolUses.filter(
    ({ id }) => !resume.batch.done.has(id),
  );
  expect(remaining.map(({ id }) => id)).toEqual([
    "search",
    "stale",
    "card",
    "ask",
  ]);
  for (const { id, name } of remaining) {
    const result = saved(id);
    const next = buildAgentRunCutCheckpoint(checkpoint, cutBatch, {
      kind: "tool_result",
      ...result,
    });
    if (!next || typeof next === "string")
      throw new Error("試験の結果を保存できません");
    expect(next.checkpoint.conversation[1].results.at(-1)?.toolUseId).toBe(id);
    checkpoint = next.checkpoint;
    if (name === "ask_user") counters.userQuestionCalls++;
    else counters.totalCalls++;
    counters.totalTokens += result.tokensUsed;
  }

  expect(
    buildAgentRunCutCheckpoint(checkpoint, cutBatch, {
      kind: "counters",
      counters,
    }),
  ).toMatchObject({
    checkpoint: {
      phase: "awaiting_response",
      counters: { ...counters, totalCalls: 7, userQuestionCalls: 1 },
    },
  });
});

it.each(["injection_awaiting", "injection_missing"] as const)(
  "採用した checkpoint からの再開は %s で止まる",
  async (reason) => {
    const { input, batch, deps } = await batchFixture();
    if (reason === "injection_missing") delete input.checkpoint.injection;
    const candidate = buildAdoptedBatchCheckpoint(input.checkpoint, batch)!;
    const adopted = markAdoptedCheckpointAwaiting(candidate, 4);
    if (reason === "injection_missing")
      expect(adopted).not.toHaveProperty("injection");
    expect(judgeBatchResumeRecords(adopted, input.ledger)).toEqual({
      ok: false,
      reason,
    });
    await expect(
      assembleBatchResume(deps, { ...input, checkpoint: adopted }),
    ).resolves.toEqual({
      kind: "stop",
      reason: reason === "injection_missing" ? "records_incomplete" : reason,
      markHidden: false,
    });
  },
);

it("到着待ちの印を立てても未記録の申告を維持する", async () => {
  const { input, batch } = await batchFixture();
  const candidate = buildAdoptedBatchCheckpoint(input.checkpoint, batch)!;
  const checkpoint = {
    ...candidate,
    injection: { items: [], unrecorded: true },
  };
  const adopted = markAdoptedCheckpointAwaiting(checkpoint, 4);
  expect(adopted.injection).toStrictEqual({
    items: [],
    unrecorded: true,
    awaiting: 4,
  });
  expect(checkpoint.injection).toStrictEqual({ items: [], unrecorded: true });
});

it("固定結果だけで最後の応答が埋まると保存計数の下限で再開が止まる", async () => {
  const { input, deps } = fixture();
  const last = input.checkpoint.conversation[1];
  last.toolUseIds = ["rejected", "executed"];
  last.results = last.results.filter(
    ({ toolUseId }) => toolUseId === "executed",
  );
  input.ledger = input.ledger.filter(
    ({ executionId, toolCallId }) =>
      executionId === "earlier" || last.toolUseIds.includes(toolCallId),
  );
  const folded = await assembleBatchResume(deps, input);
  if (folded.kind !== "ok") throw new Error(folded.reason);
  const adopted = buildAdoptedBatchCheckpoint(input.checkpoint, folded.batch)!;
  expect(judgeBatchResumeRecords(adopted, input.ledger)).toEqual({
    ok: false,
    reason: "counter_below_lower_bound",
  });
  await expect(
    assembleBatchResume(deps, {
      ...input,
      checkpoint: {
        ...adopted,
        injection: { ...adopted.injection!, unrecorded: false },
      },
    }),
  ).resolves.toEqual({
    kind: "stop",
    reason: "records_incomplete",
    markHidden: false,
  });
});

it("応答の件数・ID・順番の不一致を拒む", async () => {
  const {
    input: { checkpoint },
    batch,
  } = await batchFixture();
  const [first, last] = batch.turns;
  for (const turns of [
    [first],
    [first, { ...last, executionId: "other" }],
    [last, first],
  ]) {
    expect(
      buildAdoptedBatchCheckpoint(checkpoint, { ...batch, turns }),
    ).toBeUndefined();
  }
});

it("UTF-8 の上限を超えるときは basis や露出を残したまま拒む", async () => {
  const {
    input: { checkpoint },
    batch,
  } = await batchFixture();
  const cap = deriveCheckpointByteCap(checkpoint.limits.tokenBudget);
  const adopted = buildAdoptedBatchCheckpoint(checkpoint, batch)!;
  const kept = checkpoint.conversation[1].results.find(
    ({ toolUseId }) => toolUseId === "kept",
  )!;
  const padding = cap - Buffer.byteLength(JSON.stringify(adopted));
  kept.basis = [basis("current" + "x".repeat(padding))];
  expect(
    Buffer.byteLength(
      JSON.stringify(buildAdoptedBatchCheckpoint(checkpoint, batch)),
    ),
  ).toBe(cap);
  kept.basis = [basis("current" + "x".repeat(padding - 1) + "あ")];
  expect(buildAdoptedBatchCheckpoint(checkpoint, batch)).toBeUndefined();
});
