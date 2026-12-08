import { expect, it, vi } from "vitest";

const executorModule = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("./toolExecutors", () => executorModule());

it("retries the dynamic import after a rejected load", async () => {
  vi.resetModules();
  const error = new Error("tool import failed");
  const module = { executeTool: vi.fn(), executeReadOnlyTool: vi.fn() };
  executorModule.mockRejectedValueOnce(error).mockResolvedValueOnce(module);
  const { loadToolExecutors } = await import("./toolExecutorsLazy");

  await expect(loadToolExecutors()).rejects.toThrow();
  await expect(loadToolExecutors()).resolves.toHaveProperty("executeTool");
  expect(executorModule).toHaveBeenCalledTimes(2);
});
