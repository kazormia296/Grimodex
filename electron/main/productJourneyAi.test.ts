import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  PRODUCT_JOURNEY_AI_ENV,
  PRODUCT_JOURNEY_AI_VERSION,
  PRODUCT_JOURNEY_CODEX_SWITCH_GATE,
  PRODUCT_JOURNEY_FOLDER_SWITCH_GATE,
  PRODUCT_JOURNEY_SNIPPET_SWITCH_GATE,
  PRODUCT_JOURNEY_STREAM_GATE_DIR_ENV,
  PRODUCT_JOURNEY_AGENT_PROJECT_SWITCH_OUTPUT,
  PRODUCT_JOURNEY_AGENT_WORKSPACE_SWITCH_OUTPUT,
  PRODUCT_JOURNEY_AUTHORITY_EARLY,
  PRODUCT_JOURNEY_AUTHORITY_LATE,
  PRODUCT_JOURNEY_AGENT_MARKER,
  PRODUCT_JOURNEY_AGENT_OUTPUT,
  shouldUseProductJourneyAi,
  wrapBackendForProductJourneyAi,
} from "./productJourneyAi.js";
import fixture from "../shared/productJourneyChronicleFixture.json" with { type: "json" };

function backendStub() {
  const events = vi.fn();
  const dbExecute = vi.fn(function (this: { identity: string }) {
    return Promise.resolve(this.identity);
  });
  const sendAgentMessage = vi.fn(async () => "native-agent-response");
  const backend = {
    identity: "native-backend",
    dbExecute,
    sendAgentMessage,
    onEvent: vi.fn((sink: (...args: unknown[]) => unknown) => {
      events.mockImplementation(sink);
    }),
  } as unknown as NapiBackendLike & { identity: string };
  return { backend, dbExecute, events, sendAgentMessage };
}

