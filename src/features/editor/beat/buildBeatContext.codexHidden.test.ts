// @vitest-environment happy-dom
import {
  unreadableSummary,
  unreadableMark,
} from "@/../electron/shared/summaryTestCases";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { beforeEach, describe, expect, it, vi } from "vitest";

// beat が AI へ送る Codex の要約は、作者が hidden（AI に秘匿）と印したものを含まない。
// DB は where を解釈しない fake で、project の全 Codex を返す。

interface FakeRow {
  id: string;
  summary: string | null;
  contextMode: string;
}

const h = vi.hoisted(() => ({
  rows: [] as FakeRow[],
  failDb: false,
  phases: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async (ids: string[]) =>
    h.phases.filter((p) => ids.includes(String(p["entryId"]))),
}));
vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  const query = () => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      where: () => chain,
      then: (
        resolve: (v: unknown[]) => unknown,
        reject: (r: unknown) => unknown,
      ) =>
        (h.failDb
          ? Promise.reject(new Error("db down"))
          : Promise.resolve(table === codexEntries ? h.rows : [])
        ).then(resolve, reject),
    };
    return chain;
  };
  return { db: { select: query } };
});

import { Editor } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import type { CodexEntry } from "@/features/codex/api";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import { buildBeatContextForGeneration } from "./buildBeatContext";
import { buildBeatMessages } from "./beatPromptBuilder";

const scene = {
  id: "scene-1",
  projectId: "p1",
  parentId: null,
  nodeType: "scene" as const,
  title: "場面",
  synopsis: null,
  intent: null,
  sortOrder: "a0",
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};

function makeEntry(
  id: string,
  name: string,
  summary: string,
  contextMode: string,
): CodexEntry {
  return {
    id,
    projectId: "p1",
    parentId: null,
    type: "character",
    name,
    summary,
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    tagsCache: null,
    contextMode,
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  } as CodexEntry;
}

function createEditorWithBeat(
  content: Record<string, unknown>[],
  pov: string | null = null,
) {
  const editor = new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
    content: "<p>シーン冒頭の文。</p>",
  });
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: "b1", beatType: "free", pov, collapsed: false },
      content,
    })
    .run();
  return editor;
}

