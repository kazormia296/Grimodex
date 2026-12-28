import { describe, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import * as runtime from "./mastra/memoryRuntimeOwner.js";
import { mastraMemoryOwnerWiring } from "./mastraMemoryOwnerWiring.js";

const backend = {} as NapiBackendLike;

describe("mastraMemoryOwnerWiring", () => {
  it.each([
    { enabled: false, open: true, backend },
    { enabled: true, open: false, backend },
    { enabled: true, open: true, backend: null },
  ])("条件が欠ければ memoryOwner キーを作らない: %j", (options) => {
    expect(mastraMemoryOwnerWiring(options)).toStrictEqual({});
  });

  it("両方の旗が開き backend があれば一つだけ生成する", () => {
    const create = vi.spyOn(runtime, "MemoryRuntimeOwner");
    try {
      const options = mastraMemoryOwnerWiring({
        enabled: true,
        open: true,
        backend,
      });
      expect(create).toHaveBeenCalledExactlyOnceWith(backend);
      expect(options.memoryOwner).toBeInstanceOf(runtime.MemoryRuntimeOwner);
      expect(options.memoryOwner).toBe(create.mock.instances[0]);
    } finally {
      create.mockRestore();
    }
  });
});
