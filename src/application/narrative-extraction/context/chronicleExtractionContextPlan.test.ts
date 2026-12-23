import { describe, expect, it } from "vitest";
import type { CodexEntryPhase } from "@/../electron/shared/readDomain/db/schema";
import type { SceneTimeIndex } from "@/../electron/shared/readDomain/features/codex/context/sceneTimeIndex";
import {
  planChronicleExtractionContext,
  type PlanChronicleExtractionContextInput,
} from "./chronicleExtractionContextPlan";
import { digestChronicleExtractionContextPlan } from "./chronicleExtractionContextPlanDigest";
import type {
  ChronicleExtractionBudget,
  ChronicleExtractionContextEntry,
  ChronicleExtractionMentionKind,
} from "./chronicleExtractionContextPlanTypes";

const NOW = "2026-01-01T00:00:00.000Z";

const sceneTimeIndex: SceneTimeIndex = {
  readingOrder: new Map([
    ["scene-1", 0],
    ["scene-2", 1],
    ["scene-3", 2],
  ]),
  explicitStoryOrder: new Map(),
  inheritedStoryOrder: new Map(),
  liveSceneCount: 3,
  scheduledSceneCount: 0,
  revision: 1,
};

const defaultBudget: ChronicleExtractionBudget = {
  maxEntries: 10,
  maxCharsPerEntry: 1000,
};

function entry(
  overrides: Partial<ChronicleExtractionContextEntry> &
    Pick<ChronicleExtractionContextEntry, "id" | "name">,
): ChronicleExtractionContextEntry {
  return {
    summary: null,
    content: "本文の設定",
    contextMode: "mentioned",
    ...overrides,
  };
}

