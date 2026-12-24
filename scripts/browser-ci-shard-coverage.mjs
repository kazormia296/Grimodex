// Browser job の shard の報告を合わせて、全 file がちょうど 1 回ずつ走ったことを確かめる。
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import console from "node:console";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ARTIFACT_NAME = /-(\d+)-shard-(\d+)$/;

/** artifact の directory 名から、shard ごとに最後の attempt のものを選ぶ。 */
export function selectShardArtifacts(names, shardCount) {
  const latest = new Map();
  for (const name of names) {
    const match = ARTIFACT_NAME.exec(name);
    if (!match) throw new Error(`unexpected artifact: ${name}`);
    const attempt = Number(match[1]);
    const shard = Number(match[2]);
    if (shard < 1 || shard > shardCount) {
      throw new Error(`unexpected shard: ${name}`);
    }
    if (!latest.has(shard) || attempt > latest.get(shard).attempt) {
      latest.set(shard, { attempt, name });
    }
  }
  return Array.from({ length: shardCount }, (_, index) => {
    const found = latest.get(index + 1);
    if (!found) throw new Error(`missing report of shard ${index + 1}`);
    return found.name;
  });
}

/** 各 shard が走らせた file の列と、走るべき file の列を照合する。 */
export function compareShardFiles(expected, shards) {
  const counts = new Map();
  for (const file of shards.flat()) {
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  const wanted = new Set(expected);
  return {
    missing: expected.filter((file) => !counts.has(file)),
    duplicated: [...counts].filter(([, n]) => n > 1).map(([file]) => file),
    unexpected: [...counts.keys()].filter((file) => !wanted.has(file)),
  };
}

export function reportTestFiles(report) {
  const run = report?.runs?.length === 1 ? report.runs[0] : null;
  const files = run?.vitestReport?.evidence?.testFiles;
  if (run?.exitCode !== 0 || !Array.isArray(files) || files.length === 0) {
    throw new Error("a shard report has no successful run with test files");
  }
  return files;
}

async function listExpectedFiles(root) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "browser-ci-list-"));
  try {
    const output = path.join(directory, "files.json");
    execFileSync(
      "pnpm",
      [
        "exec",
        "vitest",
        "list",
        "--filesOnly",
        "--config",
        "vitest.browser.config.ts",
        `--json=${output}`,
      ],
      { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
    );
    const entries = JSON.parse(await readFile(output, "utf8"));
    return entries.map((entry) => entry.file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  const [reports, count] = process.argv.slice(2);
  const shardCount = Number(count);
  if (!reports || !Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(
      "usage: browser-ci-shard-coverage.mjs <reports-dir> <count>",
    );
  }
  const root = process.cwd();
  const relative = (file) => path.relative(root, file);
  const names = selectShardArtifacts(await readdir(reports), shardCount);
  const shards = [];
  for (const name of names) {
    const report = JSON.parse(
      await readFile(path.join(reports, name, "browser.json"), "utf8"),
    );
    shards.push(reportTestFiles(report).map(relative));
  }
  const expected = (await listExpectedFiles(root)).map(relative);
  if (expected.length === 0) throw new Error("no browser test files listed");
  const result = compareShardFiles(expected, shards);
  console.log(
    JSON.stringify({
      expected: expected.length,
      perShard: shards.map((files) => files.length),
      ...result,
    }),
  );
  if (Object.values(result).some((files) => files.length > 0)) {
    throw new Error("browser shards did not run every test file exactly once");
  }
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
