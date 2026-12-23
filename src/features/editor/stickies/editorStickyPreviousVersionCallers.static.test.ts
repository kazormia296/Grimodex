import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

// 付箋の作成へ前の版（previousVersion）を渡せるのは、削除の取り消しの 2 つの呼び手だけ。
// 前の版を指定して作ると、版の連なりを呼び手の側で選べてしまう。
// 名前を書いてよい製品の file を台帳で固定する（commitUndoCallers.static.test.ts と同じ流儀）。
// AI・agent・MCP の側は前の版の名前を一度も書かない。台帳に足して通すことはしない。

const root = resolve(__dirname, "../../../..");

function productionSources(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        return ["node_modules", "target"].includes(entry.name)
          ? []
          : productionSources(path);
      }
      return /\.(ts|tsx|rs)$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts") &&
        !/\.(test|spec|stories)\.tsx?$/.test(entry.name)
        ? [path]
        : [];
    },
  );
}

// TypeScript の camelCase と Rust の snake_case の両方を数える。
const PREVIOUS_VERSION = /previous_?version/i;

function filesNaming(paths: string[]): string[] {
  return paths
    .filter((path) =>
      PREVIOUS_VERSION.test(readFileSync(join(root, path), "utf8")),
    )
    .map((path) => relative(root, resolve(root, path)).split(sep).join("/"))
    .sort();
}

const sources = [...productionSources("src"), ...productionSources("electron")];

/** 前の版を付箋の作成へ渡す呼び手。どちらも削除の取り消しだけ。 */
const CALLERS = [
  "src/features/editor/stickies/EditorStickySurface.tsx",
  "src/features/editor/stickies/ownerStickyMemory.ts",
];

/**
 * 前の版を受け渡す API・IPC 契約・型の定義と、ブラウザ版の受け口（呼び手ではない）。
 * browser-mock.ts は別の取り消しの journal でも同じ名前を使う。台帳は file 単位。
 */
const PLUMBING = [
  "electron/shared/ipcContract.ts",
  "src/features/editor/stickies/editorStickyApi.ts",
  "src/lib/browser-mock.ts",
];

/** AI・agent・MCP の側。ここは前の版の名前を一度も書かない。 */
const AI_SIDE = [
  "electron/main/mastra",
  "src/application/chat",
  "src/features/agent-writes",
  "src/features/chat",
  "src-tauri/crates/grimodex-mcp",
];

describe("付箋の作成へ前の版を渡す呼び手（削除の取り消し）", () => {
  it("前の版の名前を書く製品の file は、呼び手と受け渡しの file だけ", () => {
    expect(filesNaming(sources)).toEqual([...CALLERS, ...PLUMBING].sort());
  });

  it("台帳の file は、AI・agent・MCP の側に一つも無い", () => {
    const ledger = [...CALLERS, ...PLUMBING];
    expect(
      ledger.filter((path) =>
        AI_SIDE.some((dir) => path.startsWith(`${dir}/`)),
      ),
    ).toEqual([]);
  });

  it.each(AI_SIDE)("%s は前の版の名前を一度も書かない", (dir) => {
    const scanned = productionSources(dir);
    expect(scanned.length).toBeGreaterThan(0);
    expect(filesNaming(scanned)).toEqual([]);
  });
});
