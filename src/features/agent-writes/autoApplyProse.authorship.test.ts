// @vitest-environment happy-dom
import { getSchema } from "@tiptap/core";
import { Step } from "@tiptap/pm/transform";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEditorExtensions } from "@/features/editor/extensions";
import type { SaveSceneBodyBundlePayload } from "@/features/editor/sceneBodyBundleApi";
import { useTreeStore } from "@/features/tree/treeStore";
import { autoApplyProseProposal } from "./autoApplyProse";
import type { PendingProseProposal } from "./proseStagingStore";

const h = vi.hoisted(() => ({
  loadSceneFull: vi.fn(),
  loadAuthorshipSpans: vi.fn(),
  accept: vi.fn(),
  readCodexNames: vi.fn(async () => ({
    rows: [{ id: "taro", name: "太郎" }],
    names: new Map([["taro", "太郎"]]),
  })),
}));
vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/api")>()),
  loadSceneFull: h.loadSceneFull,
}));
vi.mock("@/features/attribution/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/attribution/api")>()),
  loadAuthorshipSpans: h.loadAuthorshipSpans,
}));
vi.mock(
  "@/../electron/shared/readDomain/core/chronicleReaders",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/../electron/shared/readDomain/core/chronicleReaders")
    >()),
    readCodexNames: h.readCodexNames,
  }),
);
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<
    typeof import("@/features/codex/context/codexHiddenFromAi")
  >()),
  resolveCodexForAi: async ({ entryIds }: { entryIds: readonly string[] }) => ({
    hidden: new Set(),
    texts: new Map(entryIds.map((id) => [id, { released: false }])),
  }),
}));
vi.mock("./prose", () => ({ agentAcceptProseStage: h.accept }));
vi.mock("@/features/timelapse/bodyWriteMode", () => ({
  runOrdinaryTimelapseBodyReplacement: (
    _input: unknown,
    callbacks: { commit: () => Promise<unknown> },
  ) => callbacks.commit(),
}));

const schema = getSchema(getEditorExtensions({ setMentionPopup: () => {} }));
const original = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
});
const human = {
  fromPos: 1,
  toPos: 3,
  source: "human",
  model: null,
  chatMsgId: null,
  traceId: null,
  timestamp: "2025-01-01T00:00:00Z",
};
const ai = {
  fromPos: 3,
  toPos: 6,
  source: "ai",
  model: "model-a",
  chatMsgId: "message-a",
  traceId: "trace-a",
  timestamp: "2025-01-02T00:00:00Z",
};
const appended = expect.objectContaining({
  fromPos: 8,
  toPos: 13,
  source: "ai",
});
const scene = {
  content: original,
  version: 3,
  unplacedBeatsDoc: "[]",
  projectId: "p",
};
const writes: SaveSceneBodyBundlePayload[] = [];
let foreshadowRows: object[] = [];

function apply(over: Partial<PendingProseProposal> = {}) {
  return autoApplyProseProposal({
    stagingId: "stage-1",
    sceneId: "scene-1",
    mode: "append",
    text: "World",
    ...over,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  writes.length = 0;
  foreshadowRows = [];
  scene.content = original;
  scene.version = 3;
  h.loadSceneFull.mockImplementation(async () => ({ ...scene }));
  h.loadAuthorshipSpans.mockResolvedValue([human, ai]);
  useTreeStore.setState({
    projectId: "p",
    nodes: [
      {
        id: "scene-1",
        projectId: "p",
        nodeType: "scene",
        sourceUri: null,
      } as never,
    ],
    nodePreviews: {},
  });
  // 実物の persistSceneBody から届く本文・行・手順を、版の条件付きで受け取る。
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (
      command: string,
      args: { payload: { body: SaveSceneBodyBundlePayload } },
    ) => {
      if (command === "db_execute") return { ok: true, value: { rows: [] } };
      if (command === "foreshadow_load_anchors_for_scene")
        return { ok: true, value: foreshadowRows };
      if (command !== "agent_apply_prose_stage")
        return { ok: true, value: null };
      const { body } = args.payload;
      writes.push(body);
      if (body.baseVersion !== scene.version) {
        return { ok: false, error: "scene content conflict" };
      }
      scene.content = body.contentJson;
      scene.version += 1;
      return {
        ok: true,
        value: {
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: scene.version,
          contentUpdatedAt: body.updatedAt,
          foreshadowRows: [],
          dbTransactionCount: 1,
        },
      };
    },
  };
});

