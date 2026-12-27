import { beforeEach, describe, expect, it, vi } from "vitest";

const promptState = vi.hoisted(() => ({
  calls: [] as unknown[],
  events: [] as string[],
}));
vi.mock("./narrativeAiTaskGuard", () => ({
  blockNarrativeAiTask: vi.fn(() => false),
}));
vi.mock(
  "@/features/plot-threads/extraction/plotReviewInput",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/plot-threads/extraction/plotReviewInput")
      >();
    return {
      ...actual,
      parsePlotReviewResponse: vi.fn(actual.parsePlotReviewResponse),
    };
  },
);
vi.mock("@/prompts", () => ({
  englishPromptsPending: vi.fn((language: string) => language === "en"),
  ensurePromptsForLanguage: vi.fn(async () => {
    // 読込が後から終わる形にする。await を落とすと、再判定が先に走って順が崩れる。
    await new Promise((resolve) => setTimeout(resolve, 0));
    promptState.events.push("ensure");
  }),
  getPromptCatalog: vi.fn((language: string) => ({
    plotThread: {
      buildPlotReviewExtractionPrompt: (
        params: Parameters<typeof buildPlotReviewExtractionPromptJa>[0],
      ) => {
        promptState.calls.push(params);
        promptState.events.push("prompt");
        return language === "en"
          ? buildPlotReviewExtractionPromptEn(params)
          : buildPlotReviewExtractionPromptJa(params);
      },
    },
  })),
}));

import { blockNarrativeAiTask } from "./narrativeAiTaskGuard";
import { ensurePromptsForLanguage } from "@/prompts";
import { buildPlotReviewExtractionPromptEn } from "@/prompts/en/plotThread";
import { buildPlotReviewExtractionPromptJa } from "@/prompts/ja/plotThread";
import {
  PLOT_REVIEW_PROMPT_VERSION,
  PLOT_REVIEW_RESPONSE_VERSION,
} from "@/prompts/reviewPromptVersions";
import { parsePlotReviewResponse } from "@/features/plot-threads/extraction/plotReviewInput";
import { capLimitsFor } from "../d4SendLimits";
import { isWholeJsonText } from "./d4ReplyClosure";
import {
  runPlotReviewExtractionCore,
  type PlotReviewInput,
} from "./plotReviewExtractionCore";

type Entry = PlotReviewInput["codexEntries"][number];

const scene = {
  sceneId: "scene-1",
  sourceRef: "S0001",
  title: "Scene",
  orderIndex: 1,
  bodyText: "body",
};
const candidate = {
  name: "Thread",
  description: "Description",
  centralConcern: "Concern",
  developments: [
    {
      advancement: "establishes",
      materiality: "major",
      centrality: "primary",
      explanation: "Evidence",
      citations: [{ sourceRef: "S0001", quote: "body" }],
    },
  ],
};
const input = (overrides: Partial<PlotReviewInput> = {}): PlotReviewInput => ({
  language: "ja",
  scenes: [scene],
  existingThreadNames: [],
  codexEntries: [],
  customInstruction: "",
  planDigest: "sha256:plan",
  counts: { droppedEntries: 2, detailsExcluded: 3 },
  unreadableMark: "[unreadable]",
  capsMaxOutputTokens: 128_000,
  ...overrides,
});
const entry = (overrides: Partial<Entry> = {}): Entry => ({
  id: "e1",
  name: "項目テスト名",
  summary: null,
  summaryUnreadable: false,
  content: "content",
  mode: "always",
  details: [],
  ...overrides,
});
const deps = (overrides: Record<string, unknown> = {}) => ({
  send: vi.fn(async () => ({
    ok: true as const,
    body: JSON.stringify({
      version: PLOT_REVIEW_RESPONSE_VERSION,
      candidates: [],
    }),
  })),
  recheck: vi.fn(async () => "sha256:plan" as const),
  workspace: {
    capture: vi.fn(() => ({ path: "/work", openRevision: 1 })),
    isCurrent: vi.fn(() => true),
  },
  ...overrides,
});
const replyWith = (rows: unknown[]) =>
  deps({
    send: vi.fn(async () => ({
      ok: true as const,
      body: JSON.stringify({
        version: PLOT_REVIEW_RESPONSE_VERSION,
        candidates: rows,
      }),
    })),
  });
const runReply = (rows: unknown[], overrides: Partial<PlotReviewInput> = {}) =>
  runPlotReviewExtractionCore(input(overrides), replyWith(rows) as never);
