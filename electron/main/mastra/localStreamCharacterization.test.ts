import { createHook } from "node:async_hooks";
import { setImmediate as tick } from "node:timers/promises";
import { queryObjects } from "node:v8";

import type { LanguageModel, ModelMessage } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  loadMastraForTest,
  type MastraTestKit,
} from "./agentModel.testSupport.js";
import {
  AGENT_CALL_OPTIONS,
  AGENT_NO_RETRY_CONFIG,
  AgentModelError,
  wireToAgentUsage,
} from "./agentModelPolicy.js";

type Model = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Call = Parameters<Model["doStream"]>[0];
type Part =
  Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<
    infer P
  >
    ? P
    : never;

let kit: MastraTestKit;
let logger: typeof import("@mastra/core/logger").noopLogger;
beforeAll(async () => {
  kit = await loadMastraForTest();
  logger = (await import("@mastra/core/logger")).noopLogger;
});
afterAll(() => {
  kit.guard.restore();
  expect(kit.guard.external()).toEqual([]);
});

const start: Part = { type: "stream-start", warnings: [] };
const open: Part = { type: "text-start", id: "t" };
const text = (delta: string): Part => ({ type: "text-delta", id: "t", delta });
const end: Part = { type: "text-end", id: "t" };
const finish: Part = {
  type: "finish",
  usage: wireToAgentUsage("ollama", {}),
  finishReason: { unified: "stop", raw: "stop" },
};
const answer = [start, open, text("雨"), text("音"), end, finish];
const user = { role: "user", content: "続きは？" } as const;

