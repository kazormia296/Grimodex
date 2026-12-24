import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { schema } from "prosemirror-schema-basic";
import type { Editor } from "@tiptap/core";
import {
  unreadableSummary,
  unreadableMark,
} from "@/../electron/shared/summaryTestCases";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

// インライン AI が AI へ送る Codex の要約は、作者が hidden（AI に秘匿）と印したものを含まない。

const h = vi.hoisted(() => ({
  rows: [] as Array<{
    id: string;
    summary: string | null;
    contextMode: string;
  }>,
  phases: [] as Array<Record<string, unknown>>,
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
        Promise.resolve(table === codexEntries ? h.rows : []).then(
          resolve,
          reject,
        ),
    };
    return chain;
  };
  return { db: { select: query } };
});

import { toast } from "sonner";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import type { DocumentKey } from "../document/documentKey";
import type { InlineAiContext } from "./inlineAiTypes";
import { buildSystemPrompt, buildUserPrompt } from "./inlineAiApi";
import {
  captureEditorSendSnapshot,
  isEditorSendSnapshotCurrent,
  sendWhenFresh,
} from "./sendWhenFresh";
import { buildInlineAiContextForSend } from "./inlineAiContext";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";

function editorLike(text: string): Editor {
  const state = EditorState.create({
    doc: schema.nodes.doc.create({}, [
      schema.nodes.paragraph.create({}, [schema.text(text)]),
    ]),
  });
  const withSel = state.apply(
    state.tr.setSelection(TextSelection.create(state.doc, 1, 1)),
  );
  return {
    state: withSel,
    getText: () => withSel.doc.textBetween(0, withSel.doc.content.size, "\n"),
  } as unknown as Editor;
}

const ENTRIES = [
  { id: "a", name: "Alice", summary: "勇敢な騎士", contextMode: "mentioned" },
  {
    id: "b",
    name: "Bob",
    summary: "作者が秘匿した要約",
    contextMode: "hidden",
  },
  {
    id: "c",
    name: "Carol",
    summary: "suppress の要約",
    contextMode: "suppress",
  },
];

describe("buildInlineAiContextForSend", () => {
  beforeEach(() => {
    h.rows = ENTRIES.map(({ id, summary, contextMode }) => ({
      id,
      summary,
      contextMode,
    }));
  });

  it("検出済みの hidden は要約を渡さない（それ以外は今のまま）", async () => {
    const ctx = await buildInlineAiContextForSend({
      editor: editorLike("x"),
      projectTitle: "P",
      sceneTitle: "S",
      matchedCodexIds: ["a", "b", "c"],
      codexEntries: ENTRIES,
      projectId: "p1",
      sceneId: "scene-1",
    });
    expect(ctx.codexSummaries).toBe(
      "- Alice: 勇敢な騎士\n- Carol: suppress の要約",
    );
    expect(ctx.codexSummaries).not.toContain("作者が秘匿した要約");
  });

  it("場面でない（sceneId なし）編集でも hidden を渡さない", async () => {
    const ctx = await buildInlineAiContextForSend({
      editor: editorLike("x"),
      projectTitle: "P",
      sceneTitle: "S",
      matchedCodexIds: ["b"],
      codexEntries: ENTRIES,
    });
    expect(ctx.codexSummaries).toBe("");
  });
});

