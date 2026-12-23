import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  compareShardFiles,
  reportTestFiles,
  selectShardArtifacts,
} from "./browser-ci-shard-coverage.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function read(relativePath) {
  return readFile(path.join(repoRoot, relativePath), "utf8");
}

function allRunCommands(job) {
  return job.steps
    .filter((step) => typeof step.run === "string")
    .map((step) => step.run)
    .join("\n");
}

function assertMeasuredBrowserJob(job, suite, benchmarkFlags = "") {
  assert.equal(job["timeout-minutes"], 15);
  const commands = allRunCommands(job);
  const dependencyInstall = job.steps.find(
    (step) => step.run === "pnpm install --frozen-lockfile",
  );
  assert.ok(dependencyInstall, `${suite} must use the frozen lockfile`);
  assert.match(commands, /pnpm build:workspace:dependencies/);

  const coldCacheInstall = job.steps.find(
    (step) => step.run === "pnpm exec playwright install --with-deps chromium",
  );
  assert.ok(coldCacheInstall, `${suite} must install Chromium on a cold cache`);
  assert.equal(
    coldCacheInstall.if,
    "steps.pw-cache.outputs.cache-hit != 'true'",
  );

  const cacheHitInstall = job.steps.find(
    (step) => step.run === "pnpm exec playwright install-deps chromium",
  );
  assert.ok(
    cacheHitInstall,
    `${suite} must install Chromium system dependencies on a cache hit`,
  );
  assert.equal(
    cacheHitInstall.if,
    "steps.pw-cache.outputs.cache-hit == 'true'",
  );

  const benchmarkStep = job.steps.find((step) =>
    step.run?.startsWith("pnpm benchmark:browser-ci -- "),
  );
  assert.ok(benchmarkStep, `${suite} must run through the benchmark wrapper`);
  assert.equal(
    benchmarkStep.run,
    `pnpm benchmark:browser-ci -- --suite ${suite} --runs 1${benchmarkFlags} --output .artifacts/browser-ci/${suite}.json`,
  );

  const upload = job.steps.find(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/upload-artifact@"),
  );
  assert.ok(upload, `${suite} must upload performance evidence`);
  assert.equal(upload.if, "always()");
  assert.equal(upload.with.path, `.artifacts/browser-ci/${suite}.json`);
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with["retention-days"], 14);
}

test("package.json exposes the browser CI benchmark entrypoint", async () => {
  const packageJson = JSON.parse(await read("package.json"));

  assert.equal(
    packageJson.scripts["benchmark:browser-ci"],
    "node scripts/browser-ci-benchmark.mjs",
  );
  assert.equal(
    packageJson.scripts["test:webgl"],
    "vitest --config vitest.webgl.config.ts",
  );
});

