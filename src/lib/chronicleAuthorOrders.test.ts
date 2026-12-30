import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NAPI_COMMANDS,
  type NapiBackendLike,
} from "@/../electron/shared/ipcContract";
import {
  cancelAuthorOrder,
  createAuthorOrder,
  listAuthorOrders,
} from "./chronicleAuthorOrders";

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => []),
}));
vi.mock("@/lib/tauri", () => ({ invoke }));

const sceneSeen = {
  version: 3,
  storyTimeOrder: null,
  chronicleStartTime: 10,
  chronicleStartMinute: null,
  chronicleStartGranularity: "day",
  chronicleEndTime: null,
  chronicleEndMinute: null,
  chronicleEndGranularity: "none",
  chroniclePrecision: "exact",
  queryIdentity: null,
};

async function runContract(method: string) {
  const native = vi.fn(async () => "{}");
  const [command, args] = invoke.mock.calls.at(-1) as [
    keyof typeof NAPI_COMMANDS,
    Record<string, unknown>,
  ];
  await NAPI_COMMANDS[command].run(
    { [method]: native } as unknown as NapiBackendLike,
    args,
    {} as never,
  );
  return native;
}

beforeEach(() => invoke.mockClear());

describe("作者の前後関係の命令", () => {
  it("一覧は作品の id だけを送る", async () => {
    await listAuthorOrders("p1");
    expect(invoke.mock.calls).toEqual([
      ["narrative_author_order_list", { projectId: "p1" }],
    ]);
  });

  it("登録は IPC の契約を通る形で、人の直接の操作として送る", async () => {
    const allow = () => true;
    await createAuthorOrder(
      {
        projectId: "p1",
        before: { kind: "scene", sceneId: "s1" },
        after: { kind: "event", eventId: "e1" },
        seen: { before: sceneSeen, after: 2 },
      },
      { allow },
    );
    expect(invoke.mock.calls[0]?.[2]).toEqual({ allow, cancelledValue: null });
    const native = await runContract("narrativeAuthorOrderCreate");
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p1",
        origin: "human",
        authorityRoute: "human-direct",
        before: { kind: "scene", sceneId: "s1" },
        after: { kind: "event", eventId: "e1" },
        seen: { before: sceneSeen, after: 2 },
      }),
    );
  });

  it("取り消しは消えた端の null を含めて IPC の契約を通る", async () => {
    await cancelAuthorOrder(
      {
        projectId: "p1",
        orderId: "o1",
        rowVersion: 0,
        seen: { before: null, after: sceneSeen },
      },
      { allow: () => true },
    );
    const native = await runContract("narrativeAuthorOrderCancel");
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "o1",
        rowVersion: 0,
        seen: { before: null, after: sceneSeen },
      }),
    );
  });
});