function setup(
  parts: Part[] = answer,
  options: {
    instructions?: string;
    defaults?: boolean;
    fail?: Error;
    streamError?: Error;
    abortAt?: number;
  } = {},
) {
  const controller = new AbortController();
  const calls: Call[] = [];
  const state = { sent: 0, generated: 0, canceled: false };
  let called!: () => void;
  let closed!: () => void;
  const started = new Promise<void>((resolve) => {
    called = resolve;
  });
  const done = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const model: Model = {
    specificationVersion: "v4",
    provider: "grimodex-agent",
    modelId: "grimodex-agent",
    supportedUrls: {},
    async doGenerate() {
      state.generated++;
      throw new Error("逐次のみ");
    },
    async doStream(call) {
      calls.push(call);
      called();
      if (options.fail && calls.length === 1) throw options.fail;
      return {
        // モデル自身は先読みせず、要求が来るたびに次のターンで一つだけ返す。
        stream: new ReadableStream<Part>(
          {
            async pull(source) {
              await tick();
              if (state.sent === options.abortAt) controller.abort();
              if (state.sent < parts.length) {
                source.enqueue(parts[state.sent++]!);
              } else if (options.streamError) {
                source.error(options.streamError);
              } else {
                source.close();
                closed();
              }
            },
            cancel() {
              state.canceled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      };
    },
  };
  // agentRuntime の非公開 createAgent（記憶なし）と runRoundTrip の設定。
  const agent = new kit.Agent({
    id: "grimodex-main-agent",
    name: "grimodex-main-agent",
    instructions: options.instructions ?? "",
    model,
    tools: {},
    ...(!options.defaults && AGENT_NO_RETRY_CONFIG),
  });
  agent.__setLogger(logger);
  const run = (messages: ModelMessage[] = [user]) =>
    agent.stream(messages, {
      ...(!options.defaults && AGENT_CALL_OPTIONS),
      maxSteps: 1,
      abortSignal: controller.signal,
    });
  return { run, calls, state, started, done };
}

type Output = Awaited<ReturnType<ReturnType<typeof setup>["run"]>>;
async function drain(output: Output) {
  const events = [];
  for await (const chunk of output.fullStream) {
    events.push(
      chunk.type === "text-delta" || chunk.type === "reasoning-delta"
        ? [chunk.type, chunk.payload.text]
        : chunk.type,
    );
  }
  return events;
}

const prefix = ["start", "step-start"];
const suffix = ["step-finish", "finish"];
const deltas = [
  ["text-delta", "雨"],
  ["text-delta", "音"],
];
const reply = ["text-start", ...deltas, "text-end"];

describe("逐次専用モデルの stream", () => {
  it.each(["instructions", "messages"])(
    "%s の system と履歴を prompt で照合する",
    async (via) => {
      const system = {
        role: "system",
        content: `  <tag>\n${"雨の港。\n".repeat(512)}</tag>  `,
      } as const;
      const history: ModelMessage[] = [
        { role: "user", content: "朝🌅  \n" },
        { role: "user", content: "次\ud83d" },
        { role: "assistant", content: "\ude00夕方  " },
        { role: "assistant", content: "夜🌙\n" },
        { role: "user", content: " \n" },
        { role: "assistant", content: "\t " },
        { role: "user", content: "" },
        { role: "assistant", content: "" },
        user,
      ];
      const h = setup(answer, {
        instructions: via === "instructions" ? system.content : "",
      });
      await drain(
        await h.run(via === "instructions" ? history : [system, ...history]),
      );
      expect(h.calls).toHaveLength(1);
      const part = (value: string) => ({
        type: "text",
        text: value,
        providerOptions: { mastra: { createdAt: expect.any(Number) } },
      });
      expect(h.calls[0]!.prompt).toMatchObject([
        system,
        { role: "user", content: [part("朝🌅  \n")] },
        { role: "user", content: [part("次\ud83d")] },
        { role: "assistant", content: [part("\ude00夕方  "), part("夜🌙\n")] },
        { role: "assistant", content: [part("\t ")] },
        { role: "assistant", content: [part("")] },
        { role: "user", content: [part(user.content)] },
      ]);
    },
  );

  it("stream が返った後、読み始める前に doStream を一度だけ呼ぶ", async () => {
    const h = setup();
    const output = await h.run();
    expect(h.calls).toHaveLength(0);
    await h.started;
    expect(h.calls).toHaveLength(1);
    expect(await drain(output)).toEqual([...prefix, ...reply, ...suffix]);
    expect(h.calls).toHaveLength(1);
    expect(h.state.generated).toBe(0);
  });

  it("分割した絵文字も逐次届き、空の text だけが落ちる", async () => {
    const reasoning = ["考", "", "\ud83d", "\ude00"];
    const h = setup([
      start,
      { type: "reasoning-start", id: "r" },
      ...reasoning.map(
        (delta): Part => ({ type: "reasoning-delta", id: "r", delta }),
      ),
      { type: "reasoning-end", id: "r" },
      open,
      ...["花", "", "\ud83d", "\ude00", "。"].map(text),
      end,
      finish,
    ]);
    const output = await h.run();
    const seen = [];
    for await (const chunk of output.fullStream) {
      if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
        seen.push([h.state.sent, chunk.type, chunk.payload.text]);
      }
    }
    expect(seen).toEqual([
      [3, "reasoning-delta", "考"],
      [4, "reasoning-delta", ""],
      [5, "reasoning-delta", "\ud83d"],
      [6, "reasoning-delta", "\ude00"],
      [9, "text-delta", "花"],
      [11, "text-delta", "\ud83d"],
      [12, "text-delta", "\ude00"],
      [13, "text-delta", "。"],
    ]);
  });

  it("読み手が止まっても残りの断片をすべて先読みする", async () => {
    // UTF-8 で各 1024 bytes。順を識別できるよう先頭を変える。
    const backlog = Array.from(
      { length: 1024 },
      (_, i) => `${i.toString().padStart(4, "0")}${"波".repeat(340)}`,
    );
    const h = setup([
      start,
      open,
      text("先頭"),
      ...backlog.map(text),
      end,
      finish,
    ]);
    const output = await h.run();
    const seen: string[] = [];
    for await (const chunk of output.fullStream) {
      if (chunk.type !== "text-delta") continue;
      if (!seen.length) {
        expect(h.state.sent).toBe(3);
        await h.done;
        expect(h.state.sent).toBe(backlog.length + 5);
      }
      seen.push(chunk.payload.text);
    }
    expect(seen).toEqual(["先頭", ...backlog]);
  });

  it.each([
    ["最初の断片の前", 0],
    ["途中", 1],
    ["最後の断片の直後", 2],
  ] as const)(
    "%sに中止すると後続を出さず abort と finish で閉じる",
    async (_, count) => {
      // 中止と同時にもう一つ渡し、遅着した断片が混ざらないことを見る。
      const h = setup(
        [start, open, ...answer.slice(2, 2 + count), text("遅着"), end, finish],
        { abortAt: 2 + count },
      );
      const events = await drain(await h.run());
      await tick();
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]!.abortSignal?.aborted).toBe(true);
      expect(h.state).toEqual({
        sent: 3 + count,
        generated: 0,
        canceled: true,
      });
      expect(events).toEqual([
        ...prefix,
        "text-start",
        ...deltas.slice(0, count),
        "abort",
        "finish",
      ]);
    },
  );

  for (const error of [
    new Error("econnreset"),
    new AgentModelError("send-failed", "送信できません"),
  ]) {
    it.each(["throw", "error part", "controller.error"])(
      `${error.name} の %s は再送せず error の後も finish が届く`,
      async (mode) => {
        const h =
          mode === "throw"
            ? setup(answer, { fail: error })
            : setup(
                [
                  start,
                  open,
                  text("雨"),
                  ...(mode === "error part"
                    ? [{ type: "error" as const, error }]
                    : []),
                ],
                {
                  streamError: mode === "controller.error" ? error : undefined,
                },
              );
        const events = await drain(await h.run());
        expect(h.calls).toHaveLength(1);
        expect(h.state.generated).toBe(0);
        expect(events).toEqual([
          ...prefix,
          ...(mode === "throw" ? [] : ["text-start", deltas[0]]),
          "error",
          ...suffix,
        ]);
      },
    );
  }

  it("モデルが finish なしで閉じても再送せず finish が届く", async () => {
    const h = setup(answer.slice(0, -1));
    expect(await drain(await h.run())).toEqual([
      ...prefix,
      ...reply,
      ...suffix,
    ]);
    expect(h.calls).toHaveLength(1);
  });

  it("再試行なしの設定を外すと econnreset で再送する", async () => {
    const h = setup(answer, { fail: new Error("econnreset"), defaults: true });
    expect(await drain(await h.run())).toEqual([
      ...prefix,
      "step-finish",
      "step-start",
      ...reply,
      ...suffix,
    ]);
    expect(h.calls).toHaveLength(2);
    expect(h.state.generated).toBe(0);
  });

  async function releaseOutput() {
    const h = setup();
    const output = await h.run();
    const refs = [new WeakRef<object>(output)];
    for await (const chunk of output.fullStream) {
      if (chunk.type === "text-delta") refs.push(new WeakRef(chunk));
    }
    refs.push(new WeakRef(h.calls[0]!.prompt));
    return refs;
  }

  it("読み終えて output を捨てると資源、prompt、断片が残らない", async () => {
    const active = new Map<number, string>();
    const hook = createHook({
      init(id, type) {
        if (
          /^(Timeout|TCPWRAP|TLSWRAP|UDPWRAP|PIPEWRAP|WORKER|PROCESSWRAP)$/.test(
            type,
          )
        )
          active.set(id, type);
      },
      destroy(id) {
        active.delete(id);
      },
    }).enable();
    try {
      const refs = await releaseOutput();
      await tick();
      await tick();
      expect([...active.values()]).toEqual([]);
      // 同じターンの WeakRef は回収されない。ターンを進めた後、V8 の全 GC を伴う照会を行う。
      queryObjects(kit.Agent, { format: "count" });
      expect(refs.map((ref) => ref.deref() === undefined)).toEqual([
        true,
        true,
        true,
        true,
      ]);
    } finally {
      hook.disable();
    }
  });
});
