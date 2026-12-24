import { beforeEach, expect, it, vi } from "vitest";
import { findRelationPaths } from "@/../electron/shared/codexRelationPaths";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { debugLog } from "@/lib/debugLog";
import * as index from "../context/sources/codexContextIndex";
import {
  checkRelationPathForChat,
  rebuildRelationPath,
} from "./checkRelationPathForChat";

const db = vi.hoisted(() => ({
  entries: vi.fn(),
  relations: vi.fn(),
  project: vi.fn(),
  phases: vi.fn(),
  types: vi.fn(),
}));
vi.mock("@/features/codex/api", () => ({
  listCodexEntriesForContextByIds: db.entries,
}));
vi.mock("@/features/codex/codexRelationApi", () => ({
  listCodexRelations: db.relations,
}));
vi.mock("@/features/codex/typeApi", () => ({ listCodexTypes: db.types }));
vi.mock("@/features/project/contextAtoms", () => ({
  fetchProjectContext: db.project,
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: db.phases,
}));

const entryIds = ["a", "b", "c"];
const rows = entryIds.map((id) => ({
  id,
  name: id.toUpperCase(),
  contextMode: "mentioned",
  type: "character",
  summary: null,
}));
const relations = [
  {
    id: "1",
    fromCodexId: "a",
    toCodexId: "b",
    directionality: "directed",
    label: " 父 ",
  },
  {
    id: "2",
    fromCodexId: "c",
    toCodexId: "b",
    directionality: "directed",
    label: "師",
    inverseLabel: "弟子",
  },
];
/** 組み立ての時点で捕まえた時期の解決。beforeEach で入れた store と同じ値。 */
const temporalResolution = {
  sceneTimeIndex: {
    ...usePhaseStore.getState().sceneTimeIndex,
    readingOrder: new Map([
      ["1", 0],
      ["2", 1],
      ["3", 2],
    ]),
  },
  resolutionMode: "reading",
};
const input = {
  projectId: "p",
  anchor: { kind: "scene", sceneId: "2" } as const,
  temporalResolution,
  entryIds,
  shown: null,
};
async function initial() {
  const result = await checkRelationPathForChat(input);
  if (result.kind !== "ok") throw new Error(result.kind);
  return result;
}
beforeEach(() => {
  vi.restoreAllMocks();
  db.entries.mockResolvedValue(rows);
  db.relations.mockResolvedValue(relations);
  db.types.mockResolvedValue([{ slug: "custom", label: "人物" }]);
  db.project.mockResolvedValue({ language: "ja" });
  db.phases.mockResolvedValue([]);
  usePhaseStore.setState({
    resolutionMode: "reading",
    projectResolutionModeMissing: false,
    sceneTimeIndex: {
      ...usePhaseStore.getState().sceneTimeIndex,
      readingOrder: new Map([
        ["1", 0],
        ["2", 1],
        ["3", 2],
      ]),
    },
  });
});

it.each([
  ["hidden", "mentioned", null, "hidden"],
  ["hidden", "mentioned", "1", "hidden"],
  ["hidden", "mentioned", "2", "ok"],
  ["hidden", "mentioned", "3", "ok"],
  ["mentioned", "hidden", "2", "ok"],
  ["mentioned", "hidden", null, "ok"],
  ["mentioned", "unknown", null, "hidden"],
] as const)(
  "基本 %s・時期 %s・場面 %s の判定",
  async (contextMode, contextModeOverride, sceneId, kind) => {
    db.entries.mockResolvedValue([
      rows[0],
      { ...rows[1], contextMode },
      rows[2],
    ]);
    db.phases.mockResolvedValue([
      {
        id: "phase",
        entryId: "b",
        anchorNodeId: "2",
        contextModeOverride,
        summaryOverride: null,
        contentOverride: null,
      },
    ]);
    const anchor = sceneId
      ? { kind: "scene" as const, sceneId }
      : { kind: "base" as const };
    expect((await checkRelationPathForChat({ ...input, anchor })).kind).toBe(
      kind,
    );
  },
);

