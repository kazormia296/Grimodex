// @vitest-environment happy-dom
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureLive, cardTitles, liveFiles } from "./captureLive.testSupport";
import { invoke } from "@/lib/tauri";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  getCurrentProjectId,
  useProjectStore,
} from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { DEFAULT_AI_POLICY } from "@/features/ai-policy/types";
import { DEFAULT_AI_SETTINGS, useAiSettingsStore } from "@/features/chat/store";
import { resolveChatAuditRoute } from "@/features/chat/singleShotTransport";
import { registerDynamicModelCaps } from "@/features/chat/agent/dynamicModelCaps";
import {
  DEFAULT_LIVE_MODEL,
  OPENROUTER_ENDPOINT,
  runLiveSingleShot,
} from "@/features/chat/agent/aiLiveHarness";
import { judgeCandidates } from "@/features/codex/candidateJudgment";
import { inferReadings } from "@/features/codex/codexYomi";
import {
  CANDIDATES,
  EXISTING,
  ENTRIES,
  judgmentPrompt,
  yomiPrompt,
} from "@/features/codex/codexRequests.testSupport";
import wireCases from "./openRouterWire.json";
import { AI_EVAL_ROUTES } from "./aiEvalRoutes.testSupport";
import type { RequestCase } from "./requestCase.testSupport";
import {
  singleShotRequests,
  inlineCodex,
  streamingProbe,
  vsJudge,
  vsThemes,
} from "./singleShotRequests.testSupport";
import {
  automaticSummary,
  chatRequests,
  savedMessages,
  automaticSummaryArgs,
} from "./chatRequests.testSupport";
import { chronicleLiveRun } from "@/features/narrative-extraction/eval/chronicleLive.testSupport";
import { chronicleRequests } from "@/features/narrative-extraction/eval/chronicleRequests.testSupport";

vi.mock(import("@/lib/tauri"), async (original) => ({
  ...(await original()),
  invoke: vi.fn(),
}));

const requests: RequestCase[] = [
  ...singleShotRequests,
  ...chatRequests,
  ...chronicleRequests,
  {
    file: "candidateJudgment.live.test.ts",
    surface: "codex_judgment",
    product: () =>
      judgeCandidates(
        CANDIDATES.map((c) => ({ ...c, firstSceneId: "scene-1", forAi: c })),
        EXISTING.map((e) => ({ ...e, aliases: JSON.stringify(e.aliases) })),
      ),
    live: async () => [judgmentPrompt()],
    reply: '{"judgments":[{"surface":"円明","suggestedType":"character"}]}',
  },
  {
    file: "codexYomi.live.test.ts",
    surface: "codex_yomi",
    product: () => inferReadings(ENTRIES),
    live: async () => [yomiPrompt()],
    reply: '{"readings":[{"id":"e-setsuna","surface":"刹那","yomi":"せつな"}]}',
  },
];

it("照合済みの面と実行する試験がファイルごとに一致し、対象外を含まない", () => {
  const marked = AI_EVAL_ROUTES.flatMap((row) =>
    Object.entries(row.requestMatch ?? {})
      .filter(([, match]) => typeof match === "string")
      .map(([surface]) => `${row.sourceRef.split("/").at(-1)}:${surface}`),
  );
  const tested = new Set(
    requests.map(({ file, surface }) => `${file}:${surface}`),
  );
  expect(marked.sort()).toEqual([...tested].sort());
});

const project = {
  id: getCurrentProjectId(),
  title: "鍵の物語",
  language: "ja",
  aiPolicy: JSON.stringify(DEFAULT_AI_POLICY),
  genre: null,
  pov: null,
  tense: null,
  styleGuide: null,
  aiInstructions: null,
  outline: null,
  targetReaders: null,
  phaseResolutionMode: "auto" as const,
  createdAt: "",
  updatedAt: "",
};

