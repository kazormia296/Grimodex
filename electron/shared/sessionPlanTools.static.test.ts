/**
 * 段 2（SessionTasks）の手順の道具の静的な試験（DR-RB-4、ADR 008 の追補、問 471、統合の条件 U3(3)）。
 *
 * 手順の道具（`get_session_plan`・`update_session_plan`）は、Mastra の経路だけで main が実行する。
 * renderer の executor、legacy の定義、capability の発行、承認の経路、MCP の道具の一覧には出ない。
 * この試験は、それらの出どころの source に名前が現れないことを、読んで固定する。
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { NAPI_COMMANDS } from "./ipcContract.js";
import { MASTRA_AGENT_WRITE_TOOL_NAMES } from "./mastraWriteToolDefinitions.js";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_TOOL_NAMES,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./sessionPlanTools.js";

const REPO = path.resolve(__dirname, "../..");

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "target") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

/** テストの file（renderer の `*.test.ts` など）を除いた、製品の source。 */
function isProductSource(file: string, extensions: readonly string[]): boolean {
  if (!extensions.some((ext) => file.endsWith(ext))) return false;
  return !/\.(test|spec|browser\.test|pipeline\.spec)\.[a-z]+$/.test(file);
}

function filesNaming(
  files: readonly string[],
  names: readonly string[],
): string[] {
  return files.filter((file) => {
    const text = fs.readFileSync(file, "utf8");
    return names.some((name) => text.includes(name));
  });
}

/** 定数の名前と、定数を置く module の import 指定。リテラルを書かずに道具を名指す形も捕まえる（P2-2）。 */
const PLAN_TOOL_CONSTANT_NAMES = [
  "SESSION_PLAN_TOOL_NAMES",
  "SESSION_PLAN_READ_TOOL_NAME",
  "SESSION_PLAN_UPDATE_TOOL_NAME",
] as const;
const PLAN_TOOL_MODULE_SPECIFIER = "/sessionPlanTools";
const PLAN_TOOL_NAMING_NEEDLES = [
  ...SESSION_PLAN_TOOL_NAMES,
  ...PLAN_TOOL_CONSTANT_NAMES,
  PLAN_TOOL_MODULE_SPECIFIER,
];
/** renderer で、定数と module の名前を置いてよい file。manifest の表示の分類に必要な 1 本だけ。 */
const RENDERER_NAMING_ALLOWED_FILES = [
  "src/features/chat/agent/toolManifest.ts",
];

function repoRelative(file: string): string {
  return path.relative(REPO, file).split(path.sep).join("/");
}

