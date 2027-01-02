import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { expect, it } from "vitest";

it("製品の loader と bundle で成功・失敗・中止のどれも例外と標準出力と標準エラーに文を出さない", async () => {
  const build = (await import(
    pathToFileURL(path.resolve(import.meta.dirname, "../../scripts/build.mjs"))
      .href
  )) as { bundleConfigs: esbuild.BuildOptions[] };
  const dir = mkdtempSync(path.join(tmpdir(), "local-turn-"));
  try {
    const config = build.bundleConfigs[2]!;
    expect(path.basename(config.outfile!)).toBe("mastra-agent.cjs");
    await esbuild.build({
      ...config,
      outfile: path.join(dir, "mastra-agent.cjs"),
      logLevel: "silent",
    });
    const probe = path.join(dir, "probe.cjs");
    await esbuild.build({
      entryPoints: [
        path.join(import.meta.dirname, "localGenerationProbe.testSupport.ts"),
      ],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: probe,
      logLevel: "silent",
    });
    const child = spawnSync(process.execPath, [probe], {
      encoding: "utf8",
      timeout: 60000,
    });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe("");
    expect(child.stdout).toBe("ok\n");
    expect(child.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
