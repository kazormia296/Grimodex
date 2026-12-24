// @vitest-environment node
import path from "node:path";
import { loadConfigFromFile } from "vite";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

it("document がなければ読み込みで止める", async () => {
  await expect(import("./htmlEntitiesDom")).rejects.toThrow(
    "requires document",
  );
});

it.each([
  ["build", "production", "", true],
  ["build", "web-editor", "", false],
  ["build", "production", "linux", false],
  ["serve", "development", "", false],
] as const)(
  "起動 JS から entities の表を外すのは desktop build だけ (%s, %s, Tauri=%s)",
  async (command, mode, platform, desktop) => {
    vi.stubEnv("TAURI_ENV_PLATFORM", platform);
    const loaded = await loadConfigFromFile({ command, mode });
    const aliases = loaded?.config.resolve?.alias;
    if (!Array.isArray(aliases)) throw new Error("resolve.alias is not a list");
    const match = (id: string) =>
      aliases.find(({ find }) =>
        typeof find === "string" ? find === id : find.test(id),
      );
    expect(match("entities")?.replacement).toBe(
      desktop ? path.resolve(__dirname, "htmlEntitiesDom.ts") : undefined,
    );
    expect(match("entities/lib/decode.js")).toBeUndefined();
  },
  30_000,
);
