// aiPhaseModeFold.json は、AI 用の畳み込みで段階を 1 つ当てた後の設定の表。
// Native の復元の写し（trash_bin/exposure.rs）がこの表を読むので、製品の畳み込みと同じことをここで固定する。
import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import type { CodexEntryPhase } from "../../db/schema.js";
import type { SceneTimeIndex } from "./context/sceneTimeIndex.js";
import { resolveCodexState } from "./phaseResolver.js";

const table = JSON.parse(
  readFileSync(new URL("./aiPhaseModeFold.json", import.meta.url), "utf8"),
) as {
  strictness: string[];
  step: Record<string, Record<string, string>>;
};

const OVERRIDES = [null, "always", "mentioned", "suppress", "hidden"] as const;
const SCENES = ["s1", "s2", "s3"];
const index: SceneTimeIndex = {
  readingOrder: new Map(SCENES.map((id, order) => [id, order])),
  explicitStoryOrder: new Map(),
  inheritedStoryOrder: new Map(),
  liveSceneCount: SCENES.length,
  scheduledSceneCount: 0,
  revision: 0,
};

function sequences(length: number): (typeof OVERRIDES)[number][][] {
  if (length === 0) return [[]];
  return sequences(length - 1).flatMap((head) =>
    OVERRIDES.map((tail) => [...head, tail]),
  );
}

it("表の 1 段は、製品の AI 用の畳み込みと全部の組み合わせで一致する", () => {
  const modes = Object.keys(table.step);
  expect([...modes].sort()).toEqual([...table.strictness].sort());
  for (const base of modes) {
    for (let length = 0; length <= SCENES.length; length++) {
      for (const overrides of sequences(length)) {
        const phases: CodexEntryPhase[] = overrides.map((mode, order) => ({
          id: `phase-${order}`,
          entryId: "entry",
          anchorNodeId: SCENES[order],
          label: "段階",
          summaryOverride: null,
          contentOverride: `本文-${order}`,
          contextModeOverride: mode,
          version: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        }));
        const resolved = resolveCodexState(
          { summary: null, content: "本文", contextMode: base },
          phases,
          new Map(),
          new Map(),
          { kind: "scene", sceneId: "s3" },
          index,
          "reading",
          { foldForAi: true },
        );
        const expected = overrides.reduce<string>(
          (mode, override) => table.step[mode][override ?? "none"],
          base,
        );
        const shown = overrides.findLastIndex((mode) => mode !== "hidden");
        expect(
          [resolved.contextMode, resolved.content],
          `${base} ${overrides.join(",")}`,
        ).toEqual([expected, shown < 0 ? "本文" : `本文-${shown}`]);
      }
    }
  }
});
