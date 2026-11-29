import { createHash } from "node:crypto";
import process from "node:process";
import { fixtureReference, referenceHash } from "./fixture-reference.mjs";
import { ReadableStream } from "node:stream/web";

import instruction from "../../../electron/main/mastra/observationInstructionJa.json" with { type: "json" };

const MESSAGE_TOKENS = 30_000;
const OBSERVATION_TOKENS = 40_000;
const START = Date.UTC(2026, 4, 1);

const scenes = ["桟橋", "渡し場", "水門", "石段", "坂道", "屋根裏", "展望台"];
const clues = [
  "水位の目盛り",
  "帆船の記章",
  "石工の印",
  "古い時刻表",
  "印刷所の活字",
  "欠けた錠前",
  "風向の記録",
  "折れた物差し",
];
const actions = [
  "写しを取る",
  "筆跡を比べる",
  "地図の余白に記す",
  "持ち主に返す",
  "読み方を尋ねる",
];

// The observer sees manuscript conversations. The reflector sees synthetic notes from
// the same story, as if earlier observation cycles had already committed them.
function scene(index, row, cast) {
  const place = scenes[(row + index) % scenes.length];
  const clue = clues[(Math.floor(row / scenes.length) + index) % clues.length];
  const action =
    actions[Math.floor(row / (scenes.length * clues.length)) % actions.length];
  const [author, archivist, setting] = cast;
  return {
    question: `第${row + 1}場の相談です。${setting}の記録係${author}が${place}で見つけた${clue}を、案内人${archivist}はどう確かめますか。`,
    answer: `${archivist}は「${clue}」について「${action}」という調べ方を提案しました。${author}は${place}での見聞を手帳に残し、戻ってから${setting}で資料と照らし合わせます。`,
    note: `第${row + 1}場。${setting}の${author}が${place}で${clue}を発見。${archivist}は「${action}」と提案。${author}は現場の記録を${setting}に持ち帰った。`,
  };
}

function makeFixture(role, index, counter, threadId, resourceId) {
  const reference = fixtureReference(index);
  const [first, second] = reference.names;
  const cast = [first, second, reference.setting];
  const messages = [];
  const notes = [];
  const target = role === "observer" ? MESSAGE_TOKENS : OBSERVATION_TOKENS;
  let estimated = 0;
  function append(speaker, text) {
    if (role === "observer") {
      const id = messages.length;
      const message = {
        id: `m-${id}`,
        threadId,
        resourceId,
        role: speaker,
        createdAt: new Date(START + id * 60_000),
        content: { format: 2, parts: [{ type: "text", text }] },
      };
      messages.push(message);
      estimated += counter.countMessage(message);
    } else {
      notes.push(`* 🟡 ${text}`);
    }
  }
  append("user", reference.events[0]);
  let middle = false;
  let row = 0;
  // Count with the same SDK counter that decides whether to fire. Check every batch
  // to avoid retokenizing the whole reflector manuscript once for every sentence.
  do {
    for (let i = 0; i < 16; ++i) {
      const item = scene(index, row++, cast);
      if (role === "observer") {
        append("user", item.question);
        append("assistant", item.answer);
      } else {
        append("assistant", item.note);
      }
    }
    if (role === "reflector")
      estimated = counter.countObservations(notes.join("\n"));
    if (!middle && estimated >= target / 2) {
      append("user", reference.events[1]);
      middle = true;
    }
  } while (estimated <= target);
  append("user", reference.events[2]);
  const observations = notes.join("\n");
  const tokens =
    role === "observer"
      ? counter.countMessages(messages)
      : counter.countObservations(observations);
  if (tokens < target) throw new Error("SESSION_FIXTURE_TOO_SMALL");
  return { reference, messages, observations, tokens };
}

function textRequest(prompt, max_tokens) {
  const system = [];
  const messages = [];
  for (const message of prompt) {
    if (message.role === "system" && typeof message.content === "string") {
      system.push(message.content);
    } else if (
      (message.role === "user" || message.role === "assistant") &&
      Array.isArray(message.content) &&
      message.content.every(
        (part) => part.type === "text" && typeof part.text === "string",
      )
    ) {
      messages.push({
        role: message.role,
        content: message.content.map((part) => part.text).join("\n"),
      });
    } else {
      throw new Error("SESSION_PROMPT_NOT_TEXT");
    }
  }
  if (!system.length || !messages.length)
    throw new Error("SESSION_PROMPT_MISSING");
  return { system: system.join("\n\n"), messages, max_tokens };
}

function measuredModel(modelId, maxTokens, send) {
  let calls = 0;
  const model = {
    specificationVersion: "v3",
    provider: "session-measurement",
    modelId,
    supportedUrls: {},
    async doStream({ prompt }) {
      if (++calls !== 1) throw new Error("SESSION_REPEATED_MODEL_CALL");
      const reply = await send(textRequest(prompt, maxTokens));
      if (typeof reply !== "string" || !reply.trim())
        throw new Error("SESSION_EMPTY_MODEL_OUTPUT");
      // The parent accounts for the actual provider usage, including cache tokens.
      // The SDK requires a finish event but accepts unavailable counts.
      const usage = { inputTokens: {}, outputTokens: {} };
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "reply" },
              { type: "text-delta", id: "reply", delta: reply },
              { type: "text-end", id: "reply" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "end_turn" },
                usage,
              },
            ])
              controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
    async doGenerate() {
      throw new Error("SESSION_UNEXPECTED_GENERATE");
    },
  };
  return { model, calls: () => calls };
}

