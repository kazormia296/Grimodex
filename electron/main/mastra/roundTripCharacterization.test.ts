// package.json: @mastra/core 1.83.0, ai ^7.0.112（試験時 7.0.112）
import { describe, expect, it } from "vitest";
import { loadMastraForTest } from "./agentModel.testSupport.js";

const system = { role: "system", content: " 指示\r\n次の行\t" } as const;
const other = { role: "system", content: "別の指示" } as const;
const user = { role: "user", content: " 質問\n" } as const;
const next = { role: "user", content: "続き" } as const;
const assistant = { role: "assistant", content: "返答の冒頭 " } as const;

type Message = { role: "system" | "user" | "assistant"; content: string };
const cases: {
  name: string;
  messages: Message[];
  instructions?: string;
  expected?: Message[] | "invalid system";
}[] = [
  { name: "system が一つ", messages: [system, user] },
  { name: "system が複数", messages: [system, other, user] },
  {
    name: "同文の system は一つにまとまる",
    messages: [system, { ...system }, user],
    expected: [system, user],
  },
  {
    name: "途中の system は先頭に移動",
    messages: [user, system, next],
    expected: [system, user, next],
  },
  {
    name: "離れた system は順を保ち先頭に並ぶ",
    messages: [system, user, other, next],
    expected: [system, other, user, next],
  },
  { name: "末尾の assistant", messages: [system, user, assistant] },
  {
    name: "空の system は model の前で拒否",
    messages: [{ role: "system", content: "" }, user],
    expected: "invalid system",
  },
  {
    name: "空の user は除外",
    messages: [system, { role: "user", content: "" }],
    expected: [system],
  },
  {
    name: "途中の空の user も除外",
    messages: [user, { role: "user", content: "" }, next],
    expected: [user, next],
  },
  {
    name: "末尾の空の assistant",
    messages: [user, { role: "assistant", content: "" }],
  },
  {
    name: "途中の空の assistant",
    messages: [user, { role: "assistant", content: "" }, next],
  },
  {
    name: "長い system",
    messages: [
      { role: "system", content: `始${"長文\n".repeat(20000)}終` },
      user,
    ],
  },
  { name: "連続する user", messages: [user, next] },
  { name: "空の instructions", messages: [user] },
  { name: "instructions 省略", messages: [user], instructions: undefined },
  {
    name: "空でない instructions は既存の system より前に追加",
    messages: [system, user],
    instructions: "指示文",
    expected: [{ role: "system", content: "指示文" }, system, user],
  },
];

const finish = {
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
} as const;

describe.each(["generate", "stream"] as const)("Agent.%s", (method) => {
  it.each(cases)("$name", async (test) => {
    const { Agent, guard } = await loadMastraForTest();
    const { MockLanguageModelV4, convertArrayToReadableStream } =
      await import("ai/test");
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: "text", text: "ok" }],
        warnings: [],
        ...finish,
      },
      doStream: {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "a" },
          { type: "text-delta", id: "a", delta: "ok" },
          { type: "text-end", id: "a" },
          { type: "finish", ...finish },
        ]),
      },
    });
    const config = { id: "round-trip", name: "Round trip", model };
    // 通常の Agent 設定では instructions が型上必須。省略時だけ実行時の挙動を調べる。
    const instructions = "instructions" in test ? test.instructions : "";
    const agent =
      instructions === undefined
        ? new Agent(config as typeof config & { instructions: string })
        : new Agent({ ...config, instructions });
    // Mastra の入力型へ渡す。中身は作り直さず、型だけを合わせる（試験の形は test.messages のまま）。
    const messages = structuredClone(test.messages) as Parameters<
      InstanceType<typeof Agent>["generate"]
    >[0];
    if (test.expected === "invalid system") {
      const request =
        method === "generate"
          ? agent.generate(messages)
          : agent.stream(messages);
      await expect(request).rejects.toThrow("Invalid system message format");
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(model.doStreamCalls).toHaveLength(0);
      expect(guard.external()).toEqual([]);
      return;
    }
    if (method === "generate") {
      expect((await agent.generate(messages)).text).toBe("ok");
    } else {
      const output = await agent.stream(messages);
      for await (const chunk of output.fullStream) void chunk;
      expect(await output.text).toBe("ok");
    }
    expect(guard.external()).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(method === "generate" ? 1 : 0);
    expect(model.doStreamCalls).toHaveLength(method === "stream" ? 1 : 0);
    const [call] = [...model.doGenerateCalls, ...model.doStreamCalls];
    // V4 の text part に付く作成時刻などは比較せず、メッセージと part の順・数・文字を照合する。
    expect(call.prompt).toMatchObject(
      (test.expected ?? test.messages).map(({ role, content }) => ({
        role,
        content:
          role === "system" ? content : [{ type: "text", text: content }],
      })),
    );
  });
});