describe("本文提案の自動反映と作者の行", () => {
  it("末尾への追記で元の human と ai の範囲・出典を残す", async () => {
    await expect(apply()).resolves.toEqual({ applied: true });
    expect(writes[0].authorshipSpans).toEqual([human, ai, appended]);
    expect(h.loadAuthorshipSpans).toHaveBeenCalledWith("scene-1");
  });

  it("錨の前に挿入した段落の分だけ元の行を後ろへずらす", async () => {
    await apply({
      mode: "insert",
      anchorText: "Hello",
      anchorPosition: "before",
    });
    expect(writes[0].authorshipSpans).toEqual([
      expect.objectContaining({ fromPos: 1, toPos: 6, source: "ai" }),
      { ...human, fromPos: 8, toPos: 10 },
      { ...ai, fromPos: 10, toPos: 13 },
    ]);
  });

  it("今の名前で決まる錨の後に入れても、前の行は動かさず後の行だけをずらす", async () => {
    const paragraph = (...content: object[]) => ({
      type: "paragraph",
      content,
    });
    const text = (value: string) => ({ type: "text", text: value });
    scene.content = JSON.stringify({
      type: "doc",
      content: [
        paragraph(text("朝。")),
        paragraph(
          text("前"),
          { type: "mention", attrs: { id: "taro", label: "旧名" } },
          text("が笑った。"),
        ),
        paragraph(text("夜。")),
      ],
    });
    h.loadAuthorshipSpans.mockResolvedValue([
      human,
      // 錨の段落を、言及をまたいで覆う行。
      { ...human, fromPos: 5, toPos: 12 },
      { ...ai, fromPos: 14, toPos: 16 },
    ]);

    await expect(
      apply({ mode: "insert", anchorText: "前@太郎が笑った" }),
    ).resolves.toEqual({ applied: true });

    const saved = schema.nodeFromJSON(JSON.parse(scene.content));
    expect(saved.content.content.map((node) => node.textContent)).toEqual([
      "朝。",
      "前が笑った。",
      "World",
      "夜。",
    ]);
    const mention = saved.child(1).child(1);
    expect(mention.attrs).toMatchObject({ label: "旧名" });
    expect(mention.marks[0].attrs).toMatchObject({ source: "human" });
    // 行は文字の所だけに作るので、言及の前後で分かれる。
    expect(writes[0].authorshipSpans).toEqual([
      human,
      { ...human, fromPos: 5, toPos: 6 },
      { ...human, fromPos: 7, toPos: 12 },
      expect.objectContaining({ fromPos: 14, toPos: 19, source: "ai" }),
      { ...ai, fromPos: 21, toPos: 23 },
    ]);
    // 本文と版、名前、作者の行の順に読む。
    const [body, names, spans] = [
      h.loadSceneFull,
      h.readCodexNames,
      h.loadAuthorshipSpans,
    ].map((read) => read.mock.invocationCallOrder);
    expect([body.length, names.length, spans.length]).toEqual([1, 1, 1]);
    expect(body[0]).toBeLessThan(names[0]);
    expect(names[0]).toBeLessThan(spans[0]);
  });

  it("行を読めなければ保存も確定もせず例外を返す", async () => {
    const error = new Error("span read failed");
    h.loadAuthorshipSpans.mockRejectedValueOnce(error);
    await expect(apply()).rejects.toBe(error);
    expect(writes).toHaveLength(0);
    expect(h.accept).not.toHaveBeenCalled();
  });

  it("本文と行の読みの間に保存が入ったら、本文・行の順に読み直す", async () => {
    const reads: string[] = [];
    const updated = { ...ai, toPos: 7, traceId: "trace-b" };
    h.loadSceneFull.mockImplementation(async () => {
      const snapshot = { ...scene };
      await Promise.resolve();
      reads.push("body");
      if (scene.version === 3) {
        scene.version += 1;
        scene.content = original.replace("Hello", "Hello!");
      }
      return snapshot;
    });
    h.loadAuthorshipSpans.mockImplementation(async () => {
      reads.push("spans");
      return scene.version === 3 ? [human, ai] : [human, updated];
    });

    await expect(apply({ baseVersion: 3 })).resolves.toEqual({ applied: true });
    expect(reads).toEqual(["body", "spans", "body", "spans"]);
    expect(writes.map((body) => body.baseVersion)).toEqual([3, 4]);
    const saved = schema.nodeFromJSON(JSON.parse(scene.content));
    expect(saved.child(0).textContent).toBe("Hello!");
    expect(saved.child(1).textContent).toBe("World");
    expect(writes[1].authorshipSpans).toEqual([
      human,
      updated,
      expect.objectContaining({ fromPos: 9, toPos: 14, source: "ai" }),
    ]);
  });

  it("元の本文に手順を再生すると作者の印も含めて保存した本文になる", async () => {
    await apply();
    let doc = schema.nodeFromJSON(JSON.parse(original));
    for (const step of writes[0].timelapseSteps!) {
      doc = Step.fromJSON(schema, step).apply(doc).doc!;
    }
    expect(doc.toJSON()).toEqual(JSON.parse(scene.content));
  });

  it("本文に印が一つでもあれば無印の部分にも行を重ねない", async () => {
    scene.content = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "He",
              marks: [{ type: "authorship", attrs: { source: "unknown" } }],
            },
            { type: "text", text: "llo" },
          ],
        },
      ],
    });
    await apply();
    expect(writes[0].authorshipSpans).toEqual([
      expect.objectContaining({ fromPos: 1, toPos: 3, source: "unknown" }),
      appended,
    ]);
  });

  it.each([
    ["終わりが字の途中", 1, 2, 1, 3],
    ["始まりが字の途中", 2, 4, 1, 4],
    ["両端が本文の外", -3, 99, 1, 4],
  ])(
    "行の%sでも、2 単位の字を割らずに保存する",
    async (_, fromPos, toPos, savedFrom, savedTo) => {
      scene.content = original.replace("Hello", "𠮷野");
      h.loadAuthorshipSpans.mockResolvedValue([{ ...human, fromPos, toPos }]);
      await expect(apply()).resolves.toEqual({ applied: true });
      // 組になっていないサロゲートは、JSON では \ud842 のような escape で出る。
      expect(scene.content).not.toMatch(/\\ud[89a-f]/i);
      expect(writes[0].authorshipSpans).toEqual([
        { ...human, fromPos: savedFrom, toPos: savedTo },
        expect.objectContaining({ fromPos: 6, toPos: 11, source: "ai" }),
      ]);
    },
  );

  it("行も印もなければ追記にだけ AI の行を付ける", async () => {
    h.loadAuthorshipSpans.mockResolvedValue([]);
    await apply();
    expect(writes[0].authorshipSpans).toEqual([appended]);
  });
});

