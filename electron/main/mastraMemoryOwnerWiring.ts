import type { NapiBackendLike } from "../shared/ipcContract.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";
import type { MastraTurnOwnerOptions } from "./mastraTurnOwner.js";

export function mastraMemoryOwnerWiring({
  enabled,
  open,
  backend,
}: {
  enabled: boolean;
  open: boolean;
  backend: NapiBackendLike | null;
}): Pick<MastraTurnOwnerOptions, "memoryOwner"> {
  if (!enabled || !open || backend === null) return {};
  return {
    memoryOwner: new MemoryRuntimeOwner(
      backend as unknown as NativeMemoryBackend,
    ),
  };
}