test("browser configs isolate deterministic WebGL from the normal suite", async () => {
  const browserConfig = await read("vitest.browser.config.ts");
  const webglConfig = await read("vitest.webgl.config.ts");

  assert.match(browserConfig, /provider:\s*playwright\(\)/);
  const normalSuiteExclusions = /exclude:\s*\[([\s\S]*?)\]/.exec(
    browserConfig,
  )?.[1];
  assert.ok(normalSuiteExclusions, "normal browser exclusions are required");
  for (const dedicatedRunner of [
    "ZenMultipassCanvas",
    "ZenBlurResearchRunner",
    "ZenShaderResearchRunner",
    "ZenShaderAbbaResearchRunner",
    "ZenShaderCadenceResearchRunner",
    "ZenShaderBaselineResearchRunner",
    "ZenShaderUpscaleResearchRunner",
  ]) {
    assert.match(
      normalSuiteExclusions,
      new RegExp(
        `src/features/editor/zen/${dedicatedRunner}\\.browser\\.test\\.tsx`,
      ),
    );
  }
  assert.doesNotMatch(browserConfig, /swiftshader/i);
  assert.doesNotMatch(browserConfig, /connectTimeout/);
  assert.doesNotMatch(browserConfig, /api:\s*\{/);

  assert.match(
    webglConfig,
    /include:\s*\[\s*"src\/features\/editor\/zen\/ZenMultipassCanvas\.browser\.test\.tsx",\s*"src\/features\/editor\/zen\/zenWebGlSupport\.browser\.test\.ts",?\s*\]/,
  );
  // The WebGL2 probe browser test needs SwiftShader, so only the WebGL
  // suite runs it.
  assert.match(
    normalSuiteExclusions,
    /src\/features\/editor\/zen\/zenWebGlSupport\.browser\.test\.ts/,
  );
  assert.match(webglConfig, /--enable-unsafe-swiftshader/);
  assert.match(webglConfig, /--use-angle=swiftshader/);
  assert.match(
    webglConfig,
    /api:\s*\{\s*host:\s*"127\.0\.0\.1",\s*port:\s*45123\s*\}/,
  );
  assert.match(webglConfig, /connectTimeout:\s*180_000/);
  assert.match(webglConfig, /fileParallelism:\s*false/);
  assert.match(webglConfig, /maxWorkers:\s*1/);
});

test("CI runs Browser, WebGL, and Storybook as independent jobs", async () => {
  const workflow = yaml.load(await read(".github/workflows/ci.yml"));
  const browser = workflow.jobs["browser-shard"];
  const aggregate = workflow.jobs.browser;
  const webgl = workflow.jobs.webgl;
  const storybook = workflow.jobs.storybook;

  assert.ok(browser, "browser job is required");
  assert.ok(webgl, "webgl job is required");
  assert.ok(storybook, "storybook job is required");
  assert.equal(aggregate.name, "Browser (Vitest browser)");
  assert.deepEqual(aggregate.needs, ["browser-shard"]);
  // 落ちた shard の後も走り、shard が lane の判定で飛んだ時だけ飛ぶ。
  assert.equal(
    aggregate.if,
    browser.if.replace(
      "needs.changes.outputs.browser != 'false'",
      "needs.browser-shard.result != 'skipped'",
    ),
  );
  assert.equal(browser.strategy["fail-fast"], false);
  assert.deepEqual(browser.strategy.matrix, { shard: [1, 2] });
  assert.equal(browser["continue-on-error"], undefined);
  const [gate] = aggregate.steps;
  assert.equal(gate.env.SHARD_RESULT, "${{ needs.browser-shard.result }}");
  assert.equal(gate.run, 'test "$SHARD_RESULT" = success');
  assert.ok(
    aggregate.steps.every(
      (step) => step.if === undefined && !step["continue-on-error"],
    ),
  );
  const artifactStep = (job, action) =>
    job.steps.find((step) => step.uses?.startsWith(`actions/${action}@`));
  assert.equal(
    artifactStep(browser, "upload-artifact").with.name,
    "browser-ci-performance-${{ github.run_id }}-${{ github.run_attempt }}-shard-${{ matrix.shard }}",
  );
  assert.equal(
    artifactStep(aggregate, "download-artifact").with.pattern,
    "browser-ci-performance-${{ github.run_id }}-*",
  );
  assert.match(
    allRunCommands(aggregate),
    /node scripts\/browser-ci-shard-coverage\.mjs \.artifacts\/browser-ci\/shards 2/,
  );
  assert.equal(webgl.name, "WebGL (deterministic SwiftShader)");
  assert.equal(storybook.name, "Storybook (Vitest browser)");
  // ubuntu-latest が 26.04 に移ると related-scenes の幅の試験（上限 3000 ms）が 4〜13 秒かかって落ちた。
  // image の移行は試験の時間を測り直して意図して行うので、24.04 に固定する。
  assert.equal(
    browser["runs-on"],
    "ubuntu-24.04",
    "the Browser job is pinned until its timing tests are re-measured on a newer image",
  );

  assertMeasuredBrowserJob(
    browser,
    "browser",
    " --shard ${{ matrix.shard }}/2",
  );
  assertMeasuredBrowserJob(
    webgl,
    "webgl",
    " --file-parallelism false --max-workers 1",
  );
  assertMeasuredBrowserJob(storybook, "storybook");

  const hostedBrowserBenchmark = browser.steps.find((step) =>
    step.run?.startsWith("pnpm benchmark:browser-ci -- "),
  );
  const webglCommands = allRunCommands(webgl);

  assert.doesNotMatch(
    hostedBrowserBenchmark.run,
    /--max-workers/,
    "the measured 4-vCPU hosted runner must retain Vitest auto sizing",
  );
  assert.match(webglCommands, /pnpm test:zen-shader-webgl --run/);
  assert.doesNotMatch(allRunCommands(browser), /--suite storybook/);
  assert.doesNotMatch(allRunCommands(browser), /--suite webgl/);
  assert.doesNotMatch(webglCommands, /--suite browser|--suite storybook/);
  assert.doesNotMatch(allRunCommands(storybook), /--suite browser(?:\s|$)/);
  assert.doesNotMatch(allRunCommands(storybook), /--suite webgl/);
});

test("Browser shard reports must cover every test file exactly once", () => {
  assert.deepEqual(compareShardFiles(["a", "b"], [["a"], ["b"]]), {
    missing: [],
    duplicated: [],
    unexpected: [],
  });
  assert.deepEqual(compareShardFiles(["a", "b", "c"], [["a"], ["a", "d"]]), {
    missing: ["b", "c"],
    duplicated: ["a"],
    unexpected: ["d"],
  });
  assert.deepEqual(
    selectShardArtifacts(
      ["x-1-1-shard-1", "x-1-1-shard-2", "x-1-2-shard-2"],
      2,
    ),
    ["x-1-1-shard-1", "x-1-2-shard-2"],
  );
  assert.throws(() => selectShardArtifacts(["x-1-1-shard-1"], 2), /shard 2/);
  const run = { exitCode: 0, vitestReport: { evidence: { testFiles: ["a"] } } };
  assert.deepEqual(reportTestFiles({ runs: [run] }), ["a"]);
  assert.throws(() => reportTestFiles({ runs: [{ ...run, exitCode: 1 }] }));
  assert.throws(() => reportTestFiles({ runs: [] }));
});