it.each([
  [
    "欠落",
    readAiPhaseModeValue({
      resolutionMode: "reading",
      projectResolutionModeMissing: true,
    }),
  ],
  ["未知", "bogus"],
] as const)(
  "解決方式が%sのとき、store が解決できる値でも判定は全て隠す",
  async (_label, resolutionMode) => {
    expect(
      await checkRelationPathForChat({
        ...input,
        temporalResolution: { ...temporalResolution, resolutionMode },
      }),
    ).toEqual({ kind: "hidden" });
  },
);
it("見せた後に途中の項目が除外されたら新しい判定で断る", async () => {
  const shown = await initial();
  db.entries.mockResolvedValue([
    rows[0],
    { ...rows[1], contextMode: "hidden" },
    rows[2],
  ]);
  expect(await checkRelationPathForChat({ ...input, shown })).toEqual({
    kind: "hidden",
  });
});
it("文が同じでも手動のみへの変更を確認し、新しい判定なら送れる", async () => {
  const shown = await initial();
  expect(shown.shownText).toBe("BはAの父。CはBの弟子。");
  db.entries.mockResolvedValue([
    rows[0],
    { ...rows[1], contextMode: "suppress" },
    rows[2],
  ]);
  const next = await checkRelationPathForChat({ ...input, shown });
  if (next.kind !== "changed") throw new Error(next.kind);
  expect(next.shownText).toBe(shown.shownText);
  expect(next.shownDecisions[1].decision).toBe("suppress");
  expect((await checkRelationPathForChat({ ...input, shown: next })).kind).toBe(
    "ok",
  );
});
it("同名の種類と作品の言語を読み直す", async () => {
  db.project.mockResolvedValue({ language: "en" });
  db.entries.mockResolvedValue([
    rows[0],
    { ...rows[1], name: "A", type: "custom" },
    rows[2],
  ]);
  const shown = await initial();
  expect(shown.shownText).toContain("A (人物) is A (Character)'s");
  db.types.mockResolvedValue([{ slug: "custom", label: "生徒" }]);
  expect(await checkRelationPathForChat({ ...input, shown })).toMatchObject({
    kind: "changed",
    shownText: expect.stringContaining("A (生徒)"),
  });
});
it("項目・表裏の名前・平行する関係の増減を再確認する", async () => {
  const shown = await initial();
  const check = () => checkRelationPathForChat({ ...input, shown });
  db.entries.mockResolvedValueOnce([
    { ...rows[0], name: "新" },
    ...rows.slice(1),
  ]);
  expect((await check()).kind).toBe("changed");
  for (const change of [{ label: "母" }, { inverseLabel: "子" }]) {
    db.relations.mockResolvedValueOnce(
      relations.map((r) => ({ ...r, ...change })),
    );
    expect((await check()).kind).toBe("changed");
  }
  db.relations.mockResolvedValueOnce([
    ...relations,
    { ...relations[0], id: "3", label: " ", relationType: "兄" },
  ]);
  const added = await check();
  expect(added).toMatchObject({
    kind: "changed",
    shownText: expect.stringContaining("BはAの兄。"),
  });
  if (added.kind !== "changed") return;
  expect(
    (await checkRelationPathForChat({ ...input, shown: added })).kind,
  ).toBe("changed");
  db.relations.mockResolvedValueOnce(relations.slice(1));
  expect((await check()).kind).toBe("missing");
  db.entries.mockResolvedValueOnce(rows.slice(1));
  expect((await check()).kind).toBe("missing");
});
it("不明な向き、作品・判定の読みの失敗、判定の欠けでは送らない", async () => {
  const shown = await initial();
  const check = () => checkRelationPathForChat({ ...input, shown });
  const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
  db.relations.mockResolvedValueOnce([
    { ...relations[0], directionality: "?" },
    relations[1],
  ]);
  expect((await check()).kind).toBe("unavailable");
  db.project.mockResolvedValueOnce(null);
  expect((await check()).kind).toBe("unavailable");
  db.phases.mockRejectedValueOnce(new Error("秘密の名前・ID・元の message"));
  expect((await check()).kind).toBe("unavailable");
  vi.spyOn(index, "resolveCodexContextRows").mockReturnValueOnce({
    resolvedById: new Map(),
    phasesByEntry: new Map(),
  });
  expect((await check()).kind).toBe("unavailable");
  expect(warn.mock.calls).toEqual([
    ["relation-path", "relations"],
    ["relation-path", "project"],
    ["relation-path", "phases"],
    ["relation-path", "visibility"],
  ]);
});
it("確認中に作品が切り替わったら渡さない", async () => {
  db.phases.mockImplementationOnce(async () => {
    usePhaseStore.setState((state) => ({
      projectEpoch: state.projectEpoch + 1,
    }));
    return [];
  });
  expect((await checkRelationPathForChat(input)).kind).toBe("unavailable");
});
it("平行する関係を含む図で、隣同士から組み直した道が探索結果と一致する", () => {
  let seed = 7;
  const pick = () => String((seed = (seed * 16807) % 2147483647) % 7);
  let count = 0;
  for (let i = 0; i < 30; i++) {
    const edges = Array.from({ length: 30 }, (_, id) => ({
      id: String(id),
      fromCodexId: pick(),
      toCodexId: pick(),
      directionality: "directed" as const,
    }));
    const result = findRelationPaths({
      relations: edges,
      allowedEntryIds: new Set(
        edges.flatMap((e) => [e.fromCodexId, e.toCodexId]),
      ),
      startId: "0",
      endId: "6",
      direction: "ignore",
      maxHops: 4,
      maxExpansions: 500,
      maxPaths: 10,
    });
    if (result.kind === "searched")
      for (const path of result.paths) {
        expect(rebuildRelationPath(path.entryIds, edges)).toEqual(path);
        count++;
      }
  }
  expect(count).toBeGreaterThan(100);
});
