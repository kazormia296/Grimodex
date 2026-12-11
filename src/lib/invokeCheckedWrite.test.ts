// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { checkedWrite } from "./invokeCheckedWrite";

afterEach(() => vi.unstubAllGlobals());

it("IPC キュー投入後の棄却は元の理由を返し、bridge を呼ばない", async () => {
  const invoke = vi.fn();
  vi.stubGlobal("grimodex", { shell: "electron", invoke });
  const reason = new Error("changed");
  let current = true;
  const write = checkedWrite(() => {
    if (!current) throw reason;
  });
  const pending = write("snippet_update", {});
  current = false;
  await expect(pending).rejects.toBe(reason);
  expect(invoke).not.toHaveBeenCalled();
});