beforeEach(() => {
  vi.stubEnv("OPENROUTER_MODEL", DEFAULT_LIVE_MODEL);
  vi.stubEnv("OPENROUTER_REASONING_EFFORT", undefined);
  vi.stubEnv("NARRATIVE_EVAL_SUITE_ID", undefined);
  vi.stubEnv("NARRATIVE_EVAL_CASE_ID", undefined);
  vi.stubEnv("NARRATIVE_EVAL_LIMIT", undefined);
  vi.stubEnv("NARRATIVE_EVAL_EVIDENCE_MODE", undefined);
  publishCurrentProjectId(project.id);
  useWorkspaceStore.setState({ activeWorkspacePath: "test" });
  setCurrentWorkspaceIdentity({ path: "test", openRevision: 1 });
  useProjectStore.setState({
    currentProjectId: project.id,
    projects: [project],
  });
  useTreeStore.setState({ projectId: project.id });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: DEFAULT_LIVE_MODEL,
    },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  useAiSettingsStore.setState(useAiSettingsStore.getInitialState(), true);
  useTreeStore.setState(useTreeStore.getInitialState(), true);
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

type Args = Record<string, unknown>;

const lunaWire = wireCases.filter((row) =>
  row.models.includes(DEFAULT_LIVE_MODEL),
);
const defaultWire = lunaWire.find(
  (row) => row.requestMaxOutputTokens == null && row.reasoningEnabled == null,
)!.wire;

function dbRows({ sql, params }: Args) {
  const query = String(sql);
  if (query.includes('from "projects"')) return [project];
  if (query.includes('from "chat_messages"')) return savedMessages;
  if (query.includes('from "codex_entries"')) {
    return (params as string[])
      .filter((id) => id !== project.id)
      .map((id) => ({
        id,
        ...(query.includes('"summary"')
          ? { summary: id === inlineCodex.id ? inlineCodex.summary : "" }
          : {}),
        contextMode: "mentioned",
      }));
  }
  return [];
}

async function productRequest(
  test: Pick<RequestCase, "product" | "surface" | "reply">,
) {
  vi.mocked(invoke).mockImplementation(async (command, args = {}) => {
    if (command === "db_execute") return { rows: dbRows(args) };
    if (command === "ai_audit_append_batch") return {};
    if (command === "send_chat_message") {
      return {
        blocks: [{ type: "text", content: test.reply ?? "ok" }],
        stopReason: "end_turn",
      };
    }
    if (command === "send_inline_ai_stream") {
      window.dispatchEvent(
        new CustomEvent("inline-ai:stream-done", {
          detail: {
            streamId: args.streamId,
            stop_reason: "end_turn",
            input_tokens: null,
            output_tokens: null,
          },
        }),
      );
      return;
    }
    throw new Error(`未対応の IPC: ${command}`);
  });
  await test.product();
  const captured = vi
    .mocked(invoke)
    .mock.calls.filter(
      ([command]) =>
        command === "send_chat_message" || command === "send_inline_ai_stream",
    );
  expect(captured).toHaveLength(1);
  const [command, args = {}] = captured[0];
  expect(command).toBe(
    test.surface.startsWith("inline_ai_stream:")
      ? "send_inline_ai_stream"
      : "send_chat_message",
  );
  const { provider, model, apiVariant } = resolveChatAuditRoute(args);
  expect(provider).toBe("openrouter");
  expect(model).toBe(DEFAULT_LIVE_MODEL);
  expect(apiVariant).not.toBe("responses");
  for (const key of [
    "temperature",
    "responseFormat",
    "response_format",
    "tools",
    "toolChoice",
    "effort",
    "thinking",
    "systemCacheSegments",
    "systemVolatileTail",
  ])
    expect(args[key] ?? null, key).toBeNull();
  const reasoning = lunaWire.find(
    (row) =>
      row.reasoningEnabled === (args.reasoningEnabled ?? undefined) &&
      row.reasoningEffort === (args.reasoningEffort ?? undefined),
  );
  if (!reasoning) throw new Error("推論指定の wire がありません");
  return {
    model,
    messages: args.messages,
    max_tokens: args.requestMaxOutputTokens ?? defaultWire.max_tokens,
    ...(reasoning.wire.reasoning
      ? { reasoning: reasoning.wire.reasoning }
      : {}),
  };
}

// live は user も含むが、自動選別は assistant のみ。送信条件の根拠はこの実際の呼び手。
const automatic = {
  surface: "自動要約",
  product: () =>
    automaticSummary(
      () =>
        !vi
          .mocked(invoke)
          .mock.calls.some(([command]) => command === "send_chat_message"),
    ),
  live: automaticSummaryArgs,
};

it("自動要約で選別された返答も、製品の呼び手から本文・予算・推論を照合する", async () => {
  vi.stubGlobal("fetch", async () => Response.error());
  checkBody(await productRequest(automatic), await liveRequest(automatic.live));
});

// 静的な能力表に Luna の推論指定はない。提供元が対応を返した場合も同じ入力で確かめる。
it.each([...chatRequests, automatic])(
  "推論対応の $surface は製品の effort を送る",
  async (test) => {
    vi.stubGlobal("fetch", async () => Response.error());
    registerDynamicModelCaps("openrouter", [
      {
        id: DEFAULT_LIVE_MODEL,
        name: DEFAULT_LIVE_MODEL,
        contextLength: 100_000,
        maxCompletionTokens: 16_000,
        supportedParameters: ["reasoning"],
      },
    ]);
    try {
      const product = await productRequest(test);
      expect(product.reasoning).toStrictEqual({ effort: "low" });
      checkBody(product, await liveRequest(test.live));
    } finally {
      registerDynamicModelCaps("openrouter", []);
    }
  },
);

it("年表の記録の見出しは本文や鍵を含まず、送信条件の変更を明示する", async () => {
  const run = chronicleLiveRun("test");
  vi.stubGlobal("fetch", async () =>
    Response.json({ choices: [{ message: { content: "ok" } }] }),
  );
  await runLiveSingleShot(...run.request("本文").args);
  expect(run.header).toStrictEqual({
    comparisonNote: "送信の条件を製品に合わせる前の結果とは、そのまま比べない",
    requestConditions: {
      temperature: null,
      route: "direct-http",
      maxTokens: defaultWire.max_tokens,
    },
  });
});

function checkBody(product: Args, live: Args) {
  expect(live).toStrictEqual(product);
}

async function liveRequest(live: RequestCase["live"]) {
  const bodies: Args[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe(OPENROUTER_ENDPOINT);
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  });
  const [user, opts] = await live();
  await runLiveSingleShot(user, {
    ...opts,
    send: { ...opts?.send, apiKey: "test" },
  });
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

it.each(Object.keys(liveFiles) as (keyof typeof liveFiles)[])(
  "%s の実送信は照合済みか対象外の依頼と過不足なく一対一で一致する",
  async (file) => {
    const expected = requests.filter((request) => request.file === file);
    const bodies: Args[] = [];
    for (const request of expected)
      bodies.push(await liveRequest(request.live));
    if (file === "singleShot.live.test.ts") {
      const matches = AI_EVAL_ROUTES.find((row) =>
        row.sourceRef.endsWith(`/${file}`),
      )!.requestMatch!;
      expect(matches.chat_stream_non_agent).toMatchObject({
        status: "照合の対象外",
      });
      bodies.push(await liveRequest(async () => [...streamingProbe]));
      expect(matches["map_branch:vs-judge"]).toMatchObject({
        status: "照合の対象外",
      });
      const cards = cardTitles.map((title) => `${title} `);
      for (const theme of vsThemes) {
        bodies.push(
          await liveRequest(async () => [...vsJudge(theme, cards, cards)]),
        );
      }
    }
    const actual = await captureLive(file);
    expect(actual).toHaveLength(bodies.length);
    for (const [index, body] of actual.entries()) {
      const matches = bodies.filter((candidate) =>
        isDeepStrictEqual(candidate, body),
      );
      expect(matches, `送信 ${index + 1}`).toHaveLength(1);
      bodies.splice(bodies.indexOf(matches[0]), 1);
    }
    expect(bodies).toHaveLength(0);
  },
);

it.each(requests)(
  "$file / $surface の製品 IPC と直接送信を照合する",
  async (test) => {
    vi.stubGlobal("fetch", vi.fn());
    const product = await productRequest(test);
    expect(fetch).not.toHaveBeenCalled();
    if (test.experimentalEffort)
      expect(product).not.toHaveProperty("reasoning");
    checkBody(
      test.experimentalEffort
        ? { ...product, reasoning: { effort: "medium" } }
        : product,
      await liveRequest(test.live),
    );
  },
);

it.each([
  { temperature: 0 },
  { max_tokens: 2 },
  { response_format: { type: "json_object" } },
  { messages: [{ role: "user", content: "質問!" }] },
])("直接送信の一か所の違いを見逃さない: %j", (change) => {
  const product = {
    messages: [{ role: "user", content: "質問" }],
    max_tokens: 1,
  };
  expect(() => checkBody(product, { ...product, ...change })).toThrow();
});
