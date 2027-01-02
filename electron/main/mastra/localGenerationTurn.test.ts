import { createHook } from "node:async_hooks";
import { getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { queryObjects } from "node:v8";
import { afterAll, beforeAll, expect, expectTypeOf, it, vi } from "vitest";
import {
  loadMastraForTest,
  type MastraTestKit,
} from "./agentModel.testSupport.js";
import { AGENT_NO_RETRY_CONFIG } from "./agentModelPolicy.js";
import type {
  LocalNative,
  LocalDelta,
  LocalMessage,
  LocalModel,
} from "./localGenerationTurn.js";

let kit: MastraTestKit;
let prepare: typeof import("./agentRuntime.js").prepareLocalGeneration;
let local: typeof import("./localGenerationTurn.js");
beforeAll(async () => {
  kit = await loadMastraForTest();
  ({ prepareLocalGeneration: prepare } = await import("./agentRuntime.js"));
  local = await import("./localGenerationTurn.js");
});
afterAll(() => {
  kit.guard.restore();
  expect(kit.guard.external()).toEqual([]);
});

const messages: LocalMessage[] = [
  { role: "system", content: "  <tag>\n港</tag>  " },
  { role: "user", content: "朝🌅  \n" },
  { role: "user", content: "次" },
  { role: "assistant", content: "夕方  " },
  { role: "assistant", content: "夜🌙\n" },
  { role: "user", content: " \n" },
  { role: "assistant", content: "\t " },
  { role: "user", content: "" },
  { role: "assistant", content: "" },
  { role: "user", content: "続きは？" },
];
const text = (value: string): LocalDelta => ({ type: "text", value });
const thinking = (value: string): LocalDelta => ({ type: "thinking", value });
const success = { type: "end", state: "succeeded", code: "stop" } as const;
const failure = { type: "end", state: "failed", code: "failed" } as const;
const cancelled = {
  type: "end",
  state: "cancelled",
  code: "cancelled",
} as const;
function rig(
  parts: Awaited<ReturnType<LocalNative["read"]>>[] = [text("雨"), success],
) {
  const abort = new AbortController();
  const seen: LocalDelta[] = [];
  const native = {
    copy: vi.fn<LocalNative["copy"]>(async () => structuredClone(messages)),
    decide: vi.fn<LocalNative["decide"]>(async () => true),
    cancel: vi.fn<LocalNative["cancel"]>(async () => {}),
    read: vi.fn<LocalNative["read"]>(async () => {
      const part = parts.shift();
      if (!part) throw new Error("overread");
      return part;
    }),
  };
  const show = vi.fn(async (part: LocalDelta) => {
    seen.push(part);
  });
  return { native, abort, signal: abort.signal, show, seen };
}

it("準備は空だけを受け、記憶も道具も題名も使わず一度だけ進める", async () => {
  expectTypeOf<Parameters<typeof prepare>>().toEqualTypeOf<
    [features?: Record<string, never>]
  >();
  expectTypeOf<
    keyof Parameters<Awaited<ReturnType<typeof prepare>>>[0]
  >().toEqualTypeOf<"native" | "signal" | "show">();
  const parts = [
    thinking("考"),
    thinking(""),
    thinking("\ud83d"),
    thinking("\ude00"),
    text("  <tag>"),
    text(""),
    text("\ud83d"),
    text("\ude00\n "),
    thinking("次"),
    text("夜"),
  ];
  const h = rig([...parts, success]);
  const stream = vi.spyOn(kit.Agent.prototype, "stream");
  const title = vi.spyOn(kit.Agent.prototype, "generateTitleFromUserMessage");
  const { NativeMemoryStorage } = await import("./nativeMemoryStorage.js");
  const storage = vi.spyOn(NativeMemoryStorage.prototype, "getProjectResource");
  const tools = vi.spyOn(
    await import("./agentToolAdapter.js"),
    "createMastraAgentTools",
  );
  try {
    const run = await prepare({});
    expect(stream).not.toHaveBeenCalled();
    const result = run(h);
    await expect(run(h)).rejects.toMatchObject({ isRetryable: false });
    expect(await result).toMatchObject({
      state: "succeeded",
      code: "stop",
      mismatch: false,
    });
    expect(h.native.copy.mock.calls).toEqual([[1]]);
    expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
    expect(h.native.cancel).not.toHaveBeenCalled();
    expect(h.seen).toEqual(parts.filter((p) => p.value));
    expect(stream).toHaveBeenCalledTimes(1);
    const agent = stream.mock.contexts[0];
    expect.assert(agent instanceof kit.Agent);
    expect(agent.hasOwnMemory()).toBe(false);
    expect(await agent.listTools()).toEqual({});
    expect(stream.mock.calls[0]!.at(1)).toEqual({
      maxSteps: 1,
      toolCallConcurrency: 1,
      maxProcessorRetries: 0,
      abortSignal: expect.any(AbortSignal),
    });
    expect(title).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    expect(tools).not.toHaveBeenCalled();
  } finally {
    storage.mockRestore();
    tools.mockRestore();
    stream.mockRestore();
    title.mockRestore();
  }
});

type Call = Parameters<LocalModel["doStream"]>[0];
type Part =
  Awaited<ReturnType<LocalModel["doStream"]>>["stream"] extends ReadableStream<
    infer P
  >
    ? P
    : never;

// 本物の Agent とモデルの間だけを差し替える。
async function instrument(
  intercept: (
    model: LocalModel,
    call: Call,
  ) => ReturnType<LocalModel["doStream"]>,
  defaults = false,
) {
  const logger = (await import("@mastra/core/logger")).noopLogger;
  return local.createLocalTurn(async (model) => {
    const agent = new kit.Agent({
      id: "local",
      name: "local",
      instructions: "",
      model: { ...model, doStream: (call: Call) => intercept(model, call) },
      ...(!defaults && AGENT_NO_RETRY_CONFIG),
    });
    agent.__setLogger(logger);
    if (defaults) {
      const stream = agent.stream.bind(agent);
      agent.stream = ((
        input: Parameters<typeof stream>[0],
        options?: { abortSignal: AbortSignal },
      ) =>
        stream(input, {
          abortSignal: options?.abortSignal,
          maxSteps: 1,
        })) as typeof agent.stream;
    }
    return agent;
  });
}

const refused = {
  name: "AgentModelError",
  message: "LOCAL_TURN_REFUSED",
  kind: "send-failed",
  isRetryable: false,
  origin: undefined,
};

const user = { role: "user", content: "次" };
it.each([
  ["空の配列", []],
  ["空白だけの user", [{ role: "user", content: " \n\t" }]],
  ["system だけ", [{ role: "system", content: "指示" }]],
  ["未知の role", [user, { role: "unknown", content: "次" }]],
  ["null の content", [user, { role: "assistant", content: null }]],
  ["空の system", [{ role: "system", content: "" }, user]],
])("写しが%sなら SDK を呼ばずにやめる", async (_, copy) => {
  const h = rig();
  h.native.copy.mockResolvedValue(copy as LocalMessage[]);
  const stream = vi.spyOn(kit.Agent.prototype, "stream");
  try {
    await expect((await prepare())(h)).rejects.toMatchObject(refused);
    expect(stream).not.toHaveBeenCalled();
    expect(h.native.decide.mock.calls).toEqual([[1, "stop"]]);
    expect(h.native.read).not.toHaveBeenCalled();
  } finally {
    stream.mockRestore();
  }
});

it.each(["role", "順", "一文字", "件数"])(
  "prompt の%sが違えば一度だけやめる",
  async (mode) => {
    const h = rig();
    const run = await instrument((model, call) => {
      const p = call.prompt;
      if (mode === "role")
        p[1] = {
          role: "assistant",
          content: [{ type: "text", text: "朝🌅  \n" }],
        };
      if (mode === "順") [p[1], p[2]] = [p[2]!, p[1]!];
      if (mode === "一文字")
        p[0] = { role: "system", content: messages[0]!.content.slice(1) };
      if (mode === "件数") p.pop();
      return model.doStream(call);
    });
    await expect(run(h)).rejects.toMatchObject({ isRetryable: false });
    expect(h.native.decide.mock.calls).toEqual([[1, "stop"]]);
    expect(h.native.read).not.toHaveBeenCalled();
  },
);

it("合図の受理までは読まず、SDK が先に失敗しても Native の終端まで読む", async () => {
  const h = rig([text("前"), text("後"), success]);
  let accept!: () => void;
  h.native.decide.mockImplementation(
    () =>
      new Promise((resolve) => {
        accept = () => resolve(true);
      }),
  );
  let failed!: () => void;
  const failureSeen = new Promise<void>((resolve) => {
    failed = resolve;
  });
  const run = await instrument(async (model, call) => {
    void model.doStream(call);
    failed();
    throw new Error("sdk-failure");
  });
  const pending = run(h);
  await failureSeen;
  await tick();
  expect(h.native.read).not.toHaveBeenCalled();
  accept();
  expect(await pending).toMatchObject({ state: "succeeded", mismatch: true });
  expect(h.native.read).toHaveBeenCalledTimes(3);
  expect(h.seen).toEqual([]);
  expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
});

it("合図を断られても送信も停止も重ねない", async () => {
  const h = rig();
  h.native.decide.mockResolvedValue(false);
  await expect((await prepare())(h)).rejects.toMatchObject({
    isRetryable: false,
  });
  expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
  expect(h.native.read).not.toHaveBeenCalled();
  expect(h.native.cancel).not.toHaveBeenCalled();
});

it("送信の合図で例外が出たら一度だけ中止し、停止も読みもしない", async () => {
  const h = rig();
  h.native.decide.mockRejectedValue(new Error("decide-marker"));
  await expect((await prepare())(h)).rejects.toMatchObject(refused);
  expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
  expect(h.native.cancel).toHaveBeenCalledTimes(1);
  expect(h.native.read).not.toHaveBeenCalled();
});

it("再入と doGenerate と回の後の doStream を断る", async () => {
  const h = rig();
  const errors: unknown[] = [];
  let late!: () => void;
  const run = await instrument(async (model, call) => {
    const first = model.doStream(call);
    for (const method of [model.doStream, model.doGenerate]) {
      try {
        await method(call);
      } catch (e) {
        errors.push(e);
      }
    }
    late = async () => {
      try {
        await model.doStream(call);
      } catch (e) {
        errors.push(e);
      }
    };
    return first;
  });
  expect(await run(h)).toMatchObject({ state: "succeeded" });
  await late();
  expect(errors).toEqual(
    Array(3).fill(expect.objectContaining({ isRetryable: false })),
  );
  expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
});

it("再試行の固定を外した Agent が再入しても送るのは一度", async () => {
  const h = rig();
  let calls = 0;
  const run = await instrument(async (model, call) => {
    calls++;
    await model.doStream(call);
    throw new Error("econnreset");
  }, true);
  expect(await run(h)).toMatchObject({ state: "succeeded", mismatch: true });
  expect(calls).toBe(2);
  expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
});

it.each(["照合前", "合図直前", "合図直後", "途中", "最後"])(
  "%sの中止は段に応じて一度だけ止める",
  async (mode) => {
    const h = rig([
      text("朝"),
      text("夕"),
      mode === "最後" ? failure : cancelled,
    ]);
    const before = mode === "照合前" || mode === "合図直前";
    if (mode === "照合前") h.abort.abort();
    if (mode === "合図直後")
      h.native.decide.mockImplementation(async () => {
        h.abort.abort();
        return true;
      });
    h.show.mockImplementation(async (p) => {
      h.seen.push(p);
      if (
        (mode === "途中" && p.value === "朝") ||
        (mode === "最後" && p.value === "夕")
      )
        h.abort.abort();
    });
    const run = await instrument((model, call) => {
      if (mode === "合図直前") h.abort.abort();
      return model.doStream(call);
    });
    if (before)
      await expect(run(h)).rejects.toMatchObject({ isRetryable: false });
    else
      expect(await run(h)).toMatchObject({
        state: mode === "最後" ? "failed" : "cancelled",
      });
    expect(h.native.decide.mock.calls).toEqual([[1, before ? "stop" : "send"]]);
    expect(h.native.cancel).toHaveBeenCalledTimes(before ? 0 : 1);
    expect(h.seen.length).toBe(mode === "途中" ? 1 : mode === "最後" ? 2 : 0);
    expect(getEventListeners(h.signal, "abort")).toHaveLength(0);
  },
);

it.each([false, true])(
  "読み手の停止で上限を守り再開か中止で解ける（中止 %s）",
  async (stop) => {
    const block = "波".repeat(local.LOCAL_PENDING_LIMIT / 4);
    const parts = Array.from({ length: 12 }, (_, i) =>
      text(i + block.slice(String(i).length)),
    );
    const h = rig([...parts, success]);
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    h.show.mockImplementationOnce(async (p) => {
      h.seen.push(p);
      started();
      await waiting;
    });
    const pending = (await prepare())(h);
    await entered;
    await tick();
    expect(h.native.read).toHaveBeenCalledTimes(4);
    if (stop) h.abort.abort();
    else resume();
    expect(await pending).toMatchObject({ state: "succeeded", mismatch: stop });
    expect(h.seen).toEqual(stop ? parts.slice(0, 1) : parts);
    expect(h.native.read).toHaveBeenCalledTimes(parts.length + 1);
  },
);

it.each([success, failure, cancelled])(
  "終端の $state/$code をそのまま返す",
  async (end) => {
    const h = rig([end]);
    await expect((await prepare())(h)).resolves.toMatchObject({
      state: end.state,
      code: end.code,
    });
  },
);

it.each([
  ["succeeded", "failed"],
  ["succeeded", "cancelled"],
  ["failed", "stop"],
  ["failed", "cancelled"],
  ["cancelled", "stop"],
  ["cancelled", "failed"],
] as const)("終端の %s/%s は断る", async (state, code) => {
  const h = rig([{ type: "end", state, code }]);
  await expect((await prepare())(h)).rejects.toMatchObject(refused);
});

it("上限より大きい断片の後も進み SDK の finish で Native の失敗を上書きしない", async () => {
  const part = text("波".repeat(local.LOCAL_PENDING_LIMIT + 1));
  const h = rig([part, text("終"), failure, success]);
  expect(await (await prepare())(h)).toMatchObject({
    state: "failed",
    code: "failed",
  });
  expect(h.seen).toEqual([part, text("終")]);
  expect(h.native.read).toHaveBeenCalledTimes(3);
});

it.each(["一文字", "余分", "不足", "エラー", "結合"])(
  "SDK の%sでも Native と一致した先頭だけを進める",
  async (mode) => {
    const h = rig([thinking("考"), text("前"), text("後"), success]);
    const run = await instrument(async (model, call) => {
      const { stream } = await model.doStream(call);
      return {
        stream: stream.pipeThrough(
          new TransformStream<Part, Part>({
            transform(part, c) {
              if (part.type !== "text-delta") return c.enqueue(part);
              if (mode === "結合") {
                if (part.delta === "後") c.enqueue({ ...part, delta: "前後" });
              } else if (part.delta === "前") c.enqueue(part);
              else if (mode === "一文字") c.enqueue({ ...part, delta: "別" });
              else if (mode === "余分") c.enqueue({ ...part, delta: "後余" });
              else if (mode === "エラー")
                c.enqueue({ type: "error", error: new Error("sdk-failure") });
            },
          }),
        ),
      };
    });
    const result = await run(h);
    const value = mode === "結合" || mode === "余分" ? "前後" : "前";
    expect(h.seen[0]).toEqual(thinking("考"));
    expect(
      h.seen
        .slice(1)
        .map((p) => p.value)
        .join(""),
    ).toBe(value);
    expect(result).toEqual({
      state: "succeeded",
      code: "stop",
      mismatch: mode !== "結合",
      textUnits: value.length,
      thinkingUnits: 1,
    });
    expect(h.native.decide.mock.calls).toEqual([[1, "send"]]);
  },
);

it("写しの例外を cause にも他の欄にも入れない", async () => {
  const h = rig();
  const error = new Error("copy-marker");
  h.native.copy.mockRejectedValue(error);
  const result = await (await prepare())(h).catch((e: Error) => e);
  expect.assert(result instanceof Error);
  expect(result).not.toHaveProperty("cause");
  expect(
    [result.message, result.stack, JSON.stringify(result)].join(" "),
  ).not.toContain(error.message);
  expect(h.native.decide.mock.calls).toEqual([[1, "stop"]]);
});

it("読み口の例外は固定の error 断片で閉じ、元の error を渡さない", async () => {
  const h = rig();
  h.native.read.mockRejectedValue(new Error("native-read-marker"));
  const parts: Part[] = [];
  const run = await instrument(async (model, call) => {
    const { stream } = await model.doStream(call);
    return {
      stream: stream.pipeThrough(
        new TransformStream<Part, Part>({
          transform(part, c) {
            parts.push(part);
            c.enqueue(part);
          },
        }),
      ),
    };
  });
  const result = run(h);
  await expect(result).rejects.toMatchObject({ isRetryable: false });
  await expect(result).rejects.not.toHaveProperty("cause");
  expect(parts.at(-1)).toEqual({ type: "error", error: "LOCAL_READ_FAILED" });
  expect(h.native.cancel).toHaveBeenCalledTimes(1);
});

it("使用済みの入口を残しても写しと output と listener と timer を残さない", async () => {
  const active = new Set<number>();
  const hook = createHook({
    init(id, type) {
      if (type === "Timeout") active.add(id);
    },
    destroy(id) {
      active.delete(id);
    },
  }).enable();
  const refs: WeakRef<object>[] = [];
  const used = [];
  async function exercise(mode: string) {
    const h = rig([text("前"), mode === "失敗" ? failure : success]);
    if (mode === "例外") h.native.read.mockRejectedValue(new Error("read"));
    if (mode === "中止") h.show.mockImplementation(async () => h.abort.abort());
    const run = await prepare();
    const spy = vi.spyOn(kit.Agent.prototype, "stream");
    try {
      if (mode === "例外")
        await expect(run(h)).rejects.toMatchObject({ isRetryable: false });
      else await run(h);
      refs.push(
        new WeakRef(await h.native.copy.mock.results[0]!.value),
        new WeakRef(await spy.mock.results[0]!.value),
        new WeakRef(spy.mock.calls[0]![0] as object),
      );
      // vi.fn 自身の呼出し記録から写しを外してから、製品側の保持を調べる。
      h.native.copy.mockClear();
      expect(getEventListeners(h.signal, "abort")).toHaveLength(0);
      return run;
    } finally {
      spy.mockRestore();
    }
  }
  try {
    for (const mode of ["成功", "失敗", "中止", "例外"])
      used.push(await exercise(mode));
    await tick();
    await tick();
    expect(active.size).toBe(0);
    queryObjects(kit.Agent, { format: "count" });
    expect(refs.map((r) => r.deref() === undefined)).toEqual(
      Array(12).fill(true),
    );
    expect(used).toHaveLength(4);
  } finally {
    hook.disable();
  }
}, 60000);
