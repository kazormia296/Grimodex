import assert from "node:assert/strict";
import { test } from "node:test";
import process from "node:process";
import { runSessionSample } from "./session.mjs";

process.env.MASTRA_OFFLINE = "true";
process.env.MASTRA_TELEMETRY_DISABLED = "1";

function xml(observations) {
  return `<observations>\nDate: 2026-05-01\n* 🟡 (09:00) ${observations}\n</observations>`;
}
const facts = "澪奈と遠矢は潮灯文庫で朝鐘、昼舟、宵灯の順に出来事を記録した。";
const sample = { index: 0, model: "local-measurement", maxTokens: 777 };

for (const [role, target] of [
  ["observer", 30_000],
  ["reflector", 40_000],
]) {
  test(`drives the SDK ${role} with the sized Japanese fixture`, async () => {
    const { TokenCounter } = await import("@mastra/memory/processors");
    let calls = 0;
    const result = await runSessionSample({
      ...sample,
      role,
      send: async (request) => {
        ++calls;
        assert.deepEqual(Object.keys(request).sort(), [
          "max_tokens",
          "messages",
          "system",
        ]);
        assert.equal(request.max_tokens, sample.maxTokens);
        assert.match(request.system, /日本語の創作小説/);
        const content = request.messages
          .map((message) => message.content)
          .join("\n");
        for (const text of ["潮灯文庫", "澪奈", "遠矢", "朝鐘", "昼舟", "宵灯"])
          assert.ok(content.includes(text));
        assert.match(
          request.system,
          role === "observer"
            ? /Your observations will be the ONLY/
            : /Your memory observation reflections will be/,
        );
        assert.ok(new TokenCounter().countString(content) >= target);
        return xml(facts);
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { names: true, chronology: true, setting: true });
  });
}

test("checks only the returned observations, with both names and ordered landmarks", async () => {
  const result = await runSessionSample({
    ...sample,
    role: "observer",
    send: async () => xml("澪奈は宵灯、昼舟、朝鐘の順に歩いた。"),
  });
  assert.deepEqual(result, { names: false, chronology: false, setting: false });
});

test("a degenerate response or provider error cannot issue a second request or expose the reply", async () => {
  const repeated = Array.from(
    { length: 120 },
    (_, i) =>
      `* 🟡 合成の極端に長い失敗本文で、同じ文章を繰り返している。番号${i % 2}`,
  ).join("\n");
  for (const reply of [
    async () => xml(repeated),
    async () => {
      throw new Error("fake private error text");
    },
  ]) {
    let calls = 0;
    await assert.rejects(
      runSessionSample({
        ...sample,
        role: "observer",
        send: async () => {
          ++calls;
          return reply();
        },
      }),
      { message: "SESSION_SAMPLE_FAILED" },
    );
    assert.equal(calls, 1);
  }
});

test("refuses SDK diagnostics before calling the provider", async () => {
  const previous = process.env.OM_DEBUG;
  process.env.OM_DEBUG = "1";
  try {
    await assert.rejects(
      runSessionSample({ ...sample, role: "observer", send: assert.fail }),
      { message: "SESSION_SDK_ENVIRONMENT" },
    );
  } finally {
    if (previous === undefined) delete process.env.OM_DEBUG;
    else process.env.OM_DEBUG = previous;
  }
});