describe("Phase が hidden を解除した Codex", () => {
  it("base の hidden の要約でなく Phase 解決後の要約を渡す", async () => {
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
    h.rows = [
      { id: "b", summary: "作者が秘匿した要約", contextMode: "hidden" },
    ];
    h.phases = [
      {
        id: "ph",
        entryId: "b",
        anchorNodeId: "scene-2",
        label: "公開",
        summaryOverride: summaryDocFromPlain('{"type":"doc"}'),
        contentOverride: null,
        contextModeOverride: "mentioned",
        version: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const send = (sceneId: string) =>
      buildInlineAiContextForSend({
        editor: editorLike("x"),
        projectTitle: "P",
        sceneTitle: "S",
        matchedCodexIds: ["b"],
        codexEntries: ENTRIES,
        projectId: "p1",
        sceneId,
      });
    expect((await send("scene-2")).codexSummaries).toBe(
      '- Bob: {"type":"doc"}',
    );
    expect((await send("scene-1")).codexSummaries).toBe("");
    h.phases[0]!.summaryOverride = unreadableSummary;
    expect((await send("scene-2")).codexSummaries).toBe(
      `- Bob: ${unreadableMark}`,
    );
    h.phases = [];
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
    h.rows = ENTRIES.map(({ id, summary, contextMode }) => ({
      id,
      summary,
      contextMode,
    }));
    h.phases = ["a", "c"].map((entryId) => ({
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
    const ctx = await buildInlineAiContextForSend({
      editor: editorLike("x"),
      projectTitle: "P",
      sceneTitle: "S",
      matchedCodexIds: ["a", "c"],
      codexEntries: ENTRIES,
      projectId: "p1",
      sceneId: "scene-2",
    });
    expect(ctx.codexSummaries).toBe(
      "- Alice: 勇敢な騎士\n- Carol: suppress の要約",
    );
    h.phases = [];
  });
});

describe("起点の場面を失った hidden の Phase", () => {
  it("起点を失った hidden Phase を飛ばし、インライン AI には base の要約だけを渡す（N5）", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        {
          id: "scene-1",
          projectId: "p1",
          parentId: null,
          nodeType: "scene" as const,
          title: "scene-1",
          synopsis: null,
          intent: null,
          sortOrder: "a0",
          status: null,
          storyTimeOrder: null,
          storyTimeLabel: null,
          povCharacterId: null,
          locationId: null,
          charCount: 0,
          createdAt: now,
          updatedAt: now,
        },
      ]),
      resolutionMode: "reading",
    });
    h.rows = ENTRIES.map(({ id, summary, contextMode }) => ({
      id,
      summary,
      contextMode,
    }));
    h.phases = [
      {
        id: "ph-a",
        entryId: "a",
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
    const ctx = await buildInlineAiContextForSend({
      editor: editorLike("x"),
      projectTitle: "P",
      sceneTitle: "S",
      matchedCodexIds: ["a"],
      codexEntries: ENTRIES,
      projectId: "p1",
      sceneId: "scene-1",
    });
    expect(ctx.codexSummaries).toBe("- Alice: 勇敢な騎士");
    expect(JSON.stringify(ctx)).not.toContain("秘匿 Phase");
    h.phases = [];
  });
});

describe("インライン AI の送信経路は hidden 判定を通る", () => {
  const root = resolve(__dirname, "../..");
  for (const file of ["editor/EditorPane.tsx", "editor/useLinearInlineAi.ts"]) {
    it(`${file} は buildInlineAiContext を直接呼ばず、buildInlineAiContextForSend を使う`, () => {
      const source = readFileSync(resolve(root, file), "utf8");
      expect(source).not.toMatch(/\bbuildInlineAiContext\(/);
      // EditorPane は 3 か所の読み方を 1 つの helper（buildInlineAiContextForPane）にまとめ、helper が ForSend を呼ぶ。
      expect(source).toMatch(/\bbuildInlineAiContextFor(Send|Pane)\(/);
      // 非同期の context は、送る前の鮮度の検査と reject の処理（sendWhenFresh）を通す。
      expect(source).not.toMatch(
        /buildInlineAiContextFor(Send|Pane)\([\s\S]*?\}\)\.then\(/,
      );
      expect(source).toMatch(/\bsendWhenFresh\(/);
    });
  }

  it("EditorPane の helper（buildInlineAiContextForPane）は buildInlineAiContextForSend だけを呼ぶ", () => {
    const source = readFileSync(
      resolve(root, "editor/inlineAi/buildInlineAiContextForPane.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/\bbuildInlineAiContext\(/);
    expect(source).toMatch(/\bbuildInlineAiContextForSend\(/);
  });
});

describe("編集中の本文のインライン AI 送信", () => {
  const phaseKey = { kind: "codex", id: "a", phaseId: "phase-a" } as const;
  const command = {
    id: "rewrite",
    label: "Rewrite",
    description: "",
    mode: "replace",
    needsSelection: true,
  } as const;
  const body = "編集中の本文ヴェイル";

  beforeEach(() => {
    useCodexStore.setState({
      completionTargets: ENTRIES.map(({ id, name, contextMode }) => ({
        id,
        name,
        type: "character",
        aliases: null,
        excludedAliases: null,
        contextMode,
      })),
    });
  });

  afterEach(() => {
    useCodexStore.setState({ completionTargets: [] });
    usePhaseStore.setState({ phasesByEntry: {} });
    vi.restoreAllMocks();
  });

  async function submit(documentKey: DocumentKey, mode?: string) {
    if (mode !== undefined) {
      usePhaseStore.setState({
        phasesByEntry: {
          a: [
            {
              id: "phase-a",
              entryId: "a",
              contextModeOverride: mode,
            } as CodexEntryPhase,
          ],
        },
      });
    }
    const editor = editorLike(body);
    const readBody = vi.spyOn(editor, "getText");
    const messages: string[] = [];
    const send = vi.fn((ctx: InlineAiContext) => {
      messages.push(
        buildSystemPrompt(command, ctx),
        buildUserPrompt(command, ctx),
      );
    });
    const input = {
      editor,
      documentKey,
      projectTitle: "P",
      sceneTitle: "S",
      projectId: "p1",
      matchedCodexIds: [],
      codexEntries: ENTRIES,
    };
    // Exercise the existing freshness-gated send, with the AI call recorded at its boundary.
    let preparation: Promise<InlineAiContext> | undefined;
    sendWhenFresh({
      capture: () => captureEditorSendSnapshot(editor),
      build: () => (preparation = buildInlineAiContextForSend(input)),
      isFresh: (snapshot) => isEditorSendSnapshotCurrent(editor, snapshot),
      run: send,
    });
    await preparation?.catch(() => {});
    return { readBody, send, messages };
  }

  it.each(["hidden", "unknown", "always", "mentioned", "suppress", null])(
    "ノートのコマンドと A/B の共通準備は保存された設定に従う: %s",
    async (contextMode) => {
      const api = await import("@/features/tree/api");
      vi.spyOn(api, "getNode").mockResolvedValue({
        nodeType: "note",
        contextMode,
      } as Awaited<ReturnType<typeof api.getNode>>);
      const notify = vi.spyOn(toast, "info").mockReturnValue(1);
      const { send, messages } = await submit({
        kind: "tree",
        id: "note",
        storage: "database",
      });
      if (contextMode === "hidden" || contextMode === "unknown") {
        expect(send).not.toHaveBeenCalled();
        expect(messages).toEqual([]);
        expect(notify).toHaveBeenCalledWith(expect.any(String), {
          id: "inlineAi.noteHidden",
        });
      } else {
        expect(send).toHaveBeenCalledOnce();
        expect(notify).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["hidden Phase", "hidden"],
    ["不明な Phase override", "unknown"],
    ["Phase store 未ロード", undefined],
  ])("%s の本文はプロンプトを作らず AI 呼び出し 0 回", async (_label, mode) => {
    const notify = vi.spyOn(toast, "info").mockReturnValue(1);
    const { send, messages, readBody } = await submit(phaseKey, mode);
    expect(send).not.toHaveBeenCalled();
    expect(messages.join("\n")).not.toContain(body);
    expect(readBody).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["公開 Phase", phaseKey, "mentioned"],
    ["base 本文", { kind: "codex", id: "c", phaseId: null }, undefined],
    ["場面", { kind: "tree", id: "scene-1", storage: "database" }, undefined],
  ] as const)("%s では編集中の本文を送る", async (_label, key, mode) => {
    const { send, messages } = await submit(key, mode);
    expect(send).toHaveBeenCalledTimes(1);
    expect(messages.join("\n")).toContain(body);
  });
});
