import { execFile } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const repo = path.resolve(import.meta.dirname, "../..");
const directory = "scripts/quality/mastra-memory-measurement";

describe("MP-10 local measurement", () => {
  it("keeps the measurement and keyring launcher outside the product", () => {
    const files = globSync(
      [
        "electron/{main,preload,shared}/**/*.{ts,js,mjs}",
        "src/**/*.{ts,tsx,js,mjs}",
      ],
      { cwd: repo },
    );
    expect(files).toContain(
      path.join("electron", "main", "mastra", "agentRuntime.ts"),
    );
    expect(files).toContain(path.join("electron", "main", "index.ts"));
    for (const file of files) {
      if (/\.(?:test|spec)\.|\.testSupport\./u.test(file)) continue;
      const source = readFileSync(path.join(repo, file), "utf8");
      expect(
        source.includes("mastra-memory-measurement") ||
          source.includes("--local-keyring") ||
          source.includes("--save-synthetic-comparison"),
        file,
      ).toBe(false);
    }
  });
  it("runs the diagnostic contract with synthetic transport only", async () => {
    await promisify(execFile)(
      process.execPath,
      [
        "--test",
        "--test-reporter=spec",
        "--test-reporter-destination=stderr",
        directory + "/campaign.test.mjs",
        directory + "/session.test.mjs",
        directory + "/compare-local.test.mjs",
        directory + "/embed-local.test.mjs",
      ],
      {
        cwd: repo,
        env: {
          MASTRA_OFFLINE: "true",
          MASTRA_TELEMETRY_DISABLED: "1",
          CI: "true",
        },
      },
    );
    // 子の node --test は 4 file をまとめて動かし、混んだ機械では 1 分を超える。
    // 固まった時にだけ切れる長さにする。
  }, 300_000);
});
