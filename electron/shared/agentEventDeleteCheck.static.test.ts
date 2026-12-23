import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");

it.each([
  "electron/shared/ipcContract.ts",
  "electron/preload/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
  "src/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
])("出来事の削除の検査を %s から呼ばない", (pattern) => {
  const files = globSync(pattern, {
    cwd: root,
    exclude: ["**/node_modules/**", "**/target/**"],
  });
  expect(files.length).toBeGreaterThan(0);
  const callers = files.filter((file) =>
    /agentEventDeleteCheckMain|agent_event_delete_check_main/.test(
      readFileSync(path.join(root, file), "utf8"),
    ),
  );
  expect(callers).toEqual([]);
});

// electron/main では、承認カードを作る前の検査（ゲート）だけが呼ぶ。
// テストと spec は backend の型や mock に名前を持つだけなので、呼び手の走査からは外す。
it("出来事の削除の検査は electron/main ではゲートからだけ呼ぶ", () => {
  const gate = "electron/main/agentApprovalEventDeleteGate.ts";
  // 区切りは OS で違うので、/ にそろえてから比べる。
  const files = globSync("electron/main/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}", {
    cwd: root,
    exclude: [
      "**/node_modules/**",
      "**/target/**",
      "**/*.test.*",
      "**/*.spec.*",
    ],
  }).map((file) => file.split(path.sep).join("/"));
  expect(files.length).toBeGreaterThan(0);
  expect(files).toContain(gate);
  const callers = files.filter((file) =>
    /agentEventDeleteCheckMain|agent_event_delete_check_main/.test(
      readFileSync(path.join(root, file), "utf8"),
    ),
  );
  expect(callers).toEqual([gate]);
});
