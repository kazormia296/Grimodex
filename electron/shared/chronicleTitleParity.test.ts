import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

/**
 * The renderer half of the Chronicle title parity check.
 *
 * The renderer and Native each decide whether two titles are the same event
 * title. The shared fixture holds, per stage, the input forms and one digest per
 * range of scalar values; Native reproduces it in
 * `grimodex-db/.../chronicle_duplicate_recheck/parity.rs`. Here the renderer's
 * stages are computed under Electron's own Node, so they run on the product's V8
 * and ICU (the vitest Node and a Playwright Chromium carry other ICU builds).
 * When both sides pass, they agree on every input in the fixture. The guarantee
 * covers those inputs, not arbitrary strings.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(
  here,
  "../../src-tauri/crates/grimodex-db/tests/fixtures/chronicle_title_parity_digests.json",
);
const childPath = path.resolve(
  here,
  "../scripts/chronicle-title-parity-child.mjs",
);

interface ParityFixture {
  readonly schema: string;
  readonly rangeSize: number;
  readonly recordedWith: unknown;
  readonly stages: Record<
    string,
    { readonly forms: string[]; readonly digests: string[] }
  >;
}

interface ChildOutput {
  readonly versions: Record<string, string | undefined>;
  readonly stages: Record<string, string[]>;
}

const SCALAR_LIMIT = 0x110000;
const RANGE_SIZE = 4096;
const STAGE_NAMES = ["trim", "nfc", "lowercase", "pipeline"] as const;

function electronBinary(): string {
  // The `electron` package exports the path of its binary when loaded by Node.
  const binary: unknown = createRequire(import.meta.url)("electron");
  if (typeof binary !== "string") {
    throw new Error("the electron package did not resolve to a binary path");
  }
  return binary;
}

function ensureElectronBinary(): void {
  // The install step may leave the binary out; this script is a no-op when it is
  // already the pinned one (the canonical bootstrap runs the same script).
  const result = spawnSync(
    process.execPath,
    [path.resolve(here, "../../scripts/ensure-electron-binary.mjs")],
    { encoding: "utf8", timeout: 240_000 },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `the pinned Electron binary is not available (status ${String(result.status)}): ${
        result.error?.message ?? result.stderr
      }`,
    );
  }
}

function runUnderElectron(): ChildOutput {
  ensureElectronBinary();
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  // Node mode opens no window; still keep the desktop session out of it.
  for (const name of [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_SESSION_TYPE",
    "DBUS_SESSION_BUS_ADDRESS",
  ]) {
    delete env[name];
  }
  const result = spawnSync(electronBinary(), [childPath, fixturePath], {
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `the Electron runtime run failed (status ${String(result.status)}): ${
        result.error?.message ?? result.stderr
      }`,
    );
  }
  return JSON.parse(result.stdout) as ChildOutput;
}

it("the renderer title stages reproduce the shared digests for every scalar value under the Electron runtime", () => {
  const fixture = JSON.parse(
    readFileSync(fixturePath, "utf8"),
  ) as ParityFixture;
  expect(fixture.schema).toBe("chronicle-title-parity/1");
  expect(fixture.rangeSize).toBe(RANGE_SIZE);
  const rangeCount = Math.ceil(SCALAR_LIMIT / RANGE_SIZE);
  expect(Object.keys(fixture.stages).sort()).toEqual([...STAGE_NAMES].sort());
  for (const name of STAGE_NAMES) {
    // The bare form is the scalar value alone; a stage needs at least that input.
    expect(fixture.stages[name].forms, `stage ${name} forms`).toContain("{c}");
  }

  const actual = runUnderElectron();
  // This must be the product's runtime, not a stand-in Node.
  expect(actual.versions.electron).toBeTruthy();

  const differences: string[] = [];
  for (const name of STAGE_NAMES) {
    const recorded = fixture.stages[name].digests;
    expect(recorded, `stage ${name} records every range`).toHaveLength(
      rangeCount,
    );
    const digests = actual.stages[name];
    expect(digests, `stage ${name} computed under Electron`).toHaveLength(
      rangeCount,
    );
    const differing = digests.flatMap((digest, range) =>
      digest === recorded[range] ? [] : [range],
    );
    if (differing.length > 0) {
      const first = differing[0];
      const low = first * fixture.rangeSize;
      const high = Math.min(low + fixture.rangeSize, SCALAR_LIMIT) - 1;
      differences.push(
        `stage "${name}": ${differing.length} of ${rangeCount} ranges differ; the first is range ${first} (U+${low
          .toString(16)
          .toUpperCase()
          .padStart(
            4,
            "0",
          )}..U+${high.toString(16).toUpperCase().padStart(4, "0")})`,
      );
    }
  }
  expect(
    differences,
    [
      "The renderer title comparison no longer reproduces the digests shared with Native.",
      ...differences,
      `This build (Electron): ${JSON.stringify(actual.versions)}`,
      `Recorded with: ${JSON.stringify(fixture.recordedWith)}`,
      "An Electron or toolchain update that moved one side's Unicode tables, or an edit to a stage, is the usual cause.",
      "The difference is real, not flaky: the renderer and Native may now treat some titles as different.",
      "Find the scalar values in the range, decide which side is right, fix it, and only then re-record the fixture (see its note).",
    ].join("\n"),
  ).toEqual([]);
}, 300_000);
