import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";

// 取り込みの取り消しに製品の呼び手をつなぐ前に、復元をまたぐ取り消しの扱いを決める。
// 呼び手が増えたらここで気づけるように、名前を書いてよい file を固定する。

const root = resolve(__dirname, "../../..");

function productionSources(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === "node_modules" ? [] : productionSources(path);
      }
      return /\.(ts|tsx)$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts") &&
        !/\.(test|spec|stories)\.tsx?$/.test(entry.name)
        ? [path]
        : [];
    },
  );
}

const sources = [...productionSources("src"), ...productionSources("electron")];

function filesNaming(name: RegExp): string[] {
  return sources
    .filter((path) => name.test(readFileSync(join(root, path), "utf8")))
    .map((path) => relative(root, resolve(root, path)).split(sep).join("/"))
    .sort();
}

it.each([
  [
    /\bundoCodexCommit\b/,
    ["src/application/narrative-extraction/codexCommitCoordinator.ts"],
  ],
  [
    /\bundoChronicleCommit\b/,
    ["src/application/narrative-extraction/commitCoordinator.ts"],
  ],
  [
    /\bnarrativeExtractionUndoCommit\b/,
    [
      "electron/shared/ipcContract.ts",
      "src/application/narrative-extraction/codexCommitCoordinator.ts",
      "src/application/narrative-extraction/commitCoordinator.ts",
      "src/application/narrative-extraction/nativeApi.ts",
    ],
  ],
  [
    /\bnarrative_extraction_undo_commit\b/,
    [
      "electron/main/ipc.ts",
      "electron/main/profileEgress.ts",
      "electron/shared/ipcContract.ts",
      "src/application/narrative-extraction/nativeApi.ts",
      "src/lib/browser-mock.ts",
    ],
  ],
])(
  "取り込みの取り消しの名前 %s を書く製品の file は変わらない",
  (name, files) => {
    expect(filesNaming(name)).toEqual(files);
  },
);