function phase(
  overrides: Partial<CodexEntryPhase> & Pick<CodexEntryPhase, "id" | "entryId">,
): CodexEntryPhase {
  return {
    anchorNodeId: "scene-1",
    label: "Now",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride: null,
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function mentions(
  pairs: readonly (readonly [string, ChronicleExtractionMentionKind])[],
): ReadonlyMap<string, readonly ChronicleExtractionMentionKind[]> {
  const map = new Map<string, ChronicleExtractionMentionKind[]>();
  for (const [id, kind] of pairs) {
    map.set(id, [...(map.get(id) ?? []), kind]);
  }
  return map;
}

function planFor(overrides: Partial<PlanChronicleExtractionContextInput>) {
  return planChronicleExtractionContext({
    entries: [],
    phases: [],
    sceneId: "scene-1",
    sceneTimeIndex,
    resolutionMode: { kind: "resolved", mode: "reading" },
    bodyMentions: new Map(),
    budget: defaultBudget,
    ...overrides,
  });
}

describe("chronicleExtractionContextPlan", () => {
  it("読めない概要は英語の印と本文の合計で上限を判定する", () => {
    const length = "(summary exists but cannot be read)本文".length;
    const plan = (maxCharsPerEntry: number) =>
      planFor({
        entries: [
          entry({
            id: "a",
            name: "A",
            summary: '{"type":"doc","content":[{"type":"image"}]}',
            content: "本文",
          }),
        ],
        bodyMentions: mentions([["a", "name"]]),
        budget: { ...defaultBudget, maxCharsPerEntry },
      });
    expect(plan(length).included[0].charCount).toBe(length);
    expect(plan(length - 1).dropped["over-char-budget"]).toBe(1);
  });

  it("露出 0：AI 除外の項目は、本文で名指しされても計画に現れず、文も出ない", () => {
    const plan = planFor({
      entries: [
        entry({
          id: "h",
          name: "Hidden",
          contextMode: "hidden",
          content: "SECRET-BODY-H",
        }),
        entry({
          id: "u",
          name: "Unknown",
          contextMode: "unknown-mode",
          content: "SECRET-BODY-U",
        }),
        entry({
          id: "hn",
          name: "Quiet",
          contextMode: "hidden",
          content: "SECRET-BODY-N",
        }),
        entry({ id: "m", name: "Open", content: "OPEN-BODY-M" }),
      ],
      bodyMentions: mentions([
        ["h", "name"],
        ["u", "name"],
        ["m", "name"],
      ]),
    });
    expect(plan.included.map((item) => item.entryId)).toEqual(["m"]);
    // 名指しの無い hidden の項目は数えない。
    expect(plan.dropped.hidden).toBe(2);
    const serialized = JSON.stringify(plan);
    expect(serialized).not.toContain("SECRET-BODY");
    expect(serialized).not.toContain("Hidden");
  });

  it("露出 0：場面が未解決のときは、名指しのある項目をすべて落とす", () => {
    const plan = planFor({
      entries: [
        entry({ id: "a", name: "Alpha", content: "A-BODY" }),
        entry({ id: "b", name: "Beta", content: "B-BODY" }),
      ],
      bodyMentions: mentions([
        ["a", "name"],
        ["b", "name"],
      ]),
      resolutionMode: { kind: "unresolved" },
    });
    expect(plan.included).toEqual([]);
    expect(plan.dropped.hidden).toBe(2);
  });

  it("門の順：AI 除外は、字数の上限より先に落ちる", () => {
    const plan = planFor({
      entries: [
        entry({
          id: "h",
          name: "Hidden",
          contextMode: "hidden",
          content: "x".repeat(5000),
        }),
        entry({
          id: "s",
          name: "Suppressed",
          contextMode: "suppress",
          content: "y".repeat(5000),
        }),
      ],
      bodyMentions: mentions([
        ["h", "name"],
        ["s", "name"],
      ]),
      budget: { maxEntries: 10, maxCharsPerEntry: 100 },
    });
    expect(plan.included).toEqual([]);
    expect(plan.dropped.hidden).toBe(1);
    expect(plan.dropped["mode-not-triggered"]).toBe(1);
    expect(plan.dropped["over-char-budget"]).toBe(0);
  });

  it("本文の名指し：suppress は渡さず、mentioned と always は渡す", () => {
    const plan = planFor({
      entries: [
        entry({ id: "s", name: "Suppressed", contextMode: "suppress" }),
        entry({ id: "m", name: "Mentioned", contextMode: "mentioned" }),
        entry({ id: "a", name: "Always", contextMode: "always" }),
      ],
      bodyMentions: mentions([
        ["s", "name"],
        ["m", "name"],
        ["a", "name"],
      ]),
    });
    expect(plan.included.map((item) => item.entryId)).toEqual(["a", "m"]);
    expect(plan.dropped["mode-not-triggered"]).toBe(1);
  });

  it("行に無い名指し：渡された行に無い項目は数えて落とす", () => {
    const plan = planFor({
      entries: [entry({ id: "a", name: "Alpha" })],
      bodyMentions: mentions([["ghost", "name"]]),
    });
    expect(plan.included).toEqual([]);
    expect(plan.dropped["entry-not-provided"]).toBe(1);
  });

  it("時点：Phase は場面の時点で効き、適用した Phase の ID を出す", () => {
    const entries = [
      entry({
        id: "p",
        name: "Phased",
        contextMode: "hidden",
        content: "PHASE-BODY",
      }),
    ];
    const phases = [
      phase({
        id: "ph-1",
        entryId: "p",
        anchorNodeId: "scene-2",
        contextModeOverride: "mentioned",
      }),
    ];
    const before = planFor({
      entries,
      phases,
      sceneId: "scene-1",
      bodyMentions: mentions([["p", "name"]]),
    });
    expect(before.included).toEqual([]);
    expect(before.dropped.hidden).toBe(1);

    const after = planFor({
      entries,
      phases,
      sceneId: "scene-2",
      bodyMentions: mentions([["p", "name"]]),
    });
    expect(after.included).toEqual([
      {
        entryId: "p",
        reason: "current-mention",
        mentionKind: "name",
        mode: "mentioned",
        appliedPhaseIds: ["ph-1"],
        charCount: "PHASE-BODY".length,
      },
    ]);
  });

  it("時点：本文の契機は、基の mode ではなく解決後の mode で判定する", () => {
    // 基は suppress だが、Phase で mentioned になる項目は渡す。
    const released = planFor({
      entries: [
        entry({
          id: "x",
          name: "Released",
          contextMode: "suppress",
          content: "X",
        }),
      ],
      phases: [
        phase({
          id: "ph-x",
          entryId: "x",
          anchorNodeId: "scene-1",
          contextModeOverride: "mentioned",
        }),
      ],
      bodyMentions: mentions([["x", "name"]]),
    });
    expect(released.included.map((item) => item.entryId)).toEqual(["x"]);
    expect(released.included[0]?.mode).toBe("mentioned");
    // 基が hidden でない項目は、mode が変わっても文は基のまま。適用した Phase の ID は、
    // hidden から解除された項目にだけ付く（判定の既存の定義）。
    expect(released.included[0]?.appliedPhaseIds).toEqual([]);

    // 基は mentioned だが、Phase で suppress になる項目は渡さない。
    const narrowed = planFor({
      entries: [
        entry({
          id: "y",
          name: "Narrowed",
          contextMode: "mentioned",
          content: "Y",
        }),
      ],
      phases: [
        phase({
          id: "ph-y",
          entryId: "y",
          anchorNodeId: "scene-1",
          contextModeOverride: "suppress",
        }),
      ],
      bodyMentions: mentions([["y", "name"]]),
    });
    expect(narrowed.included).toEqual([]);
    expect(narrowed.dropped["mode-not-triggered"]).toBe(1);
  });

  it("決定性：入力の順を変えても、計画と摘要は同じになる", async () => {
    const alpha = entry({ id: "a", name: "Alpha" });
    const beta = entry({ id: "b", name: "Beta" });
    const gamma = entry({ id: "c", name: "Gamma" });
    const first = planFor({
      entries: [alpha, beta, gamma],
      bodyMentions: mentions([
        ["a", "name"],
        ["b", "alias"],
        ["c", "name"],
      ]),
    });
    const second = planFor({
      entries: [gamma, beta, alpha],
      bodyMentions: mentions([
        ["c", "name"],
        ["b", "alias"],
        ["a", "name"],
      ]),
    });
    expect(second).toEqual(first);
    // 名指しの強さが先、その中で name、id の順。
    expect(first.included.map((item) => item.entryId)).toEqual(["a", "c", "b"]);
    expect(await digestChronicleExtractionContextPlan(second)).toBe(
      await digestChronicleExtractionContextPlan(first),
    );
  });

  it("予算：強さ、名、id の順に入れ、上限を超えた項目は切らずに落とす", () => {
    const plan = planFor({
      entries: [
        entry({ id: "x", name: "Xray", content: "short" }),
        entry({ id: "y", name: "Yankee", content: "0123456789" }),
        entry({ id: "z", name: "Zulu", content: "z".repeat(200) }),
        entry({ id: "w", name: "Whiskey", content: "01234" }),
      ],
      bodyMentions: mentions([
        ["x", "alias"],
        ["y", "name"],
        ["z", "name"],
        ["w", "name"],
      ]),
      budget: { maxEntries: 2, maxCharsPerEntry: 50 },
    });
    expect(plan.included.map((item) => item.entryId)).toEqual(["w", "y"]);
    expect(plan.dropped["over-char-budget"]).toBe(1);
    expect(plan.dropped["over-entry-budget"]).toBe(1);
    expect(plan.included.map((item) => item.mentionKind)).toEqual([
      "name",
      "name",
    ]);
  });

  it("予算：上限の値が安全な整数でなければ、計画を立てずに例外にする", () => {
    expect(() =>
      planFor({ budget: { maxEntries: -1, maxCharsPerEntry: 10 } }),
    ).toThrow(RangeError);
    expect(() =>
      planFor({ budget: { maxEntries: 1, maxCharsPerEntry: 1.5 } }),
    ).toThrow(RangeError);
  });

  it("分離：計画の項目は文を持たず、型の上でも文の欄に触れない", () => {
    const plan = planFor({
      entries: [entry({ id: "m", name: "Mentioned", content: "BODY-ONLY" })],
      bodyMentions: mentions([["m", "name"]]),
    });
    expect(Object.keys(plan.included[0] ?? {}).sort()).toEqual([
      "appliedPhaseIds",
      "charCount",
      "entryId",
      "mentionKind",
      "mode",
      "reason",
    ]);
    expect(JSON.stringify(plan)).not.toContain("BODY-ONLY");
    // @ts-expect-error 計画の項目には文の欄が無い。
    expect(plan.included[0]?.content).toBeUndefined();
  });
});
