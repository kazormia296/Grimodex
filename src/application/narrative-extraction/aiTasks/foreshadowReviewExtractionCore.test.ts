import { beforeEach, describe, expect, it, vi } from "vitest";

const promptState = vi.hoisted(() => ({
  calls: [] as unknown[],
  events: [] as string[],
}));
vi.mock("./narrativeAiTaskGuard", () => ({
  blockNarrativeAiTask: vi.fn(() => false),
}));
vi.mock(
  "@/features/foreshadow/extraction/foreshadowReviewInput",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/foreshadow/extraction/foreshadowReviewInput")
      >();
    return {
      ...actual,
      parseForeshadowReviewResponse: vi.fn(
        actual.parseForeshadowReviewResponse,
      ),
    };
  },
);
vi.mock("@/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/prompts")>();
  return {
    ...actual,
    // 英語の読込が要る形にし、読込そのものは実物を呼ぶ。読込を後から終わる形にして、
    // await を落とすと再判定などが先に走り、記録の順が崩れるようにする。
    englishPromptsPending: vi.fn((language: string) => language === "en"),
    ensurePromptsForLanguage: vi.fn(async (language: string) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await actual.ensurePromptsForLanguage(language);
      promptState.events.push("ensure");
    }),
    // 組立は実物の目録と実物の組立を使い、渡った引数と呼ばれた順だけを記録する。
    getPromptCatalog: vi.fn((language: string) => {
      const catalog = actual.getPromptCatalog(language);
      return {
        ...catalog,
        foreshadow: {
          ...catalog.foreshadow,
          buildForeshadowReviewExtractionPrompt: (
            params: Parameters<
              typeof buildForeshadowReviewExtractionPromptJa
            >[0],
          ) => {
            promptState.calls.push(params);
            promptState.events.push("prompt");
            return catalog.foreshadow.buildForeshadowReviewExtractionPrompt(
              params,
            );
          },
        },
      };
    }),
  };
});

import { blockNarrativeAiTask } from "./narrativeAiTaskGuard";
import { ensurePromptsForLanguage } from "@/prompts";
import { buildForeshadowReviewExtractionPromptJa } from "@/prompts/ja/foreshadow";
import {
  FORESHADOW_REVIEW_PROMPT_VERSION,
  FORESHADOW_REVIEW_RESPONSE_VERSION,
} from "@/prompts/reviewPromptVersions";
import { parseForeshadowReviewResponse } from "@/features/foreshadow/extraction/foreshadowReviewInput";
import { readFileSync } from "node:fs";
import { capLimitsFor } from "../d4SendLimits";
import {
  runForeshadowReviewExtractionCore,
  type ForeshadowReviewInput,
} from "./foreshadowReviewExtractionCore";

type Foreshadow = ForeshadowReviewInput["existingForeshadows"][number];
type Entry = ForeshadowReviewInput["codexEntries"][number];