// 送信の口が受けた指示文だけを取り出す（口は一回の呼び出しで一回だけ送る）。
const sentInstructions = (send: unknown): string[] =>
  (send as { mock: { calls: [{ instruction: string }][] } }).mock.calls.map(
    ([request]) => request.instruction,
  );

describe("D4 plot review extraction prep", () => {
  beforeEach(() => {
    promptState.calls = [];
    promptState.events = [];
    vi.mocked(blockNarrativeAiTask).mockReturnValue(false);
    vi.mocked(blockNarrativeAiTask).mockClear();
    vi.mocked(ensurePromptsForLanguage).mockClear();
    vi.mocked(parsePlotReviewResponse).mockClear();
  });

  it("enforces caps and whole JSON closure", () => {
    expect(capLimitsFor(128_000)).toEqual({
      kind: "decided",
      maxCandidates: 20,
      outputCap: 96_000,
    });
    expect(capLimitsFor(64_000)).toEqual({
      kind: "decided",
      maxCandidates: 14,
      outputCap: 64_000,
    });
    for (const value of [null, undefined, 0, 1.5]) {
      expect(capLimitsFor(value)).toEqual({
        kind: "unknown",
        maxCandidates: 14,
        outputCap: undefined,
      });
    }
    for (const value of [63_999, 64_001, 80_000, 127_999]) {
      expect(capLimitsFor(value)).toEqual({ kind: "undecided" });
    }
    expect(isWholeJsonText('{"x":1}')).toBe(true);
    expect(isWholeJsonText('{"x":1} trailing')).toBe(false);
    expect(isWholeJsonText('{"x":')).toBe(false);
    expect(isWholeJsonText('```json {"x":1} ```')).toBe(false);
  });

  it("sends once and passes only the prompt fields, with the unreadable summary replaced by the mark", async () => {
    const d = deps();
    const result = await runPlotReviewExtractionCore(
      input({
        codexEntries: [entry({ summary: "SECRET", summaryUnreadable: true })],
      }),
      d as never,
    );
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send).toHaveBeenCalledWith(
      expect.objectContaining({ role: "plot_thread_propose" }),
    );
    expect(result).toMatchObject({
      ok: true,
      outcome: "no-candidates",
      counts: { droppedEntries: 2, detailsExcluded: 3 },
      maxCandidates: 20,
      atCandidateLimit: false,
    });
    // 組立の関数に渡った引数は、指示文の欄だけ（sceneId と mode は渡さない）。
    expect(promptState.calls).toEqual([
      {
        scenes: [
          {
            sourceRef: "S0001",
            title: "Scene",
            orderIndex: 1,
            bodyText: "body",
          },
        ],
        existingThreadNames: [],
        codexEntries: [
          {
            id: "e1",
            name: "項目テスト名",
            summary: "[unreadable]",
            content: "content",
            details: [],
          },
        ],
        customInstruction: "",
        responseVersion: PLOT_REVIEW_RESPONSE_VERSION,
        maxCandidates: 20,
      },
    ]);
    const [instruction] = sentInstructions(d.send);
    expect(instruction).toBeTruthy();
    expect(instruction).not.toContain("SECRET");
    expect(instruction).toContain("[unreadable]");
    // 陽性の対照：入っている項目の名前は指示文に現れる。
    expect(instruction).toContain("項目テスト名");
  });

  it("does not send for blocked, empty, undecided, or changed inputs", async () => {
    const d = deps();
    vi.mocked(blockNarrativeAiTask).mockReturnValue(true);
    expect(
      await runPlotReviewExtractionCore(input(), d as never),
    ).toMatchObject({ ok: false, reason: "blocked" });
    vi.mocked(blockNarrativeAiTask).mockReturnValue(false);
    expect(
      await runPlotReviewExtractionCore(input({ scenes: [] }), d as never),
    ).toMatchObject({ ok: false, reason: "no-scenes" });
    expect(
      await runPlotReviewExtractionCore(
        input({ capsMaxOutputTokens: 80_000 }),
        d as never,
      ),
    ).toMatchObject({ ok: false, reason: "undecided-band" });
    expect(
      await runPlotReviewExtractionCore(input(), {
        ...d,
        recheck: async () => "sha256:other",
      } as never),
    ).toMatchObject({ ok: false, reason: "changed" });
    expect(d.send).not.toHaveBeenCalled();
  });

  it("stops on unreadable replies, a malformed reply, and refused or failed sends without retrying", async () => {
    for (const body of [
      '{"version":"plot-review-response@1","candidates":[]} trailing',
      '{"version":"plot-review-response@1","candidates":[',
      '```json\n{"version":"plot-review-response@1","candidates":[]}\n```',
    ]) {
      const d = deps({
        send: vi.fn(async () => ({ ok: true as const, body })),
      });
      expect(
        await runPlotReviewExtractionCore(input(), d as never),
      ).toMatchObject({ ok: false, reason: "truncated" });
      expect(d.send).toHaveBeenCalledTimes(1);
    }
    // 閉じていない返事は parser を呼ばない。
    expect(parsePlotReviewResponse).not.toHaveBeenCalled();

    const malformed = deps({
      send: vi.fn(async () => ({
        ok: true as const,
        body: '{"version":"wrong","candidates":[]}',
      })),
    });
    expect(
      await runPlotReviewExtractionCore(input(), malformed as never),
    ).toMatchObject({
      ok: false,
      reason: "invalid-response",
      detail: "invalid-shape",
    });
    expect(parsePlotReviewResponse).toHaveBeenCalledTimes(1);

    const refused = deps({
      send: vi.fn(async () => ({
        ok: false as const,
        kind: "refused" as const,
      })),
    });
    expect(
      await runPlotReviewExtractionCore(input(), refused as never),
    ).toMatchObject({ ok: false, reason: "send-refused" });
    expect(refused.send).toHaveBeenCalledTimes(1);

    const failed = deps({
      send: vi.fn(async () => ({
        ok: false as const,
        kind: "failed" as const,
      })),
    });
    expect(
      await runPlotReviewExtractionCore(input(), failed as never),
    ).toMatchObject({ ok: false, reason: "send-failed" });
    expect(failed.send).toHaveBeenCalledTimes(1);
    // 送れなかった返事は parser に届かない（届いたのは形の違う返事の 1 回だけ）。
    expect(parsePlotReviewResponse).toHaveBeenCalledTimes(1);
  });

  it("does not send when workspace capture or recheck fails", async () => {
    const noWorkspace = deps({
      workspace: { capture: vi.fn(() => null), isCurrent: vi.fn(() => true) },
    });
    expect(
      await runPlotReviewExtractionCore(input(), noWorkspace as never),
    ).toMatchObject({ ok: false, reason: "no-workspace" });
    const failedRecheck = deps({
      recheck: vi.fn(async () => {
        throw new Error("recheck");
      }),
    });
    expect(
      await runPlotReviewExtractionCore(input(), failedRecheck as never),
    ).toMatchObject({ ok: false, reason: "recheck-failed" });
    expect(failedRecheck.send).not.toHaveBeenCalled();
  });

  it("reports changed when the workspace is no longer current and reuses the captured identity", async () => {
    const capture = vi.fn(() => ({ path: "/work", openRevision: 1 }));
    const isCurrent = vi.fn(() => false);
    const d = deps({ workspace: { capture, isCurrent } });
    expect(
      await runPlotReviewExtractionCore(input(), d as never),
    ).toMatchObject({ ok: false, reason: "changed" });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(isCurrent).toHaveBeenCalledWith({ path: "/work", openRevision: 1 });
    expect(d.send).not.toHaveBeenCalled();
  });

  it("checks the AI policy again right before sending and sends nothing when it has stopped during the recheck", async () => {
    const d = deps({
      recheck: vi.fn(async () => {
        vi.mocked(blockNarrativeAiTask).mockReturnValue(true);
        return "sha256:plan" as const;
      }),
    });
    expect(
      await runPlotReviewExtractionCore(input(), d as never),
    ).toMatchObject({ ok: false, reason: "blocked" });
    expect(d.send).not.toHaveBeenCalled();
    expect(blockNarrativeAiTask).toHaveBeenCalledTimes(2);
  });

  it("measures scene and entry limits before sending", async () => {
    const d = deps();
    expect(
      await runPlotReviewExtractionCore(
        input({
          scenes: Array.from({ length: 61 }, (_, i) => ({
            ...scene,
            sceneId: String(i),
          })),
        }),
        d as never,
      ),
    ).toMatchObject({
      ok: false,
      reason: "over-estimate",
      estimate: { scenes: 61 },
    });
    expect(
      await runPlotReviewExtractionCore(
        input({
          codexEntries: Array.from({ length: 21 }, (_, i) =>
            entry({ id: String(i), name: "n" }),
          ),
        }),
        d as never,
      ),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(d.send).not.toHaveBeenCalled();
  });

  it("stops at the total character boundary of 100,000 without sending past it", async () => {
    const d = deps();
    expect(
      await runPlotReviewExtractionCore(
        input({ scenes: [{ ...scene, bodyText: "a".repeat(100_001) }] }),
        d as never,
      ),
    ).toMatchObject({
      ok: false,
      reason: "over-estimate",
      estimate: { scenes: 1, totalChars: 100_001 },
    });
    expect(d.send).not.toHaveBeenCalled();
    expect(
      await runPlotReviewExtractionCore(
        input({ scenes: [{ ...scene, bodyText: "a".repeat(100_000) }] }),
        d as never,
      ),
    ).toMatchObject({ ok: true });
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("stops an entry above 2,000 characters without cutting it, and keeps one at 2,000", async () => {
    const d = deps();
    expect(
      await runPlotReviewExtractionCore(
        input({ codexEntries: [entry({ content: "c".repeat(2_001) })] }),
        d as never,
      ),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(d.send).not.toHaveBeenCalled();
    expect(
      await runPlotReviewExtractionCore(
        input({ codexEntries: [entry({ content: "c".repeat(2_000) })] }),
        d as never,
      ),
    ).toMatchObject({ ok: true });
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(sentInstructions(d.send)[0]).toContain("c".repeat(2_000));
  });

  it("stops with invalid-input and sends nothing for an entry the current mention cannot expose", async () => {
    for (const mode of ["hidden", "suppress", "unknown-mode"]) {
      const d = deps();
      expect(
        await runPlotReviewExtractionCore(
          input({ codexEntries: [entry({ mode })] }),
          d as never,
        ),
      ).toMatchObject({ ok: false, reason: "invalid-input" });
      expect(d.send).not.toHaveBeenCalled();
    }
  });

  it("includes entries whose mode lets the current mention through", async () => {
    for (const mode of ["always", "mentioned"]) {
      const d = deps();
      expect(
        await runPlotReviewExtractionCore(
          input({ codexEntries: [entry({ mode })] }),
          d as never,
        ),
      ).toMatchObject({
        ok: true,
        sentEntries: [{ id: "e1", name: "項目テスト名", mode }],
      });
      expect(d.send).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps fields outside the declared input type out of the prompt", async () => {
    const extraEntry = {
      ...entry(),
      excludedNote: "NOTE-OUTSIDE-TYPE",
    } as unknown as Entry;
    const withExtra = {
      ...input({ codexEntries: [extraEntry] }),
      authorMemo: "MEMO-OUTSIDE-TYPE",
    } as unknown as PlotReviewInput;
    const d = deps();
    await runPlotReviewExtractionCore(withExtra, d as never);
    expect(d.send).toHaveBeenCalledTimes(1);
    const [instruction] = sentInstructions(d.send);
    expect(instruction).not.toContain("MEMO-OUTSIDE-TYPE");
    expect(instruction).not.toContain("NOTE-OUTSIDE-TYPE");
    expect(JSON.stringify(promptState.calls)).not.toContain("OUTSIDE-TYPE");
  });

  it("resolves an existing-thread number against the request-local names", async () => {
    const result = await runReply(
      [{ ...candidate, existingThreadNo: 1, reviewNote: "理由" }],
      { existingThreadNames: ["既存スレッド", "別スレッド"] },
    );
    expect(result).toMatchObject({
      candidates: [
        {
          existingThreadName: "既存スレッド",
          reviewNote: "理由",
          description: "Description",
          centralConcern: "Concern",
        },
      ],
    });
  });

  it("keeps the parser outcomes and counts the rows that were dropped", async () => {
    expect(await runReply([])).toMatchObject({
      ok: true,
      outcome: "no-candidates",
      candidates: [],
      dropped: [],
    });
    expect(await runReply([{}])).toMatchObject({
      ok: true,
      outcome: "all-dropped",
      dropped: [{ index: 0, reason: "invalid-candidate" }],
    });
    expect(await runReply([candidate, {}, candidate])).toMatchObject({
      ok: true,
      outcome: "accepted",
      candidates: [{ name: "Thread" }, { name: "Thread" }],
      dropped: [{ index: 1, reason: "invalid-candidate" }],
    });
  });

  it("marks the candidate limit from the candidates and the dropped rows together", async () => {
    const rows = (count: number) =>
      Array.from({ length: count }, () => candidate);
    expect(await runReply(rows(19))).toMatchObject({
      ok: true,
      outcome: "accepted",
      atCandidateLimit: false,
    });
    expect(await runReply(rows(20))).toMatchObject({
      ok: true,
      outcome: "accepted",
      maxCandidates: 20,
      atCandidateLimit: true,
    });
    expect(await runReply(rows(21))).toMatchObject({
      ok: true,
      outcome: "accepted",
      atCandidateLimit: false,
    });
    const cap64k = { capsMaxOutputTokens: 64_000 };
    expect(await runReply(rows(13), cap64k)).toMatchObject({
      ok: true,
      maxCandidates: 14,
      atCandidateLimit: false,
    });
    expect(await runReply(rows(14), cap64k)).toMatchObject({
      ok: true,
      maxCandidates: 14,
      atCandidateLimit: true,
    });
    expect(await runReply(rows(15), cap64k)).toMatchObject({
      ok: true,
      maxCandidates: 14,
      atCandidateLimit: false,
    });
    // 落ちた候補も件数に入る：有効 13 件と不正 1 件で上限の 14 件に達する。
    expect(await runReply([...rows(13), {}], cap64k)).toMatchObject({
      ok: true,
      outcome: "accepted",
      maxCandidates: 14,
      atCandidateLimit: true,
      dropped: [{ index: 13 }],
    });
    // 能力表が読めない時は候補 14。
    expect(
      await runReply(rows(14), { capsMaxOutputTokens: null }),
    ).toMatchObject({ ok: true, maxCandidates: 14, atCandidateLimit: true });
  });

  it("uses the response version constant in the real Japanese and English prompts, and the parser accepts it", async () => {
    for (const language of ["ja", "en"] as const) {
      const d = deps();
      const result = await runPlotReviewExtractionCore(
        input({ language }),
        d as never,
      );
      expect(result).toMatchObject({
        ok: true,
        promptVersion: PLOT_REVIEW_PROMPT_VERSION,
        responseVersion: PLOT_REVIEW_RESPONSE_VERSION,
      });
      const [instruction] = sentInstructions(d.send);
      // 指示文に入る返事の版は、版の定数と同じ文字列。
      expect(instruction).toContain(
        `"version":${JSON.stringify(PLOT_REVIEW_RESPONSE_VERSION)}`,
      );
      // 版の定数から作った返事を、parser が受け付ける。
      expect(
        parsePlotReviewResponse(
          JSON.stringify({
            version: PLOT_REVIEW_RESPONSE_VERSION,
            candidates: [],
          }),
          { sources: new Map(), entryIds: new Set() },
        ),
      ).toMatchObject({ ok: true, outcome: "no-candidates" });
    }
  });

  it("does not send scene thread ids in the prompt", async () => {
    const d = deps();
    await runPlotReviewExtractionCore(
      input({ scenes: [{ ...scene, sceneId: "thread-id-secret" }] }),
      d as never,
    );
    expect(sentInstructions(d.send)[0]).not.toContain("thread-id-secret");
  });

  it("loads the English prompts before the recheck and builds the prompt after them", async () => {
    const d = deps({
      recheck: vi.fn(async () => {
        promptState.events.push("recheck");
        return "sha256:plan" as const;
      }),
    });
    const result = await runPlotReviewExtractionCore(
      input({ language: "en" }),
      d as never,
    );
    expect(result).toMatchObject({ ok: true });
    expect(ensurePromptsForLanguage).toHaveBeenCalledWith("en");
    expect(promptState.events).toEqual(["ensure", "prompt", "recheck"]);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("does not call the parser on any path that stops before a reply", async () => {
    vi.mocked(blockNarrativeAiTask).mockReturnValueOnce(true);
    expect(
      await runPlotReviewExtractionCore(input(), deps() as never),
    ).toMatchObject({ ok: false, reason: "blocked" });
    expect(
      await runPlotReviewExtractionCore(input({ scenes: [] }), deps() as never),
    ).toMatchObject({ ok: false, reason: "no-scenes" });
    expect(
      await runPlotReviewExtractionCore(
        input({ capsMaxOutputTokens: 80_000 }),
        deps() as never,
      ),
    ).toMatchObject({ ok: false, reason: "undecided-band" });
    expect(
      await runPlotReviewExtractionCore(
        input({ codexEntries: [entry({ mode: "hidden" })] }),
        deps() as never,
      ),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(
      await runPlotReviewExtractionCore(
        input(),
        deps({ recheck: vi.fn(async () => "sha256:other" as const) }) as never,
      ),
    ).toMatchObject({ ok: false, reason: "changed" });
    expect(
      await runPlotReviewExtractionCore(
        input(),
        deps({
          send: vi.fn(async () => ({
            ok: false as const,
            kind: "refused" as const,
          })),
        }) as never,
      ),
    ).toMatchObject({ ok: false, reason: "send-refused" });
    expect(parsePlotReviewResponse).not.toHaveBeenCalled();
  });
});
