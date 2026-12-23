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
