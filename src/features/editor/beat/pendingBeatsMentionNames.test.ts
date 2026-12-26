import { describe, it, expect, vi, beforeEach } from "vitest";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import {
  buildPendingBeatsSection,
  pendingBeatCodexMentionIds,
} from "./pendingBeatsContext";
import { visiblePendingBeatNames } from "./visiblePendingBeatNames";
import type { UnplacedBeat } from "./unplacedBeatsStore";

vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: vi.fn(),
}));

const placedDoc = {
  type: "doc",
  content: [
    {
      type: "sceneBeat",
      attrs: { id: "b1" },
      content: [{ type: "text", text: "今" }],
    },
    {
      type: "sceneBeat",
      attrs: { id: "b2" },
      content: [
        { type: "text", text: "進む" },
        { type: "mention", attrs: { id: "a", label: "旧名", role: "target" } },
      ],
    },
  ],
};

const unplaced: UnplacedBeat[] = [
  {
    id: "u1",
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [
      { type: "text", text: "戻る" },
      { type: "mention", attrs: { id: "a", label: "旧名", role: "target" } },
    ],
  },
];

const names = (map: Record<string, string>) => new Map(Object.entries(map));

describe("予定ビートの言及の名前", () => {
  it("言及の文字は、resolveMentionName の今の名前だけを出す", () => {
    const section = buildPendingBeatsSection({
      sceneDocJson: placedDoc,
      unplacedBeats: [],
      resolveCharacterName: () => null,
      resolveMentionName: (id) => (id === "a" ? "新名" : null),
      currentBeatId: null,
    });
    expect(section).toContain("進む@新名");
    expect(section).not.toContain("旧名");
  });

  it("名前を返さない言及は、言及の文字を空にする（保存された label は出さない）", () => {
    const section = buildPendingBeatsSection({
      sceneDocJson: placedDoc,
      unplacedBeats: [],
      resolveCharacterName: () => null,
      resolveMentionName: () => null,
      currentBeatId: null,
    });
    expect(section).toContain("] 進む");
    expect(section).not.toContain("@");
    expect(section).not.toContain("旧名");
  });

  it("resolveMentionName を渡さない時も、保存された label は出さない", () => {
    const section = buildPendingBeatsSection({
      sceneDocJson: placedDoc,
      unplacedBeats: [],
      resolveCharacterName: () => null,
      currentBeatId: null,
    });
    expect(section).toContain("] 進む");
    expect(section).not.toContain("旧名");
  });

  it("場面の言及（kind が scene）は、従来どおり label を出す", () => {
    const section = buildPendingBeatsSection({
      sceneDocJson: {
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: { id: "b1" },
            content: [
              {
                type: "mention",
                attrs: { id: "s1", label: "場面名", kind: "scene" },
              },
            ],
          },
        ],
      },
      unplacedBeats: [],
      resolveCharacterName: () => null,
      currentBeatId: null,
    });
    expect(section).toContain("@場面名");
  });

  it("未配置ビートの言及も同じ規則で、今の名前だけを出す", () => {
    const section = buildPendingBeatsSection({
      sceneDocJson: null,
      unplacedBeats: unplaced,
      resolveCharacterName: () => null,
      resolveMentionName: (id) => (id === "a" ? "新名" : null),
      currentBeatId: null,
    });
    expect(section).toContain("戻る@新名");
    expect(section).not.toContain("旧名");
  });

  it("言及の id は、予定ビート（配置済み・未配置）に出るものだけを集める", () => {
    const ids = pendingBeatCodexMentionIds({
      sceneDocJson: placedDoc,
      unplacedBeats: unplaced,
      currentBeatId: null,
    });
    expect(ids).toEqual(["a"]);
  });
});

describe("visiblePendingBeatNames", () => {
  const visible = vi.mocked(visibleCodexForAi);
  const entries = [
    { id: "a", name: "新名" },
    { id: "b", name: "別の名前" },
  ];
  const source = {
    sceneDocJson: placedDoc,
    unplacedBeats: [],
    currentBeatId: null,
  };

  beforeEach(() => {
    visible.mockReset();
  });

  it("見せてよい言及の項目だけ、今の名前を返す", async () => {
    visible.mockResolvedValue({
      ids: ["a"],
      summaries: new Map(),
      suppressed: new Set(),
    });
    const result = await visiblePendingBeatNames(source, entries, {
      projectId: "p1",
      sceneId: "s1",
    });
    expect(visible).toHaveBeenCalledWith(["a"], {
      projectId: "p1",
      sceneId: "s1",
    });
    expect(result).toEqual(names({ a: "新名" }));
  });

  it("見せてよくない項目は、名前を返さない", async () => {
    visible.mockResolvedValue({
      ids: [],
      summaries: new Map(),
      suppressed: new Set(),
    });
    const result = await visiblePendingBeatNames(source, entries, {
      projectId: "p1",
      sceneId: "s1",
    });
    expect(result.size).toBe(0);
  });

  it("判定が失敗したら、名前は 1 つも返さない", async () => {
    visible.mockRejectedValue(new Error("判定に失敗"));
    const result = await visiblePendingBeatNames(source, entries, {
      projectId: "p1",
      sceneId: "s1",
    });
    expect(result.size).toBe(0);
  });

  it("言及が無ければ、判定を呼ばない", async () => {
    const result = await visiblePendingBeatNames(
      { ...source, sceneDocJson: null },
      entries,
      { projectId: "p1", sceneId: "s1" },
    );
    expect(visible).not.toHaveBeenCalled();
    expect(result.size).toBe(0);
  });
});
