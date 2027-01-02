import type { Agent } from "@mastra/core/agent";
import type { LanguageModel, ModelMessage } from "ai";
import {
  AGENT_CALL_OPTIONS,
  AgentModelError,
  wireToAgentUsage,
} from "./agentModelPolicy.js";

export type LocalModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type LocalAgent = Pick<InstanceType<typeof Agent>, "stream">;
type Call = Parameters<LocalModel["doStream"]>[0];
type Part =
  Awaited<ReturnType<LocalModel["doStream"]>>["stream"] extends ReadableStream<
    infer P
  >
    ? P
    : never;
export type LocalMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};
export type LocalDelta = { type: "text" | "thinking"; value: string };
type End = {
  type: "end";
  state: "succeeded" | "failed" | "cancelled";
  code: "stop" | "failed" | "cancelled";
};
export interface LocalNative {
  copy(step: 1): Promise<readonly LocalMessage[]>;
  decide(step: 1, decision: "send" | "stop"): Promise<boolean>;
  read(): Promise<LocalDelta | End>;
  cancel(): Promise<void>;
}
interface Input {
  native: LocalNative;
  signal: AbortSignal;
  show(part: LocalDelta): Promise<void>;
}

// 仮に Native の一回分程度。UTF-16 単位で両列を合算し、実測後に決める。
export const LOCAL_PENDING_LIMIT = 64 * 1024;
const refused = () => new AgentModelError("send-failed", "LOCAL_TURN_REFUSED");

function normalize(messages: readonly LocalMessage[]) {
  const system: LocalMessage[] = [];
  const history: LocalMessage[] = [];
  for (const { role, content } of messages) {
    if (role === "system") system.push({ role, content });
    else if (role === "user" ? content.trim() : content) {
      const last = history.at(-1);
      if (role === "assistant" && last?.role === role) last.content += content;
      else history.push({ role, content });
    }
  }
  return [...system, ...history];
}

function samePrompt(expected: readonly LocalMessage[], prompt: Call["prompt"]) {
  const actual: LocalMessage[] = [];
  for (const { role, content } of prompt) {
    if (role === "tool") return false;
    if (role === "system") actual.push({ role, content });
    else {
      let text = "";
      for (const part of content) {
        if (part.type !== "text") return false;
        text += part.text;
      }
      actual.push({ role, content: text });
    }
  }
  const normalized = normalize(actual);
  return (
    expected.length === normalized.length &&
    expected.every(
      ({ role, content }, i) =>
        role === normalized[i]?.role && content === normalized[i]?.content,
    )
  );
}

class Turn {
  private phase: "waiting" | "stopped" | "sent" = "waiting";
  private expected: LocalMessage[] = [];
  private readonly sdk = new AbortController();
  private pending = { text: "", thinking: "" };
  private textUnits = 0;
  private thinkingUnits = 0;
  private mismatch = false;
  private detached = false;
  private streamCancelled = false;
  private wake?: () => void;
  private releaseShow?: () => void;
  private release?: Promise<void>;
  private pump?: Promise<End | undefined>;
  private stopping?: Promise<unknown>;
  private readonly native: LocalNative;
  private readonly signal: AbortSignal;
  constructor(private readonly input: Input) {
    this.native = input.native;
    this.signal = input.signal;
  }
  private get pendingSize() {
    return this.pending.text.length + this.pending.thinking.length;
  }

  private detach() {
    if (this.pendingSize) this.mismatch = true;
    this.detached = true;
    this.pending.text = this.pending.thinking = "";
    this.wake?.();
    this.releaseShow?.();
  }

  private stop() {
    if (this.phase !== "waiting") return;
    this.phase = "stopped";
    this.stopping = Promise.resolve()
      .then(() => this.native.decide(1, "stop"))
      .catch(() => false);
  }

  private cancel() {
    this.stopping ??= Promise.resolve()
      .then(() => this.native.cancel())
      .catch(() => undefined);
  }

  private abort = () => {
    if (this.phase === "sent") this.cancel();
    else this.stop();
    this.detach();
    this.sdk.abort();
  };

  async stream(call: Call) {
    if (this.phase !== "waiting") throw refused();
    if (
      !samePrompt(this.expected, call.prompt) ||
      this.signal.aborted ||
      call.abortSignal?.aborted
    ) {
      this.stop();
      throw refused();
    }
    // await より前に閉じる。断りも再入も同じ合図を再使用できない。
    this.phase = "sent";
    const stream = this.open();
    this.release = stream.then(
      () => undefined,
      () => undefined,
    );
    return stream;
  }

  private async open() {
    let accepted: boolean;
    try {
      accepted = await this.native.decide(1, "send");
    } catch {
      // 受理後の例外かもしれない。停止の合図は重ねない。
      this.cancel();
      throw refused();
    }
    if (!accepted) throw refused();
    return {
      stream: new ReadableStream<Part>({
        start: (controller) => {
          this.pump = this.read(controller);
        },
        cancel: () => {
          this.streamCancelled = true;
          this.detach();
        },
      }),
    };
  }

