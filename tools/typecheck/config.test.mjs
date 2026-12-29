import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { test } from "node:test";
import { URL } from "node:url";

// Windows の pnpm.cmd も使えるよう、固定のコマンドだけをシェルに渡す。
function showConfig(command) {
  const output = execSync(command, {
    cwd: new URL("../../", import.meta.url),
    encoding: "utf8",
    timeout: 60_000,
  });
  return JSON.parse(output);
}

test("TS6 と TS7 が同じ設定と対象で別々の差分情報を使う", () => {
  const ts6 = showConfig("pnpm exec tsc --noEmit --showConfig");
  const ts7 = showConfig(
    "pnpm --dir tools/typecheck --silent run check --showConfig",
  );
  assert.equal(ts6.compilerOptions.incremental, true);
  assert.equal(
    ts6.compilerOptions.tsBuildInfoFile,
    "./.cache/typecheck/ts6.tsbuildinfo",
  );
  assert.deepEqual(ts7, {
    ...ts6,
    compilerOptions: {
      ...ts6.compilerOptions,
      tsBuildInfoFile: "./.cache/typecheck/ts7.tsbuildinfo",
    },
  });
});
