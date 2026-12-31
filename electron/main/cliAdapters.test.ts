import { describe, expect, it } from "vitest";

import {
  createClaudeManagedMcpLineScanner,
  createCliLineAdapter,
  hasClaudeManagedMcpLine,
} from "./cliAdapters.js";

const managedMcpLine =
  "You cannot use --strict-mcp-config when an enterprise MCP config is present";

describe("Claude の判定の行の走査", () => {
  it.each([
    ["行全体", managedMcpLine, true],
    [
      "前後の空白と色の指定",
      `  \u001b[1;31m${managedMcpLine}\u001b[0m \t\r`,
      true,
    ],
    ["先頭の Error:", `Error: ${managedMcpLine}`, true],
    ["別の行の間", `x\n${managedMcpLine}\ny`, true],
    [
      "行の途中の色の指定",
      `\u001b[31mYou cannot use --strict-mcp-config when an \u001b[1menterprise MCP config is present\u001b[0m`,
      true,
    ],
    ["後ろに文字が続く", `${managedMcpLine} (retry)`, false],
    ["前に文字が付く", `note ${managedMcpLine}`, false],
    ["色以外の制御列", `\u001b[2K${managedMcpLine}`, false],
    ["接頭辞だけ", "Error: ", false],
  ])("%s", (_name, text, expected) => {
    expect(hasClaudeManagedMcpLine(text)).toBe(expected);
  });

  it("chunk の境目で割れても同じ結果になる", () => {
    const scanner = createClaudeManagedMcpLineScanner();
    for (const char of `\u001b[31m  Error: ${managedMcpLine}  \u001b[0m`) {
      scanner.push(char);
    }
    scanner.finish();
    expect(scanner.matched).toBe(true);
  });

  it("長い行の後の行も判定する", () => {
    const scanner = createClaudeManagedMcpLineScanner();
    scanner.push(`${"x".repeat(200_000)}\n${managedMcpLine}`);
    scanner.finish();
    expect(scanner.matched).toBe(true);
  });
});

