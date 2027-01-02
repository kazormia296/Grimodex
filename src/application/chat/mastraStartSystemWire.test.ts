import { describe, expect, it } from "vitest";
import { selectsCacheSystemDelivery } from "@/../electron/shared/turnPayloadFinalizer";
import {
  mastraStartSystemWire,
  sendsCacheSystemDelivery,
} from "./mastraStartSystemWire";

type Msg = { role: string; content: string };

const PROMPT = "P";
const REFERENCE = "R";
const SEGMENTS = ["S1", "S2"];

const messages: Msg[] = [
  { role: "system", content: PROMPT },
  { role: "system", content: REFERENCE },
  { role: "user", content: "Q" },
];

function wire(
  route: { provider: string; model: string | null; apiVariant: string | null },
  segments: string[] | null,
  tail: string | null,
  keeps?: boolean,
) {
  return mastraStartSystemWire(
    {
      route,
      messages,
      systemCacheSegments: segments,
      systemVolatileTail: tail,
      fallbackSystem: PROMPT,
    },
    keeps,
  );
}

const OPENAI = { provider: "openai", model: "gpt-x", apiVariant: null };
const RESPONSES = {
  provider: "openai",
  model: "gpt-x",
  apiVariant: "responses",
};
const ANTHROPIC = {
  provider: "anthropic",
  model: "claude-x",
  apiVariant: null,
};
const OPENROUTER_CLAUDE = {
  provider: "openrouter",
  model: "anthropic/claude-x",
  apiVariant: null,
};
const OPENROUTER_OTHER = {
  provider: "openrouter",
  model: "gpt-x",
  apiVariant: null,
};

describe("Mastra の開始要求の system（提供元ごとに従来の送り方と同じ）", () => {
  it("OpenAI は、区画が無ければ 2 つ目の行を本文に改行でつないで送る", () => {
    const out = wire(OPENAI, null, null);
    expect(out.messages).toEqual([
      { role: "system", content: "P\nR" },
      { role: "user", content: "Q" },
    ]);
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBeNull();
  });

  it("OpenAI の Responses は、本文に改行でつないで送る（区画は使わない）", () => {
    const out = wire(RESPONSES, SEGMENTS, null);
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBeNull();
  });

  it("Anthropic は、区画が無ければ全部の system を改行でつないだ 1 本を送る", () => {
    const out = wire(ANTHROPIC, null, null);
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBeNull();
  });

  it("Anthropic は、区画がある時は 2 つ目の行を区画の後ろへ送る", () => {
    const out = wire(ANTHROPIC, SEGMENTS, "V");
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBe("V\nR");
  });

  it("切替えが偽なら、Anthropic は区画がある時に 2 つ目の行を送らない", () => {
    const out = wire(ANTHROPIC, SEGMENTS, "V", false);
    expect(out.systemVolatileTail).toBe("V");
  });

  it("OpenRouter の Claude は、区画の時も 2 つ目の行を揮発の末尾へ回す（従来は別の system の行として送られる）", () => {
    const out = wire(OPENROUTER_CLAUDE, SEGMENTS, null);
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBe("R");
  });

  it("OpenRouter の Claude 以外は、区画の無い扱いで本文に改行でつなぐ", () => {
    const out = wire(OPENROUTER_OTHER, SEGMENTS, null);
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBeNull();
  });

  it("OpenAI で区画の値があっても、区画の送り方でなければ本文に入れる", () => {
    const out = wire(OPENAI, SEGMENTS, "V");
    expect(out.fallbackSystem).toBe("P\nR");
    expect(out.systemVolatileTail).toBe("V");
  });

  it("区画の値が全部空なら、区画の送り方でも本文に入れる", () => {
    const out = wire(ANTHROPIC, ["", ""], null, true);
    expect(out.systemVolatileTail).toBeNull();
    expect(out.fallbackSystem).toBe("P\nR");
  });

  it("空の prompt の行は文に入れず、2 つ目の行だけを送る", () => {
    const out = mastraStartSystemWire({
      route: OPENAI,
      messages: [
        { role: "system", content: "" },
        { role: "system", content: REFERENCE },
        { role: "user", content: "Q" },
      ],
      systemCacheSegments: null,
      systemVolatileTail: null,
      fallbackSystem: PROMPT,
    });
    expect(out.fallbackSystem).toBe("R");
    expect(out.messages[0]).toEqual({ role: "system", content: "R" });
  });

  it("行が無い時は、今までどおり prompt だけを送る", () => {
    const out = mastraStartSystemWire({
      route: OPENAI,
      messages: [
        { role: "system", content: PROMPT },
        { role: "user", content: "Q" },
      ],
      systemCacheSegments: null,
      systemVolatileTail: null,
      fallbackSystem: PROMPT,
    });
    expect(out.messages).toEqual([
      { role: "system", content: PROMPT },
      { role: "user", content: "Q" },
    ]);
    expect(out.fallbackSystem).toBe(PROMPT);
  });

  it("user と assistant の行は、並びのまま残す", () => {
    const out = mastraStartSystemWire({
      route: OPENAI,
      messages: [
        { role: "system", content: PROMPT },
        { role: "user", content: "u1" },
        { role: "assistant", content: "a1" },
        { role: "system", content: REFERENCE },
        { role: "user", content: "u2" },
      ],
      systemCacheSegments: null,
      systemVolatileTail: null,
      fallbackSystem: PROMPT,
    });
    expect(out.messages.map(({ role, content }) => [role, content])).toEqual([
      ["system", "P\nR"],
      ["user", "u1"],
      ["assistant", "a1"],
      ["user", "u2"],
    ]);
  });

  it("揮発の末尾が既にあれば、2 つ目の行はその後ろに改行でつなぐ", () => {
    const out = wire(OPENROUTER_CLAUDE, SEGMENTS, "V");
    expect(out.systemVolatileTail).toBe("V\nR");
  });

  it("先頭が system でなければ、行と本文を変えずに通す", () => {
    const out = mastraStartSystemWire({
      route: OPENAI,
      messages: [{ role: "user", content: "Q" }],
      systemCacheSegments: null,
      systemVolatileTail: "V",
      fallbackSystem: "F",
    });
    expect(out).toEqual({
      messages: [{ role: "user", content: "Q" }],
      fallbackSystem: "F",
      systemVolatileTail: "V",
    });
  });
});

describe("区画の送り方の条件は、最終化の条件と同じ", () => {
  const routes = [
    OPENAI,
    RESPONSES,
    ANTHROPIC,
    OPENROUTER_CLAUDE,
    OPENROUTER_OTHER,
    {
      provider: "openai-compatible",
      model: "claude-x",
      apiVariant: "responses",
    },
    { provider: "sakana", model: "claude-x", apiVariant: "responses" },
  ];
  for (const route of routes) {
    it(`${route.provider}／${route.model}／${route.apiVariant ?? "-"}`, () => {
      const shared = selectsCacheSystemDelivery({
        surface: "chat",
        toolProtocol: "openai",
        contextWindow: 1,
        ...route,
        model: route.model ?? "",
      } as unknown as Parameters<typeof selectsCacheSystemDelivery>[0]);
      expect(sendsCacheSystemDelivery(route)).toBe(shared);
    });
  }
});
