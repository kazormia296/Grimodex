import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { M4_READ_TOOL_NAMES } from "../shared/agentReadToolDefinitions.js";
import { CHRONICLE_READ_TOOL_NAMES } from "../shared/readDomain/core/chronicleReadExecutors.js";
import { AGENT_TOOL_COMMANDS } from "./ipc.js";

const root = path.resolve(__dirname, "..", "..");
const names = [
  "chronicle_temporal_inputs_read",
  "chronicleTemporalInputsRead",
  "readChronicleTemporalInputs",
  "read_chronicle_temporal_inputs",
  "ChronicleTemporalInputsV1",
  "linkedSceneLinks",
  "linked_scene_links",
];
const source = (file: string) => readFileSync(path.join(root, file), "utf8");
const containsName = (text: string) =>
  names.some((name) => text.includes(name));

it("年表の入力を AI の道具に登録しない", () => {
  for (const table of [
    AGENT_TOOL_COMMANDS,
    M4_READ_TOOL_NAMES,
    CHRONICLE_READ_TOOL_NAMES,
  ]) {
    expect(containsName(JSON.stringify(table))).toBe(false);
  }
  for (const [file, table] of [
    ["electron/main/ipc.ts", "AGENT_CHRONICLE_COMMANDS"],
    ["electron/main/ipc.ts", "AGENT_AUTHORITY_COMMANDS"],
    ["electron/main/mastraTurnOwner.ts", "MASTRA_WRITE_COMMANDS"],
  ]) {
    const text = source(file);
    expect(text).toContain(`const ${table}`);
    expect(containsName(text), table).toBe(false);
  }
});

it("年表の入力を読む名前は作者の画面の経路と試験だけに置く", () => {
  for (const name of names) expect(containsName(`call(${name})`)).toBe(true);
  const allowed = new Set([
    "electron/shared/ipcContract.ts",
    "electron/shared/ipcContract.test.ts",
    "electron/main/profileEgress.ts",
    "electron/main/profileEgress.test.ts",
    "electron/main/d2aRouteClasses.test.ts",
    "electron/main/chronicleTemporalInputs.boundary.test.ts",
    "electron/main/chronicleTemporalInputs.pipeline.spec.ts",
    "electron/native/grimodex-node/src/lib.rs",
    "electron/native/grimodex-node/index.d.ts",
    "electron/native/grimodex-node/test/nir1-publication.test.mjs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/scene_scope.rs",
    "src-tauri/crates/grimodex-db/src/narrative_extraction/mod.rs",
    "src-tauri/crates/grimodex-db/src/chronicle_read.rs",
    "src/lib/browser-mock.ts",
    "src/lib/chronicleTemporalInputs.ts",
    "src/lib/chronicleTemporalInputs.test.ts",
    "src/lib/tauri.ts",
    "src/lib/tauri.electron.test.ts",
    // 作者の画面（ChroniclePanel の query）だけから読む hook。AI・MCP・自動の経路からは import しない。
    "src/features/chronicle/useChronicleTemporalInputs.ts",
    "src/features/chronicle/useChronicleTemporalInputs.test.tsx",
    "src/features/chronicle/ChroniclePanel.temporal.test.tsx",
    "src/features/chronicle/ChronicleTemporalView.browser.test.tsx",
    "src/features/chronicle/ChronicleTemporalView.test.tsx",
    "src/features/chronicle/chronicleTemporalViewModel.test.ts",
    "src/features/chronicle/chronicleTemporalViewModel.ts",
    // 作者が結びの種類を見て選ぶ欄。作者の画面の部品と、その試験だけ。
    "src/features/chronicle/ChronicleInspector.tsx",
    "src/features/chronicle/ChroniclePanel.tsx",
    "src/features/chronicle/ChroniclePanelTyping.browser.test.tsx",
    "src/features/chronicle/SceneLinkField.tsx",
    "src/features/chronicle/SceneLinkField.test.tsx",
  ]);
  const hits = execFileSync(
    "git",
    [
      "grep",
      "--untracked",
      "-F",
      "-l",
      "-z",
      ...names.flatMap((name) => ["-e", name]),
      "--",
      "electron/main",
      "electron/shared",
      "electron/native/grimodex-node/src",
      "src",
      "src/features",
      "src/application",
      "src/lib",
      "src-tauri/crates",
      "src-tauri/crates/grimodex-db/src",
      "src-tauri/crates/grimodex-mcp/src",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const outside = hits.filter((file) => !allowed.has(file));
  console.info(`該当 ${hits.length} 件、許可外 ${outside.length} 件`);
  expect(hits).toContain(
    "electron/main/chronicleTemporalInputs.boundary.test.ts",
  );
  expect(outside, outside.join("\n")).toHaveLength(0);
});
