// node scripts/quality/check-db-feature-tests.mjs [absolute-path-to-cargo-wrapper]
// Compare library test names only. Integration binaries have separate target lists.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { URL } from "node:url";
import { LIGHT_SUITE_DEFINITIONS } from "./impact-map.mjs";

// ci-pause.test.mjs pins the hosted capture filters to these impact commands.
// The default library is covered by lib-graph + lib-rest and by local Full.
const commands = Object.values(LIGHT_SUITE_DEFINITIONS).flatMap(
  (suite) => suite.commands,
);
const features = [
  "native-current-human-capture",
  "nir1-material-diagnostics",
  "nir1-final-request-eval,native-current-human-capture",
];

function list(feature, ...args) {
  const output = execFileSync(
    process.argv[2] ?? "cargo",
    [
      "test",
      "-p",
      "grimodex-db",
      "--lib",
      ...(feature ? ["--features", feature] : []),
      "--",
      "--list",
      ...args,
    ],
    {
      cwd: new URL("../../src-tauri/", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const names = new Set(
    Array.from(output.matchAll(/^(.+): test$/gmu), (match) => match[1]),
  );
  const count = output.match(/^(\d+) tests?, \d+ benchmarks?$/mu);
  assert.equal(names.size, Number(count?.[1]), "incomplete libtest listing");
  return names;
}

const covered = list();
for (const name of list(null, "--ignored")) covered.delete(name);
const required = new Set();
for (const feature of features) {
  const filters = commands
    .filter(
      (cmd) =>
        cmd.includes("grimodex-db") &&
        cmd.includes("--lib") &&
        cmd.includes("--features") &&
        cmd[cmd.indexOf("--features") + 1] === feature,
    )
    .map((cmd) => cmd[cmd.indexOf("--lib") + 1]);
  assert.ok(
    filters.length &&
      filters.every((filter) => filter && !filter.startsWith("-")),
    feature,
  );
  const ignored = list(feature, "--ignored");
  for (const name of list(feature)) if (!ignored.has(name)) required.add(name);
  // Multiple positional libtest filters are alternatives, like running each separately.
  for (const name of list(feature, ...filters))
    if (!ignored.has(name)) covered.add(name);
}
const allowed = [];
assert.deepEqual(
  [...required].filter((name) => !covered.has(name)).sort(),
  allowed,
  "grimodex-db feature-only library tests not selected by CI",
);