const scene = {
  sceneId: "scene-1",
  sourceRef: "S1",
  title: "Scene",
  orderIndex: 1,
  bodyText: "A silver key.",
};
const foreshadow = (overrides: Partial<Foreshadow> = {}): Foreshadow => ({
  id: "f1",
  title: "Key",
  intent: null,
  payoffSceneId: null,
  payoffFromPos: null,
  payoffToPos: null,
  payoffConfirmed: false,
  excludedFromAi: false,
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
const input = (
  overrides: Partial<ForeshadowReviewInput> = {},
): ForeshadowReviewInput => ({
  language: "ja",
  scenes: [scene],
  existingForeshadows: [foreshadow()],
  codexEntries: [],
  customInstruction: "",
  planDigest: "sha256:plan",
  counts: { droppedEntries: 7, detailsExcluded: 9 },
  unreadableMark: "[unreadable]",
  capsMaxOutputTokens: 128_000,
  ...overrides,
});
const reply = (
  candidates: unknown[],
  version: string = FORESHADOW_REVIEW_RESPONSE_VERSION,
): string => JSON.stringify({ version, candidates });
const emptyReply = reply([]);
const candidate = (overrides: Record<string, unknown> = {}) => ({
  title: "Key returns",
  intent: "payoff",
  rationale: "r",
  centralConcern: "c",
  entryIds: [],
  setups: [
    {
      sceneId: "",
      explanation: "setup",
      citations: [{ sourceRef: "S1", quote: "silver key" }],
    },
  ],
  payoffs: [],
  links: [],
  ...overrides,
});
const kept = candidate({
  payoffs: [
    {
      sceneId: "",
      explanation: "payoff",
      citations: [{ sourceRef: "S1", quote: "silver key" }],
    },
  ],
});
const deps = (overrides: Record<string, unknown> = {}) => ({
  send: vi.fn(async () => ({ ok: true as const, body: emptyReply })),
  recheck: vi.fn(async () => "sha256:plan" as const),
  workspace: {
    capture: vi.fn(() => ({ path: "/work", openRevision: 1 })),
    isCurrent: vi.fn(() => true),
  },
  ...overrides,
});
const replyWith = (body: string) =>
  deps({ send: vi.fn(async () => ({ ok: true as const, body })) });
const run = (i: ForeshadowReviewInput, d: unknown) =>
  runForeshadowReviewExtractionCore(i, d as never);
const runReply = (
  rows: unknown[],
  overrides: Partial<ForeshadowReviewInput> = {},
) => run(input(overrides), replyWith(reply(rows)));
// 送信の口が受けた指示文だけを取り出す（口は一回の呼び出しで一回だけ送る）。
const instructionsSent = (send: unknown): string[] =>
  (send as { mock: { calls: [{ instruction: string }][] } }).mock.calls.map(
    ([request]) => request.instruction,
  );

// 字数の数え方（この単位）：題・意図・回収予定・要約（読取不能は印）・本文・詳細の値・作者の指示。
// 場面の本文は別に数える。
const countedWithoutScenes = (i: ForeshadowReviewInput): number =>
  i.existingForeshadows.reduce((sum, f) => {
    const target = i.scenes.find((s) => s.sceneId === f.payoffSceneId);
    const base = sum + f.title.length + (f.intent?.length ?? 0);
    if (!target) return base;
    return (
      base +
      target.sourceRef.length +
      String(f.payoffFromPos ?? "").length +
      String(f.payoffToPos ?? "").length +
      String(f.payoffConfirmed).length
    );
  }, 0) +
  i.codexEntries.reduce(
    (sum, e) =>
      sum +
      (e.summaryUnreadable
        ? i.unreadableMark.length
        : (e.summary?.length ?? 0)) +
      e.content.length +
      e.details.reduce((detailSum, d) => detailSum + d.value.length, 0),
    0,
  ) +
  i.customInstruction.length;
// 場面の本文の長さで総字数を target に合わせる。
const withTotal = (
  target: number,
  overrides: Partial<ForeshadowReviewInput>,
): ForeshadowReviewInput => {
  const others = countedWithoutScenes(input(overrides));
  return input({
    ...overrides,
    scenes: [{ ...scene, bodyText: "a".repeat(target - others) }],
  });
};
// 総字数の各欄。各欄の加算が無いと境目で落ちるようにする。
const totalParts: [string, Partial<ForeshadowReviewInput>][] = [
  ["題", { existingForeshadows: [foreshadow({ title: "t".repeat(1_000) })] }],
  [
    "意図",
    { existingForeshadows: [foreshadow({ intent: "i".repeat(1_000) })] },
  ],
  [
    "回収予定",
    {
      existingForeshadows: [
        foreshadow({
          payoffSceneId: scene.sceneId,
          payoffFromPos: 0,
          payoffToPos: 10,
        }),
      ],
    },
  ],
  [
    "要約",
    { codexEntries: [entry({ summary: "s".repeat(1_000), content: "" })] },
  ],
  ["本文", { codexEntries: [entry({ content: "c".repeat(1_000) })] }],
  [
    "詳細の値",
    {
      codexEntries: [
        entry({
          content: "",
          details: [{ label: "d", value: "v".repeat(1_000) }],
        }),
      ],
    },
  ],
  ["作者の指示", { customInstruction: "k".repeat(1_000) }],
  [
    "読取不能の印",
    {
      unreadableMark: "m".repeat(1_000),
      codexEntries: [
        entry({
          summary: "s".repeat(5_000),
          summaryUnreadable: true,
          content: "",
        }),
      ],
    },
  ],
];
// 項目 1 件の字数（要約・本文・詳細の値）の各欄。読取不能の時は印が数えられ、隠れた要約は数えない。
const entryParts: [string, (n: number) => Partial<ForeshadowReviewInput>][] = [
  [
    "要約",
    (n) => ({
      codexEntries: [entry({ summary: "s".repeat(n), content: "" })],
    }),
  ],
  ["本文", (n) => ({ codexEntries: [entry({ content: "c".repeat(n) })] })],
  [
    "詳細の値",
    (n) => ({
      codexEntries: [
        entry({ content: "", details: [{ label: "d", value: "v".repeat(n) }] }),
      ],
    }),
  ],
  [
    "読取不能の印",
    (n) => ({
      unreadableMark: "m".repeat(n),
      codexEntries: [
        entry({
          summary: "s".repeat(5_000),
          summaryUnreadable: true,
          content: "",
        }),
      ],
    }),
  ],
];

describe("D4 foreshadow review extraction prep", () => {
  beforeEach(() => {
    promptState.calls = [];
    promptState.events = [];
    vi.mocked(blockNarrativeAiTask).mockReturnValue(false);
    vi.mocked(blockNarrativeAiTask).mockClear();
    vi.mocked(ensurePromptsForLanguage).mockClear();
    vi.mocked(parseForeshadowReviewResponse).mockClear();
  });

  it("stops before any send when the AI policy is blocked, there are no scenes, or the cap band is undecided", async () => {
    const d = deps();
    vi.mocked(blockNarrativeAiTask).mockReturnValue(true);
    expect(await run(input(), d)).toMatchObject({
      ok: false,
      reason: "blocked",
    });
    vi.mocked(blockNarrativeAiTask).mockReturnValue(false);
    expect(await run(input({ scenes: [] }), d)).toMatchObject({
      ok: false,
      reason: "no-scenes",
    });
    for (const value of [63_999, 64_001, 80_000, 127_999]) {
      expect(await run(input({ capsMaxOutputTokens: value }), d)).toMatchObject(
        { ok: false, reason: "undecided-band" },
      );
    }
    expect(d.send).not.toHaveBeenCalled();
  });

  it("measures the scene count: 60 scenes pass and 61 are over-estimate", async () => {
    const scenesOf = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...scene,
        sceneId: `scene-${i + 1}`,
        sourceRef: `S${i + 1}`,
        orderIndex: i + 1,
      }));
    const sixty = deps();
    expect(await run(input({ scenes: scenesOf(60) }), sixty)).toMatchObject({
      ok: true,
    });
    expect(sixty.send).toHaveBeenCalledTimes(1);
    const sixtyOne = deps();
    expect(await run(input({ scenes: scenesOf(61) }), sixtyOne)).toMatchObject({
      ok: false,
      reason: "over-estimate",
      estimate: { scenes: 61 },
    });
    expect(sixtyOne.send).not.toHaveBeenCalled();
  });

  it.each(totalParts)(
    "counts the %s in the 100,000-character total: 100,000 passes and 100,001 is over-estimate",
    async (_part, overrides) => {
      const atLimit = deps();
      expect(await run(withTotal(100_000, overrides), atLimit)).toMatchObject({
        ok: true,
      });
      expect(atLimit.send).toHaveBeenCalledTimes(1);
      const overLimit = deps();
      expect(await run(withTotal(100_001, overrides), overLimit)).toMatchObject(
        {
          ok: false,
          reason: "over-estimate",
          estimate: { scenes: 1, totalChars: 100_001 },
        },
      );
      expect(overLimit.send).not.toHaveBeenCalled();
    },
  );

  it.each(entryParts)(
    "counts the entry's %s against 2,000 characters: 2,000 passes and 2,001 stops with invalid-input",
    async (_part, build) => {
      const atLimit = deps();
      expect(await run(input(build(2_000)), atLimit)).toMatchObject({
        ok: true,
      });
      expect(atLimit.send).toHaveBeenCalledTimes(1);
      const overLimit = deps();
      expect(await run(input(build(2_001)), overLimit)).toMatchObject({
        ok: false,
        reason: "invalid-input",
      });
      expect(overLimit.send).not.toHaveBeenCalled();
    },
  );

  it("sends an entry of exactly 2,000 characters whole", async () => {
    const d = deps();
    expect(
      await run(
        input({ codexEntries: [entry({ content: "c".repeat(2_000) })] }),
        d,
      ),
    ).toMatchObject({ ok: true });
    expect(instructionsSent(d.send)[0]).toContain("c".repeat(2_000));
  });

  it("adds the summary, the content and the detail values of one entry together", async () => {
    const atLimit = deps();
    expect(
      await run(
        input({
          codexEntries: [
            entry({
              summary: "s".repeat(700),
              content: "c".repeat(700),
              details: [{ label: "d", value: "v".repeat(600) }],
            }),
          ],
        }),
        atLimit,
      ),
    ).toMatchObject({ ok: true });
    const overLimit = deps();
    expect(
      await run(
        input({
          codexEntries: [
            entry({
              summary: "s".repeat(700),
              content: "c".repeat(700),
              details: [{ label: "d", value: "v".repeat(601) }],
            }),
          ],
        }),
        overLimit,
      ),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(overLimit.send).not.toHaveBeenCalled();
  });

  it("passes 20 entries and stops at 21 without cutting any", async () => {
    const entriesOf = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        entry({ id: `e${i}`, name: `項目${i}` }),
      );
    const twenty = deps();
    expect(
      await run(input({ codexEntries: entriesOf(20) }), twenty),
    ).toMatchObject({ ok: true });
    expect(instructionsSent(twenty.send)[0]).toContain("項目19");
    const twentyOne = deps();
    expect(
      await run(input({ codexEntries: entriesOf(21) }), twentyOne),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(twentyOne.send).not.toHaveBeenCalled();
  });

  it("公開を確認できない伏線は回収先も照合対象も残さず、全件除外は空の入力と同じになる", async () => {
    const hidden = [true, undefined, null].map((excludedFromAi, i) => ({
      ...foreshadow({ excludedFromAi, payoffSceneId: scene.sceneId }),
      id: `秘密ID${i}`,
      title: `秘密題${i}`,
      intent: `秘密意図${i}`,
      notes: `秘密メモ${i}`,
      payoffFromPos: 76540 + i,
    }));
    const visible = foreshadow({ excludedFromAi: false });
    for (const rows of [[visible], []]) {
      const body = reply(
        [...hidden, visible].map(({ id }) =>
          candidate({ existingForeshadowId: id }),
        ),
      );
      const baseline = replyWith(body);
      const expected = await run(
        input({ existingForeshadows: rows }),
        baseline,
      );
      const actual = replyWith(body);
      const result = await run(
        input({ existingForeshadows: [...hidden, ...rows] }),
        actual,
      );
      expect(result).toEqual(expected);
      expect(result).toMatchObject({
        ok: true,
        sentForeshadowIds: rows.map(({ id }) => id),
      });
      if (!result.ok) throw new Error(result.reason);
      expect(result.candidates.map((c) => c.existingForeshadowId)).toEqual(
        rows.map(({ id }) => id),
      );
      expect(result.dropped.map((d) => d.reason)).toEqual(
        Array(4 - rows.length).fill("unknown-existing-foreshadow"),
      );
      expect(instructionsSent(actual.send)).toEqual(
        instructionsSent(baseline.send),
      );
      const [sent] = instructionsSent(actual.send);
      expect(sent).toContain(scene.title);
      expect(sent).toContain(scene.bodyText);
      expect(sent).not.toMatch(/秘密|7654/u);
    }
  });

  it.each(["0 件", "全件除外"])(
    "伏線が %s でも場面の題と本文を送る",
    async (kind) => {
      const d = deps();
      const existingForeshadows =
        kind === "0 件"
          ? []
          : [foreshadow({ excludedFromAi: true, title: "除外の題" })];
      expect(await run(input({ existingForeshadows }), d)).toMatchObject({
        ok: true,
        outcome: "no-candidates",
        sentForeshadowIds: [],
      });
      expect(d.send).toHaveBeenCalledOnce();
      const [instruction] = instructionsSent(d.send);
      expect(instruction).toContain(scene.title);
      expect(instruction).toContain(scene.bodyText);
      expect(instruction).not.toContain("除外の題");
    },
  );
  it("excludedFromAi が false の伏線を送る", async () => {
    const d = deps();
    const item = foreshadow({ excludedFromAi: false });
    const result = await run(input({ existingForeshadows: [item] }), d);
    expect(result).toMatchObject({ ok: true, sentForeshadowIds: [item.id] });
    expect(d.send).toHaveBeenCalledOnce();
    expect(instructionsSent(d.send)[0]).toContain("- id: f1／題: Key");
  });

  it("stops with invalid-input for a mode the current mention cannot expose, and passes the modes it can", async () => {
    for (const mode of ["hidden", "suppress", "unknown-mode", ""]) {
      const d = deps();
      expect(
        await run(input({ codexEntries: [entry({ mode })] }), d),
      ).toMatchObject({ ok: false, reason: "invalid-input" });
      expect(d.send).not.toHaveBeenCalled();
    }
    for (const mode of ["always", "mentioned"]) {
      const d = deps();
      expect(
        await run(input({ codexEntries: [entry({ mode })] }), d),
      ).toMatchObject({
        ok: true,
        sentEntries: [{ id: "e1", name: "項目テスト名", mode }],
      });
      expect(d.send).toHaveBeenCalledTimes(1);
    }
  });

  it("sends nothing when the workspace is missing, the recheck fails, or the digest or the workspace has changed", async () => {
    const cases = [
      [
        "no-workspace",
        deps({
          workspace: {
            capture: vi.fn(() => null),
            isCurrent: vi.fn(() => true),
          },
        }),
      ],
      [
        "recheck-failed",
        deps({
          recheck: vi.fn(async () => {
            throw new Error("recheck");
          }),
        }),
      ],
      [
        "changed",
        deps({ recheck: vi.fn(async () => "sha256:other" as const) }),
      ],
      [
        "changed",
        deps({
          workspace: {
            capture: vi.fn(() => ({ path: "/work", openRevision: 1 })),
            isCurrent: vi.fn(() => false),
          },
        }),
      ],
    ] as const;
    for (const [reason, d] of cases) {
      expect(await run(input(), d)).toMatchObject({ ok: false, reason });
      expect(d.send).not.toHaveBeenCalled();
    }
  });

  it("checks the AI policy again right before the send, and sends nothing when it stopped during the recheck", async () => {
    const d = deps({
      recheck: vi.fn(async () => {
        vi.mocked(blockNarrativeAiTask).mockReturnValue(true);
        return "sha256:plan" as const;
      }),
    });
    expect(await run(input(), d)).toMatchObject({
      ok: false,
      reason: "blocked",
    });
    expect(d.send).not.toHaveBeenCalled();
    expect(blockNarrativeAiTask).toHaveBeenCalledTimes(2);
  });

  it("captures the workspace, loads the English prompts, builds the prompt and rechecks, in that order", async () => {
    const d = deps({
      workspace: {
        capture: vi.fn(() => {
          promptState.events.push("capture");
          return { path: "/work", openRevision: 1 };
        }),
        isCurrent: vi.fn(() => true),
      },
      recheck: vi.fn(async () => {
        promptState.events.push("recheck");
        return "sha256:plan" as const;
      }),
    });
    expect(await run(input({ language: "en" }), d)).toMatchObject({
      ok: true,
    });
    expect(ensurePromptsForLanguage).toHaveBeenCalledWith("en");
    expect(promptState.events).toEqual([
      "capture",
      "ensure",
      "prompt",
      "recheck",
    ]);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("gives the prompt builder only the declared fields, and shows the mark instead of an unreadable summary", async () => {
    const d = deps();
    expect(
      await run(
        input({
          codexEntries: [
            entry({ summary: "SECRET-SUMMARY", summaryUnreadable: true }),
          ],
        }),
        d,
      ),
    ).toMatchObject({ ok: true, outcome: "no-candidates" });
    expect(promptState.calls).toStrictEqual([
      {
        scenes: [
          {
            sourceRef: "S1",
            title: "Scene",
            orderIndex: 1,
            bodyText: "A silver key.",
          },
        ],
        existingForeshadows: [
          { id: "f1", title: "Key", intent: null, payoff: null },
        ],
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
        responseVersion: FORESHADOW_REVIEW_RESPONSE_VERSION,
        maxCandidates: 20,
      },
    ]);
    const serialized = JSON.stringify(promptState.calls);
    expect(serialized).not.toContain("scene-1");
    expect(serialized).not.toContain("excludedFromAi");
    expect(serialized).not.toContain('"mode"');
    const [instruction] = instructionsSent(d.send);
    expect(instruction).not.toContain("SECRET-SUMMARY");
    expect(instruction).toContain("[unreadable]");
    // 陽性の対照：入っている伏線の題と項目の名前は指示文に現れる。
    expect(instruction).toContain("Key");
    expect(instruction).toContain("項目テスト名");
  });

  it("keeps fields outside the declared input type out of the prompt and out of the builder arguments", async () => {
    const detailWithNote = {
      label: "d",
      value: "v",
      detailNote: "DETAIL-OUTSIDE",
    };
    const raw = {
      ...input(),
      authorMemo: "MEMO-OUTSIDE",
      scenes: [{ ...scene, authorNote: "SCENE-OUTSIDE" }],
      existingForeshadows: [
        {
          ...foreshadow(),
          notes: "NOTES-OUTSIDE",
          excludedNote: "FORESHADOW-OUTSIDE",
        },
      ],
      codexEntries: [
        {
          ...entry({ details: [detailWithNote] }),
          privateNote: "ENTRY-OUTSIDE",
        },
      ],
    } as unknown as ForeshadowReviewInput;
    const d = deps();
    expect(await run(raw, d)).toMatchObject({ ok: true });
    const [instruction] = instructionsSent(d.send);
    const serialized = JSON.stringify(promptState.calls);
    for (const marker of [
      "MEMO-OUTSIDE",
      "SCENE-OUTSIDE",
      "FORESHADOW-OUTSIDE",
      "NOTES-OUTSIDE",
      "ENTRY-OUTSIDE",
      "DETAIL-OUTSIDE",
    ]) {
      expect(instruction).not.toContain(marker);
      expect(serialized).not.toContain(marker);
    }
    // 陽性の対照：宣言された詳細の値は組立に渡る。
    expect(serialized).toContain('"value":"v"');
  });

  it("passes the capped candidate count into the real prompt", async () => {
    const params = {
      scenes: [
        {
          sourceRef: "S1",
          title: "Scene",
          orderIndex: 1,
          bodyText: "A silver key.",
        },
      ],
      existingForeshadows: [
        { id: "f1", title: "Key", intent: null, payoff: null },
      ],
      codexEntries: [],
      customInstruction: "",
      responseVersion: FORESHADOW_REVIEW_RESPONSE_VERSION,
    };
    const at20 = deps();
    expect(await run(input(), at20)).toMatchObject({
      ok: true,
      maxCandidates: 20,
    });
    expect(instructionsSent(at20.send)[0]).toBe(
      buildForeshadowReviewExtractionPromptJa({ ...params, maxCandidates: 20 }),
    );
    const at14 = deps();
    expect(await run(input({ capsMaxOutputTokens: null }), at14)).toMatchObject(
      { ok: true, maxCandidates: 14 },
    );
    expect(instructionsSent(at14.send)[0]).toBe(
      buildForeshadowReviewExtractionPromptJa({ ...params, maxCandidates: 14 }),
    );
    expect(instructionsSent(at14.send)[0]).not.toBe(
      instructionsSent(at20.send)[0],
    );
  });

  it("puts the response version constant into the real Japanese and English prompts, and the parser accepts that version", async () => {
    for (const language of ["ja", "en"] as const) {
      const d = deps();
      expect(await run(input({ language }), d)).toMatchObject({
        ok: true,
        promptVersion: FORESHADOW_REVIEW_PROMPT_VERSION,
        responseVersion: FORESHADOW_REVIEW_RESPONSE_VERSION,
      });
      const [instruction] = instructionsSent(d.send);
      expect(instruction).toContain(
        `"version":${JSON.stringify(FORESHADOW_REVIEW_RESPONSE_VERSION)}`,
      );
    }
    expect(
      parseForeshadowReviewResponse(emptyReply, {
        sources: new Map(),
        existingForeshadowIds: new Set(),
        entryIds: new Set(),
      }),
    ).toMatchObject({ ok: true, outcome: "no-candidates" });
  });

  it("returns the foreshadow ids and entries that were sent, in the sent order, with the counts unchanged", async () => {
    const d = deps();
    expect(
      await run(
        input({
          existingForeshadows: [
            foreshadow({ id: "f1" }),
            foreshadow({ id: "f2", title: "Two" }),
          ],
          codexEntries: [
            entry({ id: "e1", name: "A", mode: "always" }),
            entry({ id: "e2", name: "B", mode: "mentioned" }),
          ],
          counts: { droppedEntries: 3, detailsExcluded: 5 },
        }),
        d,
      ),
    ).toMatchObject({
      ok: true,
      sentForeshadowIds: ["f1", "f2"],
      sentEntries: [
        { id: "e1", name: "A", mode: "always" },
        { id: "e2", name: "B", mode: "mentioned" },
      ],
      counts: { droppedEntries: 3, detailsExcluded: 5 },
    });
  });

  it("reads the scenes, foreshadows, entries and counts before the send, so a change during the send reaches neither the reply check nor the result", async () => {
    const live = input({ codexEntries: [entry()] }) as unknown as Record<
      string,
      unknown
    >;
    const d = deps({
      send: vi.fn(async () => {
        // 送信の後で入力が書き換わっても、返事の照合と結果は送った時の値のままにする。
        live.scenes = [];
        live.existingForeshadows = [];
        live.codexEntries = [];
        live.counts = { droppedEntries: 0, detailsExcluded: 0 };
        return {
          ok: true as const,
          body: reply([
            candidate({ existingForeshadowId: "f1", entryIds: ["e1"] }),
          ]),
        };
      }),
    });
    const result = await runForeshadowReviewExtractionCore(
      live as unknown as ForeshadowReviewInput,
      d as never,
    );
    expect(result).toMatchObject({
      ok: true,
      outcome: "accepted",
      candidates: [
        { title: "Key returns", existingForeshadowId: "f1", entryIds: ["e1"] },
      ],
      dropped: [],
      sentEntries: [{ id: "e1", name: "項目テスト名", mode: "always" }],
      sentForeshadowIds: ["f1"],
      counts: { droppedEntries: 7, detailsExcluded: 9 },
    });
  });

  it("hands the parser only the ids that were sent, and counts an unsent entry id as removed", async () => {
    const body = reply([
      candidate({ existingForeshadowId: "not-sent" }),
      candidate({ title: "Entry link", entryIds: ["e1", "not-sent-entry"] }),
      candidate({ title: "Known link", existingForeshadowId: "f1" }),
    ]);
    const d = deps({ send: vi.fn(async () => ({ ok: true as const, body })) });
    expect(await run(input({ codexEntries: [entry()] }), d)).toMatchObject({
      ok: true,
      outcome: "accepted",
      candidates: [
        { title: "Entry link", entryIds: ["e1"], removedEntryIdCount: 1 },
        { title: "Known link", existingForeshadowId: "f1" },
      ],
      dropped: [{ index: 0, reason: "unknown-existing-foreshadow" }],
    });
    expect(parseForeshadowReviewResponse).toHaveBeenCalledWith(body, {
      sources: new Map([["S1", "scene-1"]]),
      existingForeshadowIds: new Set(["f1"]),
      entryIds: new Set(["e1"]),
    });
  });

  it("keeps a candidate with setups but no payoff in reply order, and drops only a candidate with neither", async () => {
    const setupOnly = candidate({ title: "setup only" });
    const bare = candidate({ title: "bare", setups: [], payoffs: [] });
    expect(await runReply([setupOnly, kept, bare])).toMatchObject({
      ok: true,
      outcome: "accepted",
      candidates: [{ title: "setup only" }, { title: "Key returns" }],
      dropped: [{ index: 2, reason: "candidate-without-setup-or-payoff" }],
    });
  });

  it("returns the three parser outcomes through the core, and counts mixed drops in reply order", async () => {
    expect(await runReply([])).toMatchObject({
      ok: true,
      outcome: "no-candidates",
      candidates: [],
      dropped: [],
    });
    expect(await runReply([{}])).toMatchObject({
      ok: true,
      outcome: "all-dropped",
      candidates: [],
      dropped: [{ index: 0, reason: "invalid-candidate" }],
    });
    expect(await runReply([kept, {}, kept, {}])).toMatchObject({
      ok: true,
      outcome: "accepted",
      candidates: [{ title: "Key returns" }, { title: "Key returns" }],
      dropped: [
        { index: 1, reason: "invalid-candidate" },
        { index: 3, reason: "invalid-candidate" },
      ],
    });
  });

  it("sets atCandidateLimit only when the kept and dropped rows reach the capped count", async () => {
    expect(capLimitsFor(128_000)).toMatchObject({ maxCandidates: 20 });
    expect(capLimitsFor(64_000)).toMatchObject({ maxCandidates: 14 });
    expect(capLimitsFor(null)).toMatchObject({ maxCandidates: 14 });
    const rows = (count: number) => Array.from({ length: count }, () => kept);
    expect(await runReply(rows(19))).toMatchObject({
      ok: true,
      maxCandidates: 20,
      atCandidateLimit: false,
    });
    expect(await runReply(rows(20))).toMatchObject({
      ok: true,
      maxCandidates: 20,
      atCandidateLimit: true,
    });
    expect(await runReply(rows(21))).toMatchObject({
      ok: true,
      maxCandidates: 20,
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
    // 落ちた行も件数に入る：有効 13 件と不正 1 件で上限の 14 に達する。
    expect(await runReply([...rows(13), {}], cap64k)).toMatchObject({
      ok: true,
      maxCandidates: 14,
      atCandidateLimit: true,
      dropped: [{ index: 13 }],
    });
    expect(
      await runReply(rows(14), { capsMaxOutputTokens: null }),
    ).toMatchObject({ ok: true, maxCandidates: 14, atCandidateLimit: true });
  });

  it("returns truncated without calling the parser for an unclosed, leading-text, trailing-text or fenced reply", async () => {
    for (const body of [
      `${emptyReply} trailing`,
      `前置き ${emptyReply}`,
      "```json\n" + emptyReply + "\n```",
      '{"version":"foreshadow-review-response@1","candidates":[',
    ]) {
      const d = replyWith(body);
      expect(await run(input(), d)).toMatchObject({
        ok: false,
        reason: "truncated",
      });
      expect(d.send).toHaveBeenCalledTimes(1);
    }
    expect(parseForeshadowReviewResponse).not.toHaveBeenCalled();
    expect(await run(input(), replyWith(emptyReply))).toMatchObject({
      ok: true,
      outcome: "no-candidates",
    });
  });

  it("returns invalid-response with the parser's reason for a closed reply of the wrong shape", async () => {
    const d = replyWith('{"version":"wrong","candidates":[]}');
    expect(await run(input(), d)).toMatchObject({
      ok: false,
      reason: "invalid-response",
      detail: "invalid-shape",
    });
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(parseForeshadowReviewResponse).toHaveBeenCalledTimes(1);
  });

  it("returns send-refused and send-failed without a retry, and lets a throwing send reach the caller once", async () => {
    for (const [kind, reason] of [
      ["refused", "send-refused"],
      ["failed", "send-failed"],
    ] as const) {
      const d = deps({
        send: vi.fn(async () => ({ ok: false as const, kind })),
      });
      expect(await run(input(), d)).toMatchObject({ ok: false, reason });
      expect(d.send).toHaveBeenCalledTimes(1);
    }
    const thrower = deps({
      send: vi.fn(async () => {
        throw new Error("transport down");
      }),
    });
    await expect(run(input(), thrower)).rejects.toThrow("transport down");
    expect(thrower.send).toHaveBeenCalledTimes(1);
    expect(parseForeshadowReviewResponse).not.toHaveBeenCalled();
  });

  it("does not call the parser on any path that stops before a reply", async () => {
    vi.mocked(blockNarrativeAiTask).mockReturnValueOnce(true);
    expect(await run(input(), deps())).toMatchObject({
      ok: false,
      reason: "blocked",
    });
    expect(await run(input({ scenes: [] }), deps())).toMatchObject({
      ok: false,
      reason: "no-scenes",
    });
    expect(
      await run(input({ capsMaxOutputTokens: 80_000 }), deps()),
    ).toMatchObject({ ok: false, reason: "undecided-band" });
    expect(
      await run(
        input(),
        deps({ recheck: vi.fn(async () => "sha256:other" as const) }),
      ),
    ).toMatchObject({ ok: false, reason: "changed" });
    expect(
      await run(
        input(),
        deps({
          send: vi.fn(async () => ({
            ok: false as const,
            kind: "refused" as const,
          })),
        }),
      ),
    ).toMatchObject({ ok: false, reason: "send-refused" });
    expect(parseForeshadowReviewResponse).not.toHaveBeenCalled();
  });

  it("does not import the structured repair task in this file", () => {
    const source = readFileSync(
      new URL("./foreshadowReviewExtractionCore.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("runStructuredRepairTask");
  });
});
