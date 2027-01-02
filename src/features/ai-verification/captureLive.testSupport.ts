import { expect, vi } from "vitest";
import { productionObservationReply } from "@/features/narrative-extraction/eval/chronicleRequests.testSupport";
import {
  DEFAULT_LIVE_MODEL,
  OPENROUTER_ENDPOINT,
} from "@/features/chat/agent/aiLiveHarness";

export const liveFiles = {
  "singleShot.live.test.ts": () => import("./singleShot.live.test"),
  "candidateJudgment.live.test.ts": () =>
    import("../codex/candidateJudgment.live.test"),
  "codexYomi.live.test.ts": () => import("../codex/codexYomi.live.test"),
  "chronicleLegacy.live.test.ts": () =>
    import("../narrative-extraction/eval/chronicleLegacy.live.test"),
  "chronicleObservation.live.test.ts": () =>
    import("../narrative-extraction/eval/chronicleObservation.live.test"),
  "chronicleProduction.live.test.ts": () =>
    import("../narrative-extraction/eval/chronicleProduction.live.test"),
};

export const cardTitles = ["春", "夏", "秋", "冬", "新年"];

type Callback = () => Promise<void> | void;

export async function captureLive(file: keyof typeof liveFiles) {
  const replies: Record<string, string[]> = {
    "chronicleLegacy.live.test.ts": ['{"events":[]}'],
    "chronicleObservation.live.test.ts": ['{"observations":[]}'],
    "chronicleProduction.live.test.ts": [
      file === "chronicleProduction.live.test.ts"
        ? await productionObservationReply()
        : "",
      '{"clusterRef":"cluster-0001","resolution":"unresolved","events":[]}',
    ],
  };
  const calls: { url: string; init: RequestInit }[] = [];
  const capture = async (url: string, init: RequestInit) => {
    const content = replies[file]?.[calls.length] ?? cardTitles.join("\n---\n");
    calls.push({ url, init });
    return Response.json({
      model: DEFAULT_LIVE_MODEL,
      choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { cost: 0 },
    });
  };
  vi.stubGlobal("fetch", capture);
  expect(globalThis.fetch).toBe(capture);
  // 元の環境から鍵や出力先を引き継がない。偽の送信先を確認してからだけ鍵を渡す。
  vi.stubGlobal(
    "process",
    Object.create(process, {
      env: { value: { OPENROUTER_API_KEY: "test", NARRATIVE_EVAL_LIMIT: "1" } },
    }),
  );
  const beforeAll: Callback[] = [];
  const beforeEach: Callback[] = [];
  const tests: { name: string; run: Callback }[] = [];
  const describe = (_name: string, register: () => void) => register();
  vi.doMock("vitest", () => ({
    describe: Object.assign(describe, {
      skipIf: (skip: boolean) => (skip ? () => {} : describe),
    }),
    it: (name: string, run: Callback) => tests.push({ name, run }),
    beforeAll: (run: Callback) => beforeAll.push(run),
    beforeEach: (run: Callback) => beforeEach.push(run),
    vi: { mock: () => {}, clearAllMocks: () => {} },
    expect,
  }));
  vi.doMock("node:fs/promises", async (original) => ({
    ...(await original<typeof import("node:fs/promises")>()),
    mkdir: async () => {},
    writeFile: async () => {},
  }));
  try {
    await liveFiles[file]();
    for (const run of beforeAll) await run();
    expect(tests.length).toBeGreaterThan(0);
    for (const { name, run } of tests) {
      for (const setup of beforeEach) await setup();
      const start = calls.length;
      try {
        await run();
      } catch (error) {
        // 偽の返答に対する品質判定は対象外。送信前の失敗は伝える。
        if (calls.length === start) throw error;
      }
      expect(calls.length, name).toBeGreaterThan(start);
    }
    return calls.map(({ url, init }) => {
      expect(url).toBe(OPENROUTER_ENDPOINT);
      expect(
        new Headers(init.headers).get("Authorization") === "Bearer test",
      ).toBe(true);
      return JSON.parse(String(init.body)) as Record<string, unknown>;
    });
  } finally {
    vi.doUnmock("vitest");
    vi.doUnmock("node:fs/promises");
    vi.unstubAllGlobals();
  }
}