describe("buildBeatContextForGeneration — hidden の Codex", () => {
  beforeEach(() => {
    h.failDb = false;
    h.phases = [];
    const entries = [
      makeEntry("char-akane", "朱音", "主人公。雨を嫌う。", "mentioned"),
      makeEntry("char-rin", "凛", "作者が秘匿した要約", "hidden"),
      makeEntry("char-sup", "雫", "suppress の要約", "suppress"),
    ];
    h.rows = entries.map((e) => ({
      id: e.id,
      summary: e.summary,
      contextMode: e.contextMode,
    }));
    useCodexStore.setState({ entries });
    useWorkspaceStore.setState({ activeWorkspaceName: "テスト作品" });
    useTreeStore.setState({ nodes: [] });
    useCodexHighlightStore.setState({ matchedEntryIds: [] });
  });

  it.each([
    [
      "Beat の除外を場面の公開 POV で置き換えない",
      "char-rin",
      "char-akane",
      false,
      null,
    ],
    ["場面から継承した除外 POV", null, "char-rin", false, null],
    ["公開の Beat POV", "char-akane", "char-rin", false, "朱音"],
    ["場面から継承した公開 POV", null, "char-akane", false, "朱音"],
    ["判定失敗", "char-akane", null, true, null],
  ] as const)(
    "送信文の視点名: %s",
    async (_, beatPov, scenePov, failDb, expected) => {
      h.failDb = failDb;
      useTreeStore.setState({
        nodes: [{ ...scene, povCharacterId: scenePov }],
      });
      const editor = createEditorWithBeat(
        [{ type: "text", text: "歩く" }],
        beatPov,
      );
      try {
        const result = await buildBeatContextForGeneration(
          editor,
          "b1",
          scene.id,
          "p1",
        );
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const prompt = buildBeatMessages(result.ctx)
          .map((m) => m.content)
          .join("\n");
        expect(prompt).not.toContain("凛");
        if (expected) expect(prompt).toContain(expected);
        else expect(prompt).not.toContain("朱音");
        expect(result.ctx.povName).toBe(expected);
        expect(result.ctx.codexSummaries).toBe("");
      } finally {
        editor.destroy();
      }
    },
  );

  it("POV を含む照会だけ DB が失敗しても検出した公開要約は残る", async () => {
    const resolve = visibility.visibleCodexForAi;
    const lookup = vi
      .spyOn(visibility, "visibleCodexForAi")
      .mockImplementation((ids, scope) => {
        h.failDb = ids.includes("char-sup");
        return resolve(ids, scope);
      });
    const editor = createEditorWithBeat(
      [{ type: "text", text: "歩く" }],
      "char-sup",
    );
    useCodexHighlightStore.setState({ matchedEntryIds: ["char-akane"] });
    try {
      expect(
        await buildBeatContextForGeneration(editor, "b1", scene.id, "p1"),
      ).toMatchObject({
        ok: true,
        ctx: { povName: null, codexSummaries: "- 朱音: 主人公。雨を嫌う。" },
      });
    } finally {
      lookup.mockRestore();
      editor.destroy();
    }
  });

  it("検出済みの hidden は要約を渡さない（それ以外は今のまま）", async () => {
    const editor = createEditorWithBeat([{ type: "text", text: "雨の夜" }]);
    useCodexHighlightStore.setState({
      matchedEntryIds: ["char-akane", "char-rin", "char-sup"],
    });
    const result = await buildBeatContextForGeneration(
      editor,
      "b1",
      "scene-1",
      "p1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ctx.codexSummaries).toContain("- 朱音: 主人公。雨を嫌う。");
      expect(result.ctx.codexSummaries).toContain("- 雫: suppress の要約");
      expect(result.ctx.codexSummaries).not.toContain("凛");
      expect(result.ctx.codexSummaries).not.toContain("作者が秘匿した要約");
    }
    editor.destroy();
  });

  it("beat の @mention 経由の hidden も要約を渡さない", async () => {
    const editor = createEditorWithBeat([
      {
        type: "mention",
        attrs: { id: "char-rin", label: "凛", role: "actor" },
      },
      { type: "text", text: " が裏切る" },
    ]);
    const result = await buildBeatContextForGeneration(
      editor,
      "b1",
      "scene-1",
      "p1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ctx.codexSummaries).toBe("");
    }
    editor.destroy();
  });

  it("hidden の判定に失敗したら fail-closed で要約を渡さず、生成の文脈は作る", async () => {
    h.failDb = true;
    const editor = createEditorWithBeat([{ type: "text", text: "雨の夜" }]);
    useCodexHighlightStore.setState({ matchedEntryIds: ["char-akane"] });
    const result = await buildBeatContextForGeneration(
      editor,
      "b1",
      "scene-1",
      "p1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ctx.codexSummaries).toBe("");
    editor.destroy();
  });
  it("hidden でない項目の要約は Phase の summaryOverride があっても base のまま", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "p1",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        node("scene-1", "a0"),
        node("scene-2", "a1"),
      ]),
      resolutionMode: "reading",
    });
    h.phases = ["char-akane", "char-sup"].map((entryId) => ({
      id: `ph-${entryId}`,
      entryId,
      anchorNodeId: "scene-2",
      label: "後半",
      summaryOverride: "Phase の要約",
      contentOverride: null,
      contextModeOverride: null,
      version: 0,
      createdAt: now,
      updatedAt: now,
    }));
    const editor = createEditorWithBeat([{ type: "text", text: "雨の夜" }]);
    useCodexHighlightStore.setState({
      matchedEntryIds: ["char-akane", "char-sup"],
    });
    const result = await buildBeatContextForGeneration(
      editor,
      "b1",
      "scene-2",
      "p1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ctx.codexSummaries).toContain("- 朱音: 主人公。雨を嫌う。");
      expect(result.ctx.codexSummaries).toContain("- 雫: suppress の要約");
      expect(result.ctx.codexSummaries).not.toContain("Phase の要約");
    }
    editor.destroy();
  });

  it("Phase で hidden が解除された項目は解決後の要約を渡す", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "p1",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        node("scene-1", "a0"),
        node("scene-2", "a1"),
      ]),
      resolutionMode: "reading",
    });
    h.phases = [
      {
        id: "ph-rin",
        entryId: "char-rin",
        anchorNodeId: "scene-2",
        label: "公開",
        summaryOverride: "公開された要約",
        contentOverride: null,
        contextModeOverride: "mentioned",
        version: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const editor = createEditorWithBeat(
      [{ type: "text", text: "雨の夜" }],
      "char-rin",
    );
    useCodexHighlightStore.setState({ matchedEntryIds: ["char-rin"] });
    const result = await buildBeatContextForGeneration(
      editor,
      "b1",
      "scene-2",
      "p1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ctx.povName).toBe("凛");
      expect(result.ctx.codexSummaries).toBe("- 凛: 公開された要約");
    }
    editor.destroy();
  });

  it.each([null, summaryDocFromPlain('{"type":"doc"}')])(
    "Phase で公開された項目は解決後の要約を渡す (%s)",
    async (summaryOverride) => {
      if (summaryOverride === null)
        h.rows.find((row) => row.id === "char-rin")!.summary =
          summaryDocFromPlain('{"type":"doc"}');
      const now = "2026-01-01T00:00:00.000Z";
      const node = (id: string, sortOrder: string) => ({
        id,
        projectId: "p1",
        parentId: null,
        nodeType: "scene" as const,
        title: id,
        synopsis: null,
        intent: null,
        sortOrder,
        status: null,
        storyTimeOrder: null,
        storyTimeLabel: null,
        povCharacterId: null,
        locationId: null,
        charCount: 0,
        createdAt: now,
        updatedAt: now,
      });
      usePhaseStore.setState({
        sceneTimeIndex: buildSceneTimeIndex([
          node("scene-1", "a0"),
          node("scene-2", "a1"),
        ]),
        resolutionMode: "reading",
      });
      h.phases = [
        {
          id: "ph-rin",
          entryId: "char-rin",
          anchorNodeId: "scene-2",
          label: "公開",
          summaryOverride,
          contentOverride: null,
          contextModeOverride: "mentioned",
          version: 0,
          createdAt: now,
          updatedAt: now,
        },
      ];
      const editor = createEditorWithBeat([{ type: "text", text: "雨の夜" }]);
      useCodexHighlightStore.setState({ matchedEntryIds: ["char-rin"] });
      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-2",
        "p1",
      );
      h.phases[0]!.summaryOverride = unreadableSummary;
      const marked = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-2",
        "p1",
      );
      editor.destroy();
      expect(result).toMatchObject({
        ok: true,
        ctx: { codexSummaries: '- 凛: {"type":"doc"}' },
      });
      expect(marked).toMatchObject({
        ok: true,
        ctx: { codexSummaries: `- 凛: ${unreadableMark}` },
      });
    },
  );

  it("起点を失った hidden Phase を飛ばし、ビートには base の要約だけを渡す（N5）", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([scene]),
      resolutionMode: "reading",
    });
    h.phases = [
      {
        id: "ph-akane",
        entryId: "char-akane",
        anchorNodeId: null,
        label: "秘匿 Phase の名前",
        summaryOverride: "秘匿 Phase の要約",
        contentOverride: "秘匿 Phase の本文",
        contextModeOverride: "hidden",
        version: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const editor = createEditorWithBeat([{ type: "text", text: "雨の夜" }]);
    useCodexHighlightStore.setState({ matchedEntryIds: ["char-akane"] });
    const result = await buildBeatContextForGeneration(
      editor,
      "b1",
      "scene-1",
      "p1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ctx.codexSummaries).toBe("- 朱音: 主人公。雨を嫌う。");
      expect(JSON.stringify(result.ctx)).not.toContain("秘匿 Phase");
    }
    editor.destroy();
  });
});