export async function runSessionSample({
  role,
  index,
  model,
  send,
  maxTokens,
  comparisonArm,
  expectedInputHash,
}) {
  if (
    (role !== "observer" && role !== "reflector") ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    typeof model !== "string" ||
    !model ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1 ||
    typeof send !== "function" ||
    (comparisonArm !== undefined &&
      comparisonArm !== "japanese" &&
      comparisonArm !== "sdk")
  ) {
    throw new Error("SESSION_INVALID_INPUT");
  }
  // OM_DEBUG installs a file logger on import. The worker supplies a clean environment.
  if (
    process.env.OM_DEBUG ||
    process.env.OM_REPRO_CAPTURE ||
    process.env.MASTRA_OFFLINE !== "true" ||
    process.env.MASTRA_TELEMETRY_DISABLED !== "1"
  ) {
    throw new Error("SESSION_SDK_ENVIRONMENT");
  }
  const [{ ObservationalMemory }, { InMemoryStore }, { Mastra }] =
    await Promise.all([
      import("@mastra/memory/processors"),
      import("@mastra/core/storage"),
      import("@mastra/core/mastra"),
    ]);
  let comparisonMismatch = false;
  try {
    const store = new InMemoryStore();
    const storage = await store.getStore("memory");
    let inputHash;
    let output;
    const bridge = measuredModel(
      model,
      maxTokens,
      comparisonArm
        ? async (request) => {
            // Compare the effective SDK request after removing only the known Japanese addition.
            // A changed SDK wrapper must be verified before the request is sent.
            const suffix = "\n\n=== CUSTOM INSTRUCTIONS ===\n\n" + instruction;
            let system = request.system;
            if (comparisonArm === "japanese") {
              if (!system.endsWith(suffix)) {
                comparisonMismatch = true;
                throw new Error("COMPARISON_INPUT_MISMATCH");
              }
              system = system.slice(0, -suffix.length);
            }
            inputHash = createHash("sha256")
              .update(JSON.stringify({ ...request, system }))
              .digest("hex");
            if (comparisonArm === "sdk" && inputHash !== expectedInputHash) {
              comparisonMismatch = true;
              throw new Error("COMPARISON_INPUT_MISMATCH");
            }
            output = await send(request);
            return output;
          }
        : send,
    );
    const om = new ObservationalMemory({
      storage,
      mastra: new Mastra({ storage: store, logger: false }),
      model: bridge.model,
      scope: "thread",
      retrieval: false,
      observation: {
        messageTokens: MESSAGE_TOKENS,
        bufferTokens: false,
        observeAttachments: false,
        maxRetries: 0,
        modelSettings: { maxOutputTokens: maxTokens },
        instruction: comparisonArm === "sdk" ? undefined : instruction,
      },
      reflection: {
        observationTokens: OBSERVATION_TOKENS,
        maxRetries: 0,
        modelSettings: { maxOutputTokens: maxTokens },
        instruction: comparisonArm === "sdk" ? undefined : instruction,
      },
    });
    const threadId = `session-${role}-${index}`;
    const resourceId = "synthetic-novel";
    const date = new Date(START);
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: "",
        createdAt: date,
        updatedAt: date,
      },
    });
    const fixture = makeFixture(
      role,
      index,
      om.getTokenCounter(),
      threadId,
      resourceId,
    );
    let result;
    if (role === "observer") {
      const observed = await om.observe({
        threadId,
        resourceId,
        messages: fixture.messages,
      });
      if (!observed.observed || observed.reflected)
        throw new Error("SESSION_OBSERVATION_MISSING");
      result = observed.record;
    } else {
      const record = await om.getOrCreateRecord(threadId, resourceId);
      await storage.updateActiveObservations({
        id: record.id,
        observations: fixture.observations,
        tokenCount: fixture.tokens,
        lastObservedAt: date,
      });
      const reflected = await om.reflect(threadId, resourceId);
      if (
        !reflected.reflected ||
        reflected.record.generationCount <= record.generationCount
      )
        throw new Error("SESSION_REFLECTION_MISSING");
      result = reflected.record;
    }
    await om.settled();
    if (bridge.calls() !== 1) throw new Error("SESSION_MODEL_CALL_COUNT");
    const text = result.activeObservations;
    const {
      names: [first, second],
      setting,
      chronology,
    } = fixture.reference;
    const [morning, noon, evening] = chronology.map((label) =>
      text.indexOf(label),
    );
    const matches = {
      names: text.includes(first) && text.includes(second),
      chronology: morning >= 0 && morning < noon && noon < evening,
      setting: text.includes(setting),
    };
    if (!comparisonArm) return matches;
    return {
      ...matches,
      comparison: {
        role,
        index,
        model,
        arm: comparisonArm,
        inputHash,
        output,
        matches,
        referenceHash: referenceHash(fixture.reference),
      },
    };
  } catch {
    // SDK parsing errors can include a sample of the model's text. The fixture is transient.
    throw new Error(
      comparisonMismatch
        ? "COMPARISON_INPUT_MISMATCH"
        : "SESSION_SAMPLE_FAILED",
    );
  }
}