describe("CLI NDJSON adapters", () => {
  it("Claudeは累積textのUnicode suffixだけを出し、tool blockを無視する", () => {
    const adapter = createCliLineAdapter("claude");
    expect(
      adapter.parseLine(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "猫🐈" },
              { type: "tool_use", name: "bash", input: {} },
            ],
          },
        }),
      ),
    ).toEqual([{ type: "text", delta: "猫🐈" }]);
    expect(
      adapter.parseLine(
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "猫🐈です" }] },
        }),
      ),
    ).toEqual([{ type: "text", delta: "です" }]);
  });

  it("Claude resultからusage/stop reasonをDoneへ変換する", () => {
    const adapter = createCliLineAdapter("claude");
    expect(
      adapter.parseLine(
        JSON.stringify({
          type: "result",
          usage: { input_tokens: 42, output_tokens: 17 },
          stop_reason: "end_turn",
        }),
      ),
    ).toEqual([
      {
        type: "done",
        inputTokens: 42,
        outputTokens: 17,
        stopReason: "end_turn",
      },
    ]);
  });

  it.each([
    [false, null, "end_turn"],
    [false, "end_turn", "end_turn"],
    [false, "stop_sequence", "stop_sequence"],
    [true, "end_turn", "error"],
    [true, "stop_sequence", "error"],
    [true, "completed", "error"],
    [true, "stop", "error"],
    [true, "max_tokens", "max_tokens"],
    [true, "length", "length"],
    [true, "eos", "error"],
    [true, "missing_terminal", "error"],
    [true, null, "error"],
  ] as const)(
    "Claude result は is_error=%s、stop_reason=%s のとき %s を返す",
    (isError, reason, expected) => {
      const events = createCliLineAdapter("claude").parseLine(
        JSON.stringify({
          type: "result",
          is_error: isError,
          stop_reason: reason,
        }),
      );
      expect(events).toEqual([
        {
          type: "done",
          inputTokens: null,
          outputTokens: null,
          stopReason: expected,
          ...(isError ? { isError: true } : {}),
        },
      ]);
    },
  );

  it("Codexはmessage差分とreasoningを分離しusageを集約する", () => {
    const adapter = createCliLineAdapter("codex");
    expect(
      adapter.parseLine(
        '{"type":"item.updated","item":{"id":"m1","item_type":"assistant_message","text":"Hello"}}',
      ),
    ).toEqual([{ type: "text", delta: "Hello" }]);
    expect(
      adapter.parseLine(
        '{"type":"item.completed","item":{"id":"m1","item_type":"assistant_message","text":"Hello!"}}',
      ),
    ).toEqual([{ type: "text", delta: "!" }]);
    expect(
      adapter.parseLine(
        '{"type":"item.completed","item":{"id":"r1","item_type":"reasoning","text":"think"}}',
      ),
    ).toEqual([{ type: "thinking", delta: "think" }]);
    expect(
      adapter.parseLine(
        '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":20}}',
      ),
    ).toEqual([
      {
        type: "done",
        inputTokens: 10,
        outputTokens: 20,
        stopReason: "end_turn",
      },
    ]);
  });

  it.each(["turn.completed", "thread.completed"])(
    "Codex %s は usage がなくても完了する",
    (type) => {
      expect(
        createCliLineAdapter("codex").parseLine(JSON.stringify({ type })),
      ).toEqual([
        {
          type: "done",
          inputTokens: null,
          outputTokens: null,
          stopReason: "end_turn",
        },
      ]);
    },
  );

  it.each([
    { part: { reason: "stop" }, error: { message: "failed" } },
    { part: { reason: "stop", error: { message: "failed" } } },
  ])(
    "OpenCode の step_finish では同じ行の error が stop に優先する: %j",
    (fields) => {
      const events = createCliLineAdapter("opencode").parseLine(
        JSON.stringify({ type: "step_finish", ...fields }),
      );
      expect(events.at(-1)).toMatchObject({
        type: "done",
        stopReason: "error",
      });
    },
  );

  it("OpenCode の error は同じ行の stop に優先する", () => {
    const events = createCliLineAdapter("opencode").parseLine(
      JSON.stringify({
        type: "error",
        error: { message: "failed" },
        reason: "stop",
      }),
    );
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "error" });
  });

  it("OpenCode は理由が空でも step_finish を終端とする", () => {
    const events = createCliLineAdapter("opencode").parseLine(
      JSON.stringify({ type: "step_finish", part: { reason: "" } }),
    );
    expect(events).toEqual([
      {
        type: "done",
        inputTokens: null,
        outputTokens: null,
        stopReason: "end_turn",
      },
    ]);
  });

  it("Codexの構造化errorはtext + Done(error)へ変換する", () => {
    const adapter = createCliLineAdapter("codex");
    expect(
      adapter.parseLine(
        '{"type":"error","error":{"message":"quota exceeded"}}',
      ),
    ).toEqual([
      { type: "text", delta: "[error] quota exceeded\n" },
      {
        type: "done",
        inputTokens: null,
        outputTokens: null,
        stopReason: "error",
      },
    ]);
  });

  it("OpenCodeはtextを差分化し、tool-calls途中Doneを無視する", () => {
    const adapter = createCliLineAdapter("opencode");
    expect(
      adapter.parseLine('{"type":"text","part":{"id":"p1","text":"Hi"}}'),
    ).toEqual([{ type: "text", delta: "Hi" }]);
    expect(
      adapter.parseLine('{"type":"text","part":{"id":"p1","text":"Hi!"}}'),
    ).toEqual([{ type: "text", delta: "!" }]);
    expect(
      adapter.parseLine(
        '{"type":"step_finish","part":{"type":"step-finish","reason":"tool-calls","tokens":{"input":1,"output":2}}}',
      ),
    ).toEqual([]);
    expect(
      adapter.parseLine(
        '{"type":"step_finish","part":{"type":"step-finish","reason":"stop","tokens":{"input":100,"output":5}}}',
      ),
    ).toEqual([
      {
        type: "done",
        inputTokens: 100,
        outputTokens: 5,
        stopReason: "stop",
      },
    ]);
  });

  it("壊れたJSONと未知eventはfail-softで無視する", () => {
    for (const kind of ["claude", "codex", "opencode"] as const) {
      const adapter = createCliLineAdapter(kind);
      expect(adapter.parseLine("not-json")).toEqual([]);
      expect(adapter.parseLine('{"type":"unknown"}')).toEqual([]);
    }
  });

  it("未知CliKindを拒否する", () => {
    expect(() => createCliLineAdapter("node" as never)).toThrow(
      "invalid CLI kind: node",
    );
  });
});
