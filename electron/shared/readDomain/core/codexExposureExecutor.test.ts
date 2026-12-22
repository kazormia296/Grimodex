import { expect, it, vi } from "vitest";
import type {
  CoreCodexVisibilityPorts,
  CoreTreeState,
} from "../../mastraRead/ports.js";
import { codexExposureExecutor } from "./codexVisibility.js";
import type { CoreToolResult } from "./toolResult.js";

type Ctx = CoreCodexVisibilityPorts & { getTreeState(): CoreTreeState };

const result: CoreToolResult = {
  name: "list_codex_by_type",
  content: [],
  summary: "0 件",
  tokensUsed: 0,
};
const ctx = {
  getTreeState: () => ({ projectId: "p-main" }),
  getProjectEpoch: () => 1,
} as unknown as Ctx;

it("版だけを求める呼び出し（Mastra の durable run）は、露出を組み立てず結果にも欄を付けない", async () => {
  const run = vi.fn(async () => result);
  const out = await codexExposureExecutor(ctx, run)({}, true);
  expect(run).toHaveBeenCalledExactlyOnceWith(ctx, {}, true);
  expect(out).toBe(result);
  expect(out).not.toHaveProperty("exposure");
});

it("何も求めない呼び出しも、そのまま実行して結果を変えない", async () => {
  const run = vi.fn(async () => result);
  const out = await codexExposureExecutor(ctx, run)({});
  expect(run).toHaveBeenCalledExactlyOnceWith(ctx, {}, undefined);
  expect(out).toBe(result);
});

it("露出を求める呼び出しは、版の指定を保ったまま、空でも露出の欄を付ける", async () => {
  const run = vi.fn(async (_ctx: unknown) => result);
  const out = await codexExposureExecutor(ctx, run)({}, true, true);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ exposure: expect.anything() }),
    {},
    true,
  );
  expect(out).toEqual({ ...result, exposure: [] });
});

it("project が違う間に読み込みが終わったら、結果を返さず止める", async () => {
  let projectId = "p-main";
  const moving = {
    getTreeState: () => ({ projectId }),
    getProjectEpoch: () => 1,
  } as unknown as Ctx;
  const run = vi.fn(async () => result);
  const pending = codexExposureExecutor(moving, run)({}, true, true);
  projectId = "p-other";
  await expect(pending).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});
