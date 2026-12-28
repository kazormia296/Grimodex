import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const modules = ["timeAxisKey", "sceneTimeAxisOrder", "eventTimeAxisOrder"];
const directory = "src/application/narrative-extraction/temporal";
const exceptions = new Set(
  modules.flatMap((name) => [
    `${directory}/${name}.ts`,
    `${directory}/${name}.test.ts`,
  ]),
);
const specifier =
  /["'`][^"'`\n]*\/(?:timeAxisKey|sceneTimeAxisOrder|eventTimeAxisOrder)(?:\.[jt]s)?(?:[?#][^"'`]*)?["'`]/;

// Glob imports (import.meta.glob with a path pattern). The arguments run to the
// first closing parenthesis, so type arguments, line breaks and arrays are covered.
const globCall = /import\.meta\.glob(?:<[^>]*>)?\(([^)]*)\)/g;
const quoted = /["'`]([^"'`\n]*)["'`]/g;
const moduleFiles = modules.flatMap((name) => [`${name}.ts`, `${name}.js`]);

function toRegExp(glob: string): RegExp {
  const source = glob
    .replace(/[.+^$|\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(
      /\{([^}]*)\}/g,
      (_, alternatives: string) => `(?:${alternatives.split(",").join("|")})`,
    );
  return new RegExp(`^${source}$`);
}

// Only the file-name part of a pattern is compared. The directory is not checked,
// so a wildcard pattern that could reach one of these file names counts anywhere.
function globMatchesModule(pattern: string): boolean {
  const name = pattern.slice(pattern.lastIndexOf("/") + 1);
  // Syntax that toRegExp does not convert counts as a match rather than a miss.
  if (/[[\]()!]/.test(name)) return true;
  const matcher = toRegExp(name);
  return moduleFiles.some((file) => matcher.test(file));
}

function importsModule(text: string): boolean {
  if (specifier.test(text)) return true;
  for (const [, args] of text.matchAll(globCall)) {
    for (const [, pattern] of args.matchAll(quoted)) {
      if (globMatchesModule(pattern)) return true;
    }
  }
  return false;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory() && !["target", "node_modules"].includes(entry.name))
      return sources(file);
    return entry.isFile() &&
      /\.[cm]?[jt]sx?$/.test(file) &&
      !exceptions.has(file)
      ? [file]
      : [];
  });
}

const files = [...sources("src"), ...sources("electron")];
const consumers = files.filter((file) =>
  importsModule(readFileSync(file, "utf8")),
);

it("keeps scene and event comparisons separate from existing readers and views", () => {
  expect(files).toEqual(
    expect.arrayContaining([
      ...[
        "eventCausality.ts",
        "twoPlaces.ts",
        "seasonCheck.ts",
        "ageCheck.ts",
        "useSeasonConflicts.ts",
        "ChroniclePanel.tsx",
        "ChronicleInspector.tsx",
      ].map((file) => `src/features/chronicle/${file}`),
      "src/features/timeline/timelineSceneOrder.ts",
      "src/application/composition/chatContextPreparationComposition.ts",
      "electron/shared/readDomain/features/chronicle/chronicleOrder.ts",
      "electron/shared/readDomain/features/chronicle/chronicleSnapshot.ts",
      "electron/shared/readDomain/features/codex/context/sceneTimeIndex.ts",
      "electron/shared/readDomain/core/chronicleTools.ts",
    ]),
  );
  expect([...consumers].sort()).toEqual([
    `${directory}/authorOrderGraphs.ts`,
    `${directory}/authorTimeAxis.ts`,
    // 承認済みの前後関係ビューの段組み（定義元から直接 import する）。
    `${directory}/chronicleTemporalLayout.ts`,
  ]);
});

it("keeps comparisons out of Electron writers, IPC and tools", () => {
  expect(files).toEqual(
    expect.arrayContaining([
      "electron/main/ipc.ts",
      "electron/shared/ipcContract.ts",
      "electron/shared/readDomain/core/chronicleTools.ts",
    ]),
  );
  expect(consumers.filter((file) => file.startsWith("electron/"))).toEqual([]);
});
