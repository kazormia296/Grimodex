import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useCodexStore } from "@/features/codex/codexStore";
import { beginNoteExclusion } from "@/features/tree/noteAiVisibility";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { publishTreeNodeMutation } from "@/lib/treeNodeMutationRegistry";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useForeshadowStore } from "./foreshadowStore";
import { normalizeForeshadowRow } from "./normalizeForeshadowRow";

const h = vi.hoisted(() => ({
  placements: vi.fn(),
  save: vi.fn(),
  bodies: vi.fn(),
  mentioned: vi.fn(),
  project: vi.fn(),
  send: vi.fn(),
  codex: vi.fn(),
}));
vi.mock("@/db/client", async () => {
  const { createCoreReadDb } =
    await import("@/../electron/shared/readDomain/core/readDb");
  return { db: createCoreReadDb(h.placements) };
});
vi.mock("@/features/tree/api", () => ({
  loadSceneContents: h.bodies,
}));
vi.mock("@/features/editor/editorSaveRegistry", () => ({ saveScene: h.save }));
vi.mock("@/features/project/api", () => ({ getProject: h.project }));
vi.mock("@/features/codex/rustMatcher", () => ({
  findMentionedEntriesAsync: h.mentioned,
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: h.codex,
}));
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: h.send,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

function item(id: string, title = "残す題", intent = "残す意図") {
  return {
    ...normalizeForeshadowRow({ id, title, intent, projectId: "p" }),
    label: "seeded" as const,
    setupCount: 1,
  };
}
const excluded = item(
  "excluded-id",
  "除外した題",
  '除外した意図<span data-type="mention" data-id="entry">@旧名</span>',
);
const hidden = [excluded.id, 0, "p", null, "note", "hidden"];
const visible = ["visible", 0, "p", null, "note", "mentioned"];
const audit = () => useForeshadowStore.getState().auditChapter("chapter");
function prompt(): string {
  expect(h.send).toHaveBeenCalledOnce();
  return h.send.mock.calls[0][0][0].content;
}

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId("p");
  useWorkspaceStore.setState({ activeWorkspacePath: "workspace" });
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  useTreeStore.setState({
    projectId: "p",
    activeSceneId: undefined,
    nodes: [
      { id: "scene", nodeType: "scene", parentId: "chapter", title: "場面" },
      { id: "note", nodeType: "note", contextMode: "mentioned" },
      { id: "other", nodeType: "note", contextMode: "hidden" },
    ] as TreeNodeData[],
  });
  useCodexStore.setState({
    entries: [{ id: "entry", name: "言及の現名" }],
  } as never);
  useForeshadowStore.getState().resetForProject();
  useForeshadowStore.setState({ items: [item("visible")] });
  h.placements.mockReset().mockResolvedValue({ rows: [visible] });
  h.project.mockReset().mockResolvedValue(null);
  h.bodies
    .mockReset()
    .mockResolvedValue(new Map([["scene", "監査対象の本文"]]));
  h.mentioned.mockReset().mockResolvedValue([]);
  h.codex.mockImplementation(async (ids) => ({
    ids,
    suppressed: [],
    summaries: new Map(),
  }));
  h.send.mockResolvedValue({ text: '{"candidates":[]}' });
});
afterEach(() => {
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

it("除外ノートだけの伏線は ID・題・意図・言及名を渡さず、一覧には残す", async () => {
  const items = [excluded, item("visible")];
  useForeshadowStore.setState({ items });
  h.placements.mockResolvedValue({ rows: [hidden, hidden, visible] });
  await audit();
  const text = prompt();
  expect(text).toContain("id=visible");
  expect(text).not.toMatch(
    /excluded-id|除外した題|除外した意図|言及の現名|旧名/,
  );
  expect(useForeshadowStore.getState().items).toEqual(items);
});

it.each([
  ["一部だけ除外", [["visible", 0, "p", null, "note", "hidden"], visible]],
  ["仕掛けなし", [["visible", null, null, null, null, null]]],
  ["手動のみ", [["visible", 0, "p", null, "note", "suppress"]]],
] as const)("%s の伏線は監査に含める", async (_, rows) => {
  h.placements.mockResolvedValue({ rows });
  await audit();
  expect(prompt()).toContain("id=visible, title=残す題, intent=残す意図");
});

it("全件が除外でも既存伏線を (なし) として監査する", async () => {
  useForeshadowStore.setState({ items: [excluded] });
  h.placements.mockResolvedValue({ rows: [hidden] });
  await audit();
  expect(prompt()).toContain("[既存登録済み伏線（除外リスト）]\n(なし)");
});

it("編集中の除外ノートの保存で更新時刻が進んでも監査できる", async () => {
  const saved = "2027-01-02T00:00:00.000Z";
  useTreeStore.setState(({ nodes }) => ({
    activeSceneId: "other",
    nodes: nodes.map((n) => ({
      ...n,
      projectId: "p",
      updatedAt: "2027-01-01T00:00:00.000Z",
    })),
  }));
  h.save.mockImplementationOnce(async () =>
    publishTreeNodeMutation({
      workspacePath: "workspace",
      workspaceOpenRevision: 1,
      projectId: "p",
      nodeId: "other",
      updatedAt: saved,
    }),
  );
  await audit();
  expect(h.save).toHaveBeenCalledExactlyOnceWith("other");
  expect(
    useTreeStore.getState().nodes.find((n) => n.id === "other")?.updatedAt,
  ).toBe(saved);
  expect(prompt()).toContain("id=visible");
  expect(toast.error).not.toHaveBeenCalled();
});

describe("本文中のビート", () => {
  const marks = [{ type: "foreshadowSetup", attrs: { setupId: "s" } }];
  const beat = {
    type: "sceneBeat",
    content: [
      { type: "text", text: "構成" },
      { type: "text", text: "メモ", marks },
    ],
  };
  const body = (...content: unknown[]) =>
    new Map([["scene", JSON.stringify({ type: "doc", content })]]);

  it("構成メモは渡さず、生成した本文と、ビートの中だけに Setup がある既存の伏線は渡す", async () => {
    h.bodies.mockResolvedValue(
      body(beat, {
        type: "generatedProseBlock",
        content: [
          beat,
          { type: "paragraph", content: [{ type: "text", text: "生成文" }] },
        ],
      }),
    );
    await audit();
    expect(prompt()).toContain("order=0 ---\n生成文");
    expect(prompt()).not.toContain("構成");
    expect(prompt()).toContain("id=visible, title=残す題, intent=残す意図");
    expect(h.mentioned.mock.calls[0][0]).not.toContain("構成");
  });

  it("章の本文がビートだけなら、空の章と同じに送らない", async () => {
    h.bodies.mockResolvedValue(body(beat));
    await audit();
    expect(h.send).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(useForeshadowStore.getState().auditResults.chapter).toEqual([]);
  });

  describe("旧形式の HTML の本文", () => {
    const broken = '<div data-type="scene-beat">構成メモ<p>壊れた本文</p>';
    const scene = (id: string, title: string, sortOrder: string) => ({
      id,
      parentId: "chapter",
      nodeType: "scene" as const,
      title,
      sortOrder,
    });
    const unreadable = () =>
      useForeshadowStore.getState().auditUnreadableScenes.chapter;

    beforeEach(() => {
      useTreeStore.setState({
        nodes: [
          scene("scene", "場面名", "a"),
          scene("broken", "壊れた場面名", "b"),
        ] as never,
      });
    });

    it("ビートを渡さず、本文だけを渡す", async () => {
      h.bodies.mockResolvedValue(
        new Map([
          [
            "scene",
            '<p>前の文</p><div class="scene-beat" data-type="scene-beat">構成メモ</div><p>後の文</p>',
          ],
        ]),
      );
      await audit();
      expect(prompt()).toContain("前の文\n後の文");
      expect(prompt()).not.toContain("構成メモ");
      expect(h.mentioned.mock.calls[0][0]).not.toContain("構成メモ");
      expect(unreadable()).toEqual([]);
    });

    it("読み取れない場面だけを渡さず、0 件でも名前を残し、直した後の監査で消す", async () => {
      h.bodies.mockResolvedValue(
        new Map([
          ["scene", "<p>読める本文</p>"],
          ["broken", broken],
        ]),
      );
      await audit();
      expect(prompt()).toContain("読める本文");
      for (const text of ["構成メモ", "壊れた本文", "壊れた場面名", "broken"])
        expect(prompt()).not.toContain(text);
      expect(unreadable()).toEqual(["壊れた場面名"]);
      expect(toast.error).not.toHaveBeenCalled();

      h.bodies.mockResolvedValue(new Map([["broken", "<p>直した本文</p>"]]));
      await audit();
      expect(unreadable()).toEqual([]);
    });

    it.each([
      ["どの場面でも見せられる", null, true],
      ["読み取れない場面でだけ見せられない", "broken", false],
    ])(
      "項目の名前は、渡さない場面も含めて見せてよいかを決める: %s",
      async (_, hiddenAt, shown) => {
        const mention =
          '意図<span data-type="mention" data-id="entry">@旧名</span>';
        useForeshadowStore.setState({
          items: [item("visible", "題", mention)],
        });
        useCodexStore.setState({
          entries: [{ id: "entry", name: "言及の現名", summary: "項目の概要" }],
        } as never);
        h.mentioned.mockImplementation(async (_text, entries) => entries);
        h.codex.mockImplementation(async (ids, { sceneId }) => ({
          ids: sceneId === hiddenAt ? [] : ids,
          suppressed: [],
          summaries: new Map(),
        }));
        h.bodies.mockResolvedValue(
          new Map([
            ["scene", "<p>読める本文</p>"],
            ["broken", broken],
          ]),
        );
        await audit();
        const text = prompt();
        expect(text.includes("intent=意図@言及の現名")).toBe(shown);
        expect(text.includes("- 言及の現名: 項目の概要")).toBe(shown);
        expect(text.includes("言及の現名")).toBe(shown);
      },
    );

    it.each(["切替なし", "作品の変更", "作業場の開き直し"])(
      "監査の応答待ち中の%s：候補と読み取れない場面は開始時の範囲にだけ反映する",
      async (change) => {
        h.bodies.mockResolvedValue(
          new Map([
            ["scene", "読める本文"],
            ["broken", broken],
          ]),
        );
        const candidates = [
          {
            suggestedTitle: "候補",
            suggestedIntent: "意図",
            evidenceSceneId: "scene",
            evidenceExcerpt: "読める本文",
            rationale: "理由",
            confidence: "high",
          },
        ];
        h.send.mockImplementationOnce(async () => {
          if (change === "作品の変更") publishCurrentProjectId("other");
          if (change === "作業場の開き直し")
            setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
          return { text: JSON.stringify({ candidates }) };
        });
        await audit();
        expect(h.send).toHaveBeenCalledOnce();
        const context = h.send.mock.calls[0][1];
        expect(context.metadata.operationScopeId).toBe(context.pathId);
        const state = useForeshadowStore.getState();
        const current = change === "切替なし";
        expect
          .soft(state.auditResults.chapter)
          .toEqual(current ? candidates : undefined);
        expect
          .soft(unreadable())
          .toEqual(current ? ["壊れた場面名"] : undefined);
        expect(state.auditingChapterIds.size).toBe(0);
      },
    );

    it("作品を替えると、確認していない場面の名前を消す", async () => {
      h.bodies.mockResolvedValue(new Map([["scene", broken]]));
      await audit();
      expect(unreadable()).toEqual(["場面名"]);
      useForeshadowStore.getState().resetForProject();
      expect(unreadable()).toBeUndefined();
    });

    it("全部の場面を読み取れなければ送らず、名前だけを残す", async () => {
      h.bodies.mockResolvedValue(
        new Map([
          ["scene", broken],
          ["broken", broken],
        ]),
      );
      await audit();
      expect(h.send).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(unreadable()).toEqual(["場面名", "壊れた場面名"]);
    });

    it("本文の読み込みの失敗は、読み取れない場面にしない", async () => {
      h.bodies.mockRejectedValue(new Error("read failed"));
      await audit();
      expect(h.send).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledOnce();
      expect(unreadable()).toBeUndefined();
    });
  });
});

it("判定を読めなければ送らず、監査の失敗を通知して実行中の印を外す", async () => {
  h.placements.mockRejectedValue(new Error("read failed"));
  await audit();
  expect(h.send).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith("監査に失敗しました");
  expect(useForeshadowStore.getState().auditingChapterIds.size).toBe(0);
});

it.each(["作品の変更", "作品の往復", "作業場の開き直し"])(
  "判定を読む間に%sがあれば送らない",
  async (change) => {
    h.placements.mockImplementationOnce(async () => {
      if (change === "作業場の開き直し") {
        setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
      } else {
        publishCurrentProjectId("other");
        if (change === "作品の往復") publishCurrentProjectId("p");
      }
      return { rows: [visible] };
    });
    await audit();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.placements.mock.calls[0][1]).toEqual(["p"]);
    expect(toast.error).not.toHaveBeenCalled();
    expect(useForeshadowStore.getState().auditingChapterIds.size).toBe(0);
  },
);

it("依頼文の準備中に作品を切り替えたら、送らず、切替先に失敗を通知しない", async () => {
  h.project.mockImplementationOnce(async () => {
    publishCurrentProjectId("other");
    return null;
  });
  await audit();
  expect(h.send).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
  expect(useForeshadowStore.getState().auditingChapterIds.size).toBe(0);
});

it.each(["判定前", "判定後の依頼文の準備中"])(
  "%sに始まったノートの除外が保存中なら送らない",
  async (when) => {
    let finish: (() => void) | undefined;
    if (when === "判定前") {
      finish = beginNoteExclusion("note");
    } else {
      h.project.mockImplementationOnce(async () => {
        finish = beginNoteExclusion("note");
        return null;
      });
    }
    try {
      await audit();
      expect(h.send).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("監査に失敗しました");
    } finally {
      finish?.();
    }
  },
);

it("依頼文の準備後でも IPC 送出直前に除外の保存が始まれば止める", async () => {
  await audit();
  const guard = h.send.mock.calls[0][1].ipcDispatchGuard;
  expect(guard.allow()).toBe(true);
  const finish = beginNoteExclusion("note");
  try {
    expect(guard.allow()).toBe(false);
  } finally {
    finish();
  }
  // 判定後に保存まで終わった場合も、古い判定では送らない。
  useTreeStore.setState(({ nodes }) => ({
    nodes: nodes.map((n) =>
      n.id === "note" ? { ...n, contextMode: "hidden" } : n,
    ),
  }));
  expect(guard.allow()).toBe(false);
});

it("判定の前から除外のノートは、外して戻した後だけ送出を止める", async () => {
  useTreeStore.setState(({ nodes }) => ({
    nodes: nodes.map((n) => (n.id === "other" ? { ...n, updatedAt: "1" } : n)),
  }));
  await audit();
  const guard = h.send.mock.calls[0][1].ipcDispatchGuard;
  expect(guard.allow()).toBe(true);
  useTreeStore.setState(({ nodes }) => ({
    nodes: nodes.map((n) => (n.id === "other" ? { ...n, updatedAt: "2" } : n)),
  }));
  expect(guard.allow()).toBe(false);
});
