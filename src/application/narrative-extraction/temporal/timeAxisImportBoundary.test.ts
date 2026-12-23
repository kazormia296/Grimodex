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
  specifier.test(readFileSync(file, "utf8")),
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
  expect(consumers).toEqual([]);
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