describe("product journey AI backend", () => {
  it("replaces only the nonstream Chronicle provider response and preserves native calls", async () => {
    const { backend, dbExecute } = backendStub();
    const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
    const context = fixture.rows
      .map((row, index) =>
        JSON.stringify({
          kind: "evidence",
          text: row.text,
          evidenceRef: `Erequest-${index}`,
        }),
      )
      .join("\n");
    const wire = JSON.parse(
      await wrapped.sendChatMessage(
        {
          messages: [
            {
              role: "user",
              content: `# Context Set (chronicle.prompt/1)\n--- contextId=observation-citation-window:w inputRef=citation-window:w ---\n${context}\n\n# Output (JSON only)\n{}`,
            },
          ],
          auditContext: {
            pathId: "narrative_observation_extract",
            executionId: "audit-chronicle",
          },
        },
        {},
        "",
      ),
    );
    expect(JSON.parse(wire.blocks[0].content).observations).toHaveLength(5);
    expect(wire.stopReason).toBe("end_turn");
    expect(await wrapped.dbExecute("", [], "all")).toBe("native-backend");
    expect(dbExecute).toHaveBeenCalledOnce();
    expect(
      JSON.parse(
        await wrapped.sendChatMessage(
          { auditContext: { pathId: "chat" } },
          {},
          "",
        ),
      ).blocks[0].content,
    ).toBe("Product Journey");
  });

  it.each([
    [
      "project",
      "AGENT-PROJECT-SWITCH-PROMPT",
      PRODUCT_JOURNEY_AGENT_PROJECT_SWITCH_OUTPUT,
    ],
    [
      "workspace",
      "AGENT-WORKSPACE-SWITCH-PROMPT",
      PRODUCT_JOURNEY_AGENT_WORKSPACE_SWITCH_OUTPUT,
    ],
  ])(
    "delays the deterministic Agent %s-switch response",
    async (_scope, prompt, output) => {
      vi.useFakeTimers();
      try {
        const { backend, sendAgentMessage } = backendStub();
        const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
        const [model] = JSON.parse(
          await wrapped.listAiModels!({}, {}, ""),
        ) as Array<{ id: string; supportedParameters: string[] }>;
        expect(model).toMatchObject({
          id: "product-journey-model",
          supportedParameters: ["tools"],
        });
        let settled = false;
        const response = wrapped.sendAgentMessage!(
          {
            messages: [
              {
                role: "user",
                content: prompt,
              },
            ],
            auditContext: { executionId: "agent-execution-1" },
          },
          {},
          "",
        ).then((wire) => {
          settled = true;
          return JSON.parse(wire);
        });

        await vi.advanceTimersByTimeAsync(3_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(response).resolves.toMatchObject({
          blocks: [
            {
              type: "text",
              content: output,
            },
          ],
          stopReason: "end_turn",
        });
        expect(sendAgentMessage).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("is limited to an exact non-packaged runner environment", () => {
    expect(
      shouldUseProductJourneyAi({
        isPackaged: false,
        env: { [PRODUCT_JOURNEY_AI_ENV]: PRODUCT_JOURNEY_AI_VERSION },
      }),
    ).toBe(true);
    expect(
      shouldUseProductJourneyAi({
        isPackaged: true,
        env: { [PRODUCT_JOURNEY_AI_ENV]: PRODUCT_JOURNEY_AI_VERSION },
      }),
    ).toBe(false);
    expect(
      shouldUseProductJourneyAi({
        isPackaged: false,
        env: { [PRODUCT_JOURNEY_AI_ENV]: "1" },
      }),
    ).toBe(false);
  });

  it("keeps native methods bound while replacing the provider stream", async () => {
    vi.useFakeTimers();
    try {
      const { backend, dbExecute } = backendStub();
      const wrapped = wrapBackendForProductJourneyAi(backend, true);
      expect(wrapped).not.toBeNull();
      expect(await wrapped!.dbExecute("", [], "all")).toBe("native-backend");
      expect(dbExecute).toHaveBeenCalledOnce();

      const received: Array<{ channel: string; payload: unknown }> = [];
      wrapped!.onEvent((channel, payload) => {
        received.push({
          channel: String(channel),
          payload: JSON.parse(String(payload)),
        });
      });
      const stream = wrapped!.sendChatMessageStream(
        {
          messages: [{ role: "user", content: "authority" }],
          streamId: "execution-1",
          auditContext: { executionId: "execution-1" },
        },
        {},
        "",
      );
      await vi.advanceTimersByTimeAsync(0);
      const abort = wrapped!.abortChatStream("execution-1");
      await vi.runAllTimersAsync();
      await expect(abort).resolves.toBe(true);
      await stream;

      expect(received).toEqual([
        {
          channel: "chat:stream-chunk",
          payload: {
            streamId: "execution-1",
            delta: PRODUCT_JOURNEY_AUTHORITY_EARLY,
            block_type: "text",
          },
        },
        {
          channel: "chat:stream-chunk",
          payload: {
            streamId: "execution-1",
            delta: PRODUCT_JOURNEY_AUTHORITY_LATE,
            block_type: "text",
          },
        },
        {
          channel: "chat:stream-done",
          payload: {
            streamId: "execution-1",
            stop_reason: "stopped",
            input_tokens: 1,
            output_tokens: 4,
          },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds an Agent response at the lifecycle boundary before returning its old-scope output", async () => {
    vi.useFakeTimers();
    try {
      const { backend } = backendStub();
      const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
      expect(
        JSON.parse(
          await wrapped.listAiModels!({ provider: "ollama" }, {}, ""),
        )[0],
      ).toMatchObject({
        id: "product-journey-model",
        supportedParameters: ["tools"],
      });
      let settled = false;
      const response = wrapped.sendAgentMessage!(
        {
          messages: [{ role: "user", content: PRODUCT_JOURNEY_AGENT_MARKER }],
          auditContext: { executionId: "agent-authority-1" },
        },
        {},
        "",
      ).then((wire) => {
        settled = true;
        return JSON.parse(wire);
      });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await response).blocks[0].content).toBe(
        PRODUCT_JOURNEY_AGENT_OUTPUT,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the native backend unchanged when disabled", () => {
    const { backend } = backendStub();
    expect(wrapBackendForProductJourneyAi(backend, false)).toBe(backend);
    expect(wrapBackendForProductJourneyAi(null, true)).toBeNull();
  });

  it("aborts an active Agent send and settles its owner", async () => {
    vi.useFakeTimers();
    try {
      const { backend } = backendStub();
      const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
      const executionId = "agent-abort-active";
      const response = wrapped.sendAgentMessage!(
        {
          messages: [{ role: "user", content: "AGENT-PROJECT-SWITCH-PROMPT" }],
          auditContext: { executionId },
        },
        {},
        "",
      );
      const rejection = expect(response).rejects.toThrow(
        "AI_REQUEST_STOPPED_BY_USER",
      );

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(wrapped.abortChatStream(executionId)).resolves.toBe(true);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles an Agent switch held by its execution-id gate", async () => {
    const gateDir = await mkdtemp(path.join(os.tmpdir(), "agent-gate-"));
    vi.stubEnv(PRODUCT_JOURNEY_STREAM_GATE_DIR_ENV, gateDir);
    try {
      const { backend } = backendStub();
      const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
      const executionId = "agent-switch-gated";
      const response = wrapped.sendAgentMessage!(
        {
          messages: [{ role: "user", content: "AGENT-PROJECT-SWITCH-PROMPT" }],
          auditContext: { executionId },
        },
        {},
        "",
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      await expect(wrapped.abortChatStream(executionId)).resolves.toBe(true);
      await expect(response).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");
    } finally {
      vi.unstubAllEnvs();
      await rm(gateDir, { recursive: true, force: true });
    }
  });

  it("rejects an Agent send immediately when its execution id was aborted first", async () => {
    vi.useFakeTimers();
    try {
      const { backend } = backendStub();
      const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
      const executionId = "agent-abort-before-register";

      await expect(wrapped.abortChatStream(executionId)).resolves.toBe(false);
      await expect(
        wrapped.sendAgentMessage!(
          {
            messages: [
              { role: "user", content: "AGENT-PROJECT-SWITCH-PROMPT" },
            ],
            auditContext: { executionId },
          },
          {},
          "",
        ),
      ).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes an abort-before-register tombstone without emitting chunks", async () => {
    const { backend } = backendStub();
    const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
    const received: Array<{ channel: string; payload: unknown }> = [];
    wrapped.onEvent((channel, payload) => {
      received.push({
        channel: String(channel),
        payload: JSON.parse(String(payload)),
      });
    });

    await expect(wrapped.abortChatStream("future-stream")).resolves.toBe(false);
    await wrapped.sendChatMessageStream(
      {
        messages: [{ role: "user", content: "never dispatched" }],
        streamId: "future-stream",
        auditContext: { executionId: "future-stream" },
      },
      {},
      "",
    );

    expect(received).toEqual([
      {
        channel: "chat:stream-done",
        payload: {
          streamId: "future-stream",
          stop_reason: "stopped",
          input_tokens: null,
          output_tokens: null,
        },
      },
    ]);
  });
  describe("switch stream gates", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function gatedStream() {
      const gateDir = await mkdtemp(path.join(os.tmpdir(), "stream-gate-"));
      vi.stubEnv(PRODUCT_JOURNEY_STREAM_GATE_DIR_ENV, gateDir);
      const { backend } = backendStub();
      const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
      const received: string[] = [];
      wrapped.onEvent((channel) => {
        received.push(String(channel));
      });
      let settled = false;
      const stream = wrapped
        .sendChatMessageStream(
          {
            messages: [{ role: "user", content: "CODEX-CHAT-SWITCH-1" }],
            streamId: "gated-1",
            auditContext: { executionId: "gated-1" },
          },
          {},
          "",
        )
        .then(() => {
          settled = true;
        });
      return { gateDir, wrapped, received, stream, isSettled: () => settled };
    }

    it("keeps the stream pending past the boundary delay until the gate file appears", async () => {
      const { gateDir, received, stream, isSettled } = await gatedStream();
      try {
        // 4 秒の既定 delay を十分に越えても完了しない。
        await new Promise((resolve) => setTimeout(resolve, 4_500));
        expect(isSettled()).toBe(false);
        expect(received).toEqual(["chat:stream-chunk"]);
        await writeFile(
          path.join(gateDir, PRODUCT_JOURNEY_CODEX_SWITCH_GATE),
          "release\n",
        );
        await stream;
        expect(received).toEqual([
          "chat:stream-chunk",
          "chat:stream-chunk",
          "chat:stream-done",
        ]);
      } finally {
        await rm(gateDir, { recursive: true, force: true });
      }
    }, 15_000);

    it("ends a gated stream immediately when it is aborted", async () => {
      const { gateDir, wrapped, stream } = await gatedStream();
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await expect(wrapped.abortChatStream("gated-1")).resolves.toBe(true);
        await stream;
      } finally {
        await rm(gateDir, { recursive: true, force: true });
      }
    });

    it("holds lifecycle-switch streams by execution id until abort", async () => {
      const gateDir = await mkdtemp(path.join(os.tmpdir(), "stream-gate-"));
      vi.stubEnv(PRODUCT_JOURNEY_STREAM_GATE_DIR_ENV, gateDir);
      try {
        const { backend } = backendStub();
        const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
        wrapped.onEvent(() => {});
        let settled = false;
        const executionId = "project-switch-gated";
        const stream = wrapped
          .sendChatMessageStream(
            {
              messages: [
                { role: "user", content: "PROJECT-CHAT-AUTHORITY-JOURNEY-1" },
              ],
              streamId: executionId,
              auditContext: { executionId },
            },
            {},
            "",
          )
          .then(() => {
            settled = true;
          });

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(settled).toBe(false);
        await expect(wrapped.abortChatStream(executionId)).resolves.toBe(true);
        await stream;
        expect(settled).toBe(true);
      } finally {
        await rm(gateDir, { recursive: true, force: true });
      }
    });

    it.each([
      ["FOLDER-CHAT-SWITCH-1", PRODUCT_JOURNEY_FOLDER_SWITCH_GATE],
      ["SNIPPET-CHAT-SWITCH-1", PRODUCT_JOURNEY_SNIPPET_SWITCH_GATE],
    ])(
      "keeps the %s stream pending until its own gate file appears",
      async (prompt, gateName) => {
        const gateDir = await mkdtemp(path.join(os.tmpdir(), "stream-gate-"));
        vi.stubEnv(PRODUCT_JOURNEY_STREAM_GATE_DIR_ENV, gateDir);
        try {
          const { backend } = backendStub();
          const wrapped = wrapBackendForProductJourneyAi(backend, true)!;
          wrapped.onEvent(() => {});
          let settled = false;
          const stream = wrapped
            .sendChatMessageStream(
              {
                messages: [{ role: "user", content: prompt }],
                streamId: "scope-gated",
                auditContext: { executionId: "scope-gated" },
              },
              {},
              "",
            )
            .then(() => {
              settled = true;
            });

          // 4 秒の既定 delay を越えても、ほかの切替の合図があっても完了しない。
          await writeFile(
            path.join(gateDir, PRODUCT_JOURNEY_CODEX_SWITCH_GATE),
            "release\n",
          );
          await new Promise((resolve) => setTimeout(resolve, 4_500));
          expect(settled).toBe(false);
          await writeFile(path.join(gateDir, gateName), "release\n");
          await stream;
          expect(settled).toBe(true);
        } finally {
          await rm(gateDir, { recursive: true, force: true });
        }
      },
      15_000,
    );
  });
});