describe("本文提案の自動反映と伏線の行", () => {
  const insertBefore = {
    mode: "insert",
    anchorText: "Hello",
    anchorPosition: "before",
  } as const;
  const setup = (from: number, to: number) => ({
    from,
    to,
    markName: "foreshadowSetup",
    attrs: { setupId: "key", foreshadowId: "f1", baseVersion: 2 },
  });
  const moved = expect.objectContaining({ id: "key", fromPos: 9, toPos: 12 });

  it("本文に印の無い伏線も、前に段落が入った分だけ後ろへずらす", async () => {
    foreshadowRows = [
      setup(2, 5),
      {
        from: 2,
        to: 5,
        markName: "foreshadowPayoff",
        attrs: { foreshadowId: "f2", baseVersion: 4 },
      },
    ];
    await apply(insertBefore);
    expect(writes[0].foreshadowSetups).toEqual([moved]);
    expect(writes[0].foreshadowPayoffs).toEqual([
      expect.objectContaining({ foreshadowId: "f2", fromPos: 9, toPos: 12 }),
    ]);
  });

  it("本文に印がある伏線は、行の位置ではなく印に付いていく", async () => {
    foreshadowRows = [setup(2, 5)];
    await apply(insertBefore);
    foreshadowRows = [setup(1, 2)];
    await apply({ ...insertBefore, stagingId: "stage-2", text: "Again" });
    expect(writes[1].foreshadowSetups).toEqual([
      expect.objectContaining({ id: "key", fromPos: 16, toPos: 19 }),
    ]);
    // 印を付け直す手順を、段落の挿入に混ぜない。
    expect(writes[1].timelapseSteps).toHaveLength(1);
  });

  // 一部の設置だけに印を付けた本文を保存すると、native は残りの設置を孤立にする。
  it.each([
    { name: "同じ範囲に 2 つある", other: { from: 2, to: 5 } },
    { name: "1 つが本文の外にある", other: { from: 900, to: 903 } },
  ])("設置が $name 時は、どれにも印を付けない", async ({ other }) => {
    foreshadowRows = [
      setup(2, 5),
      {
        ...setup(2, 5),
        ...other,
        attrs: { setupId: "other", foreshadowId: "f2", baseVersion: 0 },
      },
    ];
    await apply(insertBefore);
    expect(writes[0].foreshadowSetups).toEqual([]);
    expect(JSON.stringify(writes[0].timelapseSteps)).not.toContain(
      "foreshadowSetup",
    );
  });

  it("別の場面から貼った設置の印だけがある時も、一部の設置だけには付けない", async () => {
    foreshadowRows = [setup(2, 5)];
    await apply(insertBefore);
    const other = { setupId: "other", foreshadowId: "f2", baseVersion: 0 };
    foreshadowRows = [
      { ...setup(2, 5), attrs: { ...other, setupId: "here" } },
      { ...setup(2, 5), attrs: other },
    ];
    await apply({ ...insertBefore, stagingId: "stage-2", text: "Again" });
    expect(writes[1].foreshadowSetups).toEqual([
      expect.objectContaining({ id: "key" }),
    ]);
  });

  it("印を付けられない行が残っていても、ほかの印を付け直さない", async () => {
    foreshadowRows = [setup(2, 5)];
    await apply(insertBefore);
    foreshadowRows = [
      setup(9, 12),
      {
        ...setup(900, 903),
        attrs: { setupId: "other", foreshadowId: "f2", baseVersion: 0 },
      },
    ];
    await apply({ ...insertBefore, stagingId: "stage-2", text: "Again" });
    expect(writes[1].foreshadowSetups).toEqual([
      expect.objectContaining({ id: "key" }),
    ]);
    expect(writes[1].timelapseSteps).toHaveLength(1);
  });
});
