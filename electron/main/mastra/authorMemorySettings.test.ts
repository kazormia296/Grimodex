import { describe, expect, it, vi } from "vitest";
import { DEFAULT_AUTHOR_MEMORY_SETTINGS as defaults } from "../../shared/authorMemorySettings.js";
import { getAuthorMemorySettings } from "./authorMemorySettings.js";

describe("main-owned author preferences", () => {
  it("uses the exact workspace/project and defaults all features off for unreadable or malformed stored results", async () => {
    const read = vi.fn<() => Promise<string>>();
    read.mockResolvedValueOnce(
      JSON.stringify({ ...defaults, workingMemory: true }),
    );
    const current = () =>
      getAuthorMemorySettings(
        { authorMemorySettingsGet: read },
        "/workspace",
        "p",
      );
    expect(await current()).toEqual({ ...defaults, workingMemory: true });
    expect(read).toHaveBeenCalledWith("/workspace", "p");
    for (const wire of [
      "null",
      "{}",
      "invalid",
      JSON.stringify({ ...defaults, workingMemory: "true" }),
      JSON.stringify({ ...defaults, provider: "extra" }),
    ]) {
      read.mockResolvedValueOnce(wire);
      expect(await current()).toEqual(defaults);
    }
    read.mockRejectedValueOnce(new Error("closed"));
    expect(await current()).toEqual(defaults);
    expect(await getAuthorMemorySettings({}, "/workspace", "p")).toEqual(
      defaults,
    );
  });
});