  // 読み手は一つ。SDK が先に閉じた後も終端まで読み捨てる。
  private async read(controller: ReadableStreamDefaultController<Part>) {
    let open: "text" | "reasoning" | undefined;
    const closePart = () => {
      if (open) controller.enqueue({ type: `${open}-end`, id: open });
    };
    try {
      controller.enqueue({ type: "stream-start", warnings: [] });
      for (;;) {
        while (this.pendingSize >= LOCAL_PENDING_LIMIT) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
          this.wake = undefined;
        }
        const part = await this.native.read();
        if (part.type === "end") {
          if (!this.detached) {
            closePart();
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: wireToAgentUsage("ollama", {}),
            });
          }
          return part;
        }
        if (!part.value) continue;
        if (this.detached) {
          this.mismatch = true;
          continue;
        }
        this.pending[part.type] += part.value;
        const kind = part.type === "text" ? "text" : "reasoning";
        if (open !== kind) {
          closePart();
          open = kind;
          controller.enqueue({ type: `${kind}-start`, id: kind });
        }
        controller.enqueue({
          type: `${kind}-delta`,
          id: kind,
          delta: part.value,
        });
      }
    } catch {
      this.cancel();
      if (!this.detached)
        controller.enqueue({ type: "error", error: "LOCAL_READ_FAILED" });
      this.detach();
      return undefined;
    } finally {
      if (!this.streamCancelled) controller.close();
    }
  }

  private async confirm(type: LocalDelta["type"], value: string) {
    const pending = this.pending[type];
    let length = 0;
    while (length < value.length && value[length] === pending[length]) length++;
    if (length) {
      const confirmed = pending.slice(0, length);
      const interrupted = new Promise<void>((resolve) => {
        this.releaseShow = resolve;
      });
      await Promise.race([
        this.input.show({ type, value: confirmed }),
        interrupted,
      ]);
      this.releaseShow = undefined;
      if (this.detached) return;
      if (type === "text") this.textUnits += length;
      else this.thinkingUnits += length;
      this.pending[type] = this.pending[type].slice(length);
      this.wake?.();
    }
    if (length !== value.length) {
      this.mismatch = true;
      this.detach();
    }
  }

  async run(agent: LocalAgent) {
    this.signal.addEventListener("abort", this.abort, { once: true });
    try {
      if (this.signal.aborted) {
        this.abort();
        throw refused();
      }
      const messages = (await this.native.copy(1)).map(({ role, content }) => {
        if (
          !["system", "user", "assistant"].includes(role) ||
          typeof content !== "string" ||
          (role === "system" && content === "")
        )
          throw refused();
        return { role, content };
      });
      this.expected = normalize(messages);
      if (this.signal.aborted || !this.expected.some((m) => m.role === "user"))
        throw refused();
      const sdkMessages: ModelMessage[] = messages;
      const output = await agent.stream(sdkMessages, {
        ...AGENT_CALL_OPTIONS,
        maxSteps: 1,
        abortSignal: this.sdk.signal,
      });
      for await (const chunk of output.fullStream) {
        if (this.detached) continue;
        if (chunk.type === "error") {
          this.mismatch = true;
          this.detach();
        }
        if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
          await this.confirm(
            chunk.type === "text-delta" ? "text" : "thinking",
            chunk.payload.text,
          );
        }
      }
    } catch {
      this.mismatch = true;
    } finally {
      this.expected = [];
      this.stop();
      this.detach();
    }
    try {
      // SDK が合図の受理を待たずに中止しても、受理済みなら終端を待つ。
      await this.release;
      const end = await this.pump;
      if (!end) throw refused();
      const { state, code } = end;
      if (
        !(state === "succeeded" && code === "stop") &&
        !(state === "failed" && code === "failed") &&
        !(state === "cancelled" && code === "cancelled")
      )
        throw refused();
      return {
        state,
        code,
        mismatch: this.mismatch,
        textUnits: this.textUnits,
        thinkingUnits: this.thinkingUnits,
      };
    } finally {
      this.signal.removeEventListener("abort", this.abort);
      await this.stopping;
    }
  }
}

export async function createLocalTurn(
  build: (model: LocalModel) => Promise<LocalAgent>,
) {
  let current: Turn | undefined;
  let agent: LocalAgent | undefined;
  try {
    agent = await build({
      specificationVersion: "v4",
      provider: "grimodex-local",
      modelId: "grimodex-local",
      supportedUrls: {},
      async doGenerate() {
        throw refused();
      },
      async doStream(call) {
        try {
          if (current) return await current.stream(call);
        } catch {
          /* Native の例外は SDK に渡さない。 */
        }
        throw refused();
      },
    });
  } catch {
    throw refused();
  }
  return async (input: Input) => {
    if (!agent) throw refused();
    const ready = agent;
    agent = undefined;
    current = new Turn(input);
    try {
      return await current.run(ready);
    } catch {
      throw refused();
    } finally {
      current = undefined;
    }
  };
}
