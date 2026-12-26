import { describe, expect, it, vi } from "vitest";
import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import { NAPI_COMMANDS } from "../shared/ipcContract.js";
import { createAgentEventDeleteGate } from "./agentApprovalEventDeleteGate.js";

const input = { projectId: "project", eventId: "event" };

describe("削除の承認の検査", () => {
  it("main から二つの ID だけを渡し、呼び出しの前後に生存を確かめる", async () => {
    const assertLive = vi.fn();
    const backend = {
      agentEventDeleteCheckMain: vi.fn(function (this: unknown) {
        expect(this).toBe(backend);
        expect(assertLive).toHaveBeenCalledOnce();
        return "deletable";
      }),
    };
    const gate = createAgentEventDeleteGate({ backend, hooks: { assertLive } });
    const extra = { ...input, other: true };
    expect(await gate(extra)).toBe("deletable");
    expect(backend.agentEventDeleteCheckMain.mock.calls).toEqual([[input]]);
    expect(assertLive).toHaveBeenCalledTimes(2);
  });

  it.each(["refused", "other", true, null, { status: "deletable" }])(
    "deletable 以外は拒む: %j",
    async (value) => {
      const backend = { agentEventDeleteCheckMain: async () => value };
      expect(await createAgentEventDeleteGate({ backend })(input)).toBe(
        "refused",
      );
    },
  );

  it("Native の口が無い時や例外の時は拒む", async () => {
    expect(await createAgentEventDeleteGate({ backend: {} })(input)).toBe(
      "refused",
    );
    const backend = {
      agentEventDeleteCheckMain: vi.fn().mockRejectedValue(new Error()),
    };
    expect(await createAgentEventDeleteGate({ backend })(input)).toBe(
      "refused",
    );
  });

  it.each([1, 2])("assertLive の例外は外へ出る（%i 回目）", async (at) => {
    const failure = new Error("closed");
    const check = vi.fn(() => "deletable");
    let count = 0;
    const gate = createAgentEventDeleteGate({
      backend: { agentEventDeleteCheckMain: check },
      hooks: {
        assertLive() {
          if (++count === at) throw failure;
        },
      },
    });
    await expect(gate(input)).rejects.toBe(failure);
    expect(check).toHaveBeenCalledTimes(at - 1);
  });

  it("時限切れで拒み、Native の完了まで追跡する", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: string) => void;
      const native = new Promise<string>((resolve) => {
        finish = resolve;
      });
      const settled = vi.fn();
      const gate = createAgentEventDeleteGate({
        backend: { agentEventDeleteCheckMain: () => native },
        hooks: { trackInFlight: (done) => void done.then(settled) },
      });
      const result = gate(input);
      await vi.advanceTimersByTimeAsync(MAIN_READ_CALLER_TIMEOUT_MS.db_execute);
      expect(await result).toBe("refused");
      expect(settled).not.toHaveBeenCalled();
      finish("deletable");
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("NAPI_COMMANDS に載らない", () => {
    expect(Object.keys(NAPI_COMMANDS)).not.toContain(
      "agent_event_delete_check_main",
    );
  });
});
