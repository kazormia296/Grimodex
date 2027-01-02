import assert from "node:assert/strict";
import { inspect } from "node:util";
import { createMastraAgentLoader } from "../mastraAgentLoader.js";
import { installNetworkGuard } from "./agentModel.testSupport.js";
import type {
  LocalMessage,
  LocalModel,
  LocalNative,
} from "./localGenerationTurn.js";

// Vitest の console 捕捉の外で、元の出力先もそのまま使う。
const marker = "LOCAL_PROBE_";
const origin = () => new Error(marker + "exception");
function clean(value: unknown) {
  assert(
    !inspect(value, {
      depth: null,
      showHidden: true,
      maxStringLength: null,
      maxArrayLength: null,
    }).includes(marker),
  );
}

async function probe() {
  const guard = installNetworkGuard();
  const runtime = await createMastraAgentLoader({ isOpen: () => true }).load();
  const { Agent, prepareLocalGeneration } =
    runtime as typeof import("./agentRuntime.js");
  const original = Agent.prototype.stream;
  let mode = "";
  let streamed: boolean;
  let modelFailures = 0;
  let hooked = false;
  const setLogger = Agent.prototype.__setLogger;
  Agent.prototype.__setLogger = function (logger) {
    logger.error(marker + "logger", { error: origin() });
    return setLogger.call(this, logger);
  };
  Agent.prototype.stream = async function (
    this: InstanceType<typeof Agent>,
    ...args: Parameters<typeof original>
  ) {
    streamed = true;
    assert(!this.hasOwnMemory());
    assert.deepEqual(await this.listTools(), {});
    if (mode === "sdk") throw new Error(marker + "sdk");
    // getModel は毎回別のラッパーを返す。子プロセス内だけでその呼び口を観測する。
    if (!hooked) {
      hooked = true;
      const prototype: LocalModel = Object.getPrototypeOf(
        await this.getModel(),
      );
      const stream = prototype.doStream;
      prototype.doStream = async function (call) {
        if (mode === "prompt") call.prompt.pop();
        try {
          return await stream.call(this, call);
        } catch (error) {
          clean(error);
          modelFailures++;
          throw error;
        }
      };
    }
    return original.apply(this, args);
  } as typeof original;
  const invalid: Record<string, unknown> = {
    emptySystem: { role: "system", content: "" },
    unknownRole: { role: "unknown", content: marker + "role" },
    nullContent: { role: "assistant", content: null },
  };
  for (mode of [
    ...Object.keys(invalid),
    "success",
    "failed",
    "copy",
    "prompt",
    "reject",
    "send",
    "read",
    "cancel",
    "show",
    "sdk",
  ]) {
    streamed = false;
    const bad = invalid[mode];
    const run = await prepareLocalGeneration();
    const abort = new AbortController();
    const parts = ["thinking", "text"] as const;
    let i = 0;
    let sent = 0;
    const native: LocalNative = {
      async copy() {
        if (mode === "copy") throw origin();
        const user: LocalMessage = { role: "user", content: marker + "prompt" };
        return bad ? [bad as LocalMessage, user] : [user];
      },
      async decide(_, decision) {
        if (decision === "send") sent++;
        if (mode === "send" || mode === "copy") throw origin();
        return mode !== "reject";
      },
      async read() {
        const type = parts[i++];
        if (type) return { type, value: marker + type };
        if (mode === "read") throw origin();
        const end =
          mode === "failed"
            ? ({ state: "failed", code: "failed" } as const)
            : ({ state: "succeeded", code: "stop" } as const);
        return { type: "end", ...end, reason: marker + "reason" };
      },
      async cancel() {
        throw origin();
      },
    };
    const result = await run({
      native,
      signal: abort.signal,
      async show() {
        if (mode === "cancel") abort.abort(origin());
        if (mode === "show") throw origin();
      },
    }).catch((error: unknown) => {
      clean(error);
      return null;
    });
    clean(result);
    if (bad) {
      assert.equal(streamed, false);
      assert.equal(sent, 0);
      assert.equal(result, null);
      continue;
    }
    assert.equal(sent, ["prompt", "copy", "sdk"].includes(mode) ? 0 : 1);
    assert.equal(
      result === null,
      ["copy", "prompt", "reject", "send", "read", "sdk"].includes(mode),
    );
    if (mode === "success") assert.equal(result?.mismatch, false);
  }
  assert.equal(modelFailures, 3);
  assert.deepEqual(guard.external(), []);
  guard.restore();
  process.stdout.write("ok\n");
}
void probe();