describe("session plan tools stay out of the renderer, legacy, capability and MCP paths", () => {
  it("fixes the plan tool names to the two names of ADR 008's addendum", () => {
    expect(SESSION_PLAN_READ_TOOL_NAME).toBe("get_session_plan");
    expect(SESSION_PLAN_UPDATE_TOOL_NAME).toBe("update_session_plan");
    expect([...SESSION_PLAN_TOOL_NAMES].sort()).toEqual([
      "get_session_plan",
      "update_session_plan",
    ]);
  });

  it("does not put either name in the Mastra write-tool set the renderer executes", () => {
    for (const name of SESSION_PLAN_TOOL_NAMES) {
      expect(MASTRA_AGENT_WRITE_TOOL_NAMES as readonly string[]).not.toContain(
        name,
      );
    }
  });

  it("names neither plan tool in any renderer product source", () => {
    const files = listFiles(path.join(REPO, "src")).filter((file) =>
      isProductSource(file, [".ts", ".tsx"]),
    );
    expect(files.length).toBeGreaterThan(100);
    expect(filesNaming(files, SESSION_PLAN_TOOL_NAMES)).toEqual([]);
  });

  it("names the plan tool constants and their module only in the manifest classification module", () => {
    // 許す file は名前で固定する。除外の filter で抜けると、守りにならない（P2-2）。
    const files = listFiles(path.join(REPO, "src")).filter((file) =>
      isProductSource(file, [".ts", ".tsx"]),
    );
    expect(
      filesNaming(files, PLAN_TOOL_NAMING_NEEDLES).map(repoRelative),
    ).toEqual(RENDERER_NAMING_ALLOWED_FILES);
  });

  it("names neither plan tool, nor its constants or module, in the capability issuance module (ipc.ts)", () => {
    const ipc = path.join(REPO, "electron/main/ipc.ts");
    expect(filesNaming([ipc], PLAN_TOOL_NAMING_NEEDLES)).toEqual([]);
  });

  it("names neither plan tool in the approval path (承認・権限の module の全件)", () => {
    // 承認の経路（approval・mainGrant・authority の request id・humanApprovalGuard）の製品の source。
    const approvalPattern =
      /(approval|mainGrant|authorityRequest|humanApprovalGuard)/iu;
    const files = ["electron/main", "electron/shared"]
      .flatMap((dir) => listFiles(path.join(REPO, dir)))
      .filter(
        (file) =>
          file.endsWith(".ts") &&
          approvalPattern.test(path.basename(file)) &&
          !/\.(test|spec|browser\.test|pipeline\.spec)\.[a-z]+$/.test(file),
      );
    expect(files.length).toBeGreaterThan(10);
    expect(filesNaming(files, PLAN_TOOL_NAMING_NEEDLES)).toEqual([]);
  });

  it("names neither plan tool in the MCP crate's sources", () => {
    const mcp = path.join(REPO, "src-tauri/crates/grimodex-mcp/src");
    const files = listFiles(mcp).filter((file) => file.endsWith(".rs"));
    expect(files.length).toBeGreaterThan(0);
    expect(filesNaming(files, SESSION_PLAN_TOOL_NAMES)).toEqual([]);
  });

  it("gives the plan effect no approval and no user confirmation in the manifest", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO, "agent-tool-manifest.json"), "utf8"),
    ) as {
      tools: {
        name: string;
        effect: string;
        approvalMode: string;
        requiresUserConfirmation: boolean;
      }[];
    };
    const planEntries = manifest.tools.filter((tool) => tool.effect === "plan");
    expect(planEntries.map((tool) => tool.name)).toEqual([
      "update_session_plan",
    ]);
    for (const tool of planEntries) {
      expect(tool.approvalMode).toBe("none");
      expect(tool.requiresUserConfirmation).toBe(false);
    }
  });

  it("keeps the session work bridge out of the N-API command table and the renderer (段 3、受入れ 5)", () => {
    // 主の専用の橋は NapiBackendLike の任意の欄だけにあり、NAPI_COMMANDS（IPC の表）には無い。
    const commandNames = Object.keys(NAPI_COMMANDS);
    expect(commandNames.filter((name) => /session_?work/i.test(name))).toEqual(
      [],
    );
    const contract = fs.readFileSync(
      path.join(REPO, "electron/shared/ipcContract.ts"),
      "utf8",
    );
    expect(contract).toContain(
      "sessionWorkMain?(payload: unknown): Promise<string>;",
    );
    const renderer = listFiles(path.join(REPO, "src")).filter((file) =>
      isProductSource(file, [".ts", ".tsx"]),
    );
    expect(
      filesNaming(renderer, [
        "sessionWorkMain",
        "session_work_main",
        "sessionPlanRead",
        "sessionPlanWrite",
      ]),
    ).toEqual([]);
  });

  it("keeps the get_session_plan binding out of the manifest and the legacy definitions (段 3)", () => {
    // 読みの束は main の module の中だけ。manifest の read の集合には入らない（受入れ 10）。
    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO, "agent-tool-manifest.json"), "utf8"),
    ) as { tools: { name: string }[] };
    expect(manifest.tools.map((tool) => tool.name)).not.toContain(
      SESSION_PLAN_READ_TOOL_NAME,
    );
    expect(SESSION_PLAN_READ_TOOL_NAME).toBe("get_session_plan");
  });
});

describe("the completion write of an applied proposal stays out of product code (D13)", () => {
  it("is called only from the Rust store tests, never from product code", () => {
    // The needle is built from parts so that this file does not match itself.
    const call = ["main_complete_applied_proposal", "("].join("");
    const definition = ["fn ", call].join("");
    const callers = [
      ...new Set(
        ["src-tauri/crates", "electron", "src"]
          .flatMap((dir) => listFiles(path.join(REPO, dir)))
          .filter((file) => /\.(rs|ts|tsx)$/.test(file))
          .filter((file) =>
            fs
              .readFileSync(file, "utf8")
              .split("\n")
              .some(
                (line) => line.includes(call) && !line.includes(definition),
              ),
          )
          .map((file) => path.relative(REPO, file).split(path.sep).join("/")),
      ),
    ];
    expect(callers).toEqual([
      "src-tauri/crates/grimodex-db/src/session_work/store_tests.rs",
    ]);
  });
});
