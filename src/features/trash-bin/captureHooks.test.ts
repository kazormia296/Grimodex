import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import {
  captureCodexDeletion,
  captureForeshadowDeletion,
  captureSceneDeletion,
  captureSnippetDeletion,
} from "./captureHooks";
import { useTrashBinStore } from "./trashBinStore";
import type { CodexEntry } from "@/features/codex/api";
import type { Snippet } from "@/features/snippets/api";
import type { TreeNode } from "@/features/tree/api";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import type { EditorSticky } from "@/features/editor/stickies/editorStickyTypes";
import type {
  CodexEntryPayload,
  ForeshadowPayload,
  ScenePayload,
  SnippetPayload,
  TrashCodexPhasePayload,
} from "./types";

const enqueueSpy = vi.fn();

beforeEach(() => {
  enqueueSpy.mockReset();
  vi.spyOn(useTrashBinStore, "getState").mockReturnValue({
    enqueuePending: enqueueSpy,
    // 他のフィールドは captureHooks では参照しないので unknown でキャスト
  } as unknown as ReturnType<typeof useTrashBinStore.getState>);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeNode(over: Partial<TreeNode> = {}): TreeNode {
  return {
    id: "node-1",
    projectId: "p",
    parentId: "folder-1",
    nodeType: "scene",
    title: "夜の散歩",
    synopsis: null,
    sortOrder: "a0",
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    status: "draft",
    content: "{}",
    unplacedBeatsDoc: "[]",
    charCount: 120,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  } as TreeNode;
}

function makeCodex(over: Partial<CodexEntry> = {}): CodexEntry {
  return {
    id: "cx-1",
    projectId: "p",
    parentId: null,
    type: "character",
    name: "ミレー",
    aliases: null,
    excludedAliases: null,
    summary: "村の少女",
    content: "{}",
    icon: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  } as CodexEntry;
}

function makeSnippet(over: Partial<Snippet> = {}): Snippet {
  return {
    id: "sn-1",
    projectId: "p",
    title: "メモ",
    content: JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "snippet 本文" }],
        },
      ],
    }),
    tagsCache: null,
    contentSource: null,
    sceneId: null,
    sourceChatMessageId: null,
    usageCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  } as Snippet;
}

it.each([
  { count: 1, unreadable: 0, expected: 3 },
  { count: 0, unreadable: 1, expected: 3 },
  { count: 0, unreadable: 0, expected: 0 },
])(
  "本文が空の時は紐づけの有無で記録する ($count / $unreadable)",
  ({ count, unreadable, expected }) => {
    const opts = {
      projectId: "p",
      tempId: "tmp",
      linkSnapshot: { receiptId: "receipt", count, unreadable },
    };
    captureSceneDeletion({
      ...opts,
      node: makeNode(),
      content: "{}",
      folderHintName: null,
    });
    captureCodexDeletion({
      ...opts,
      entry: makeCodex({ summary: "" }),
      categoryLabel: null,
      iconName: null,
    });
    captureSnippetDeletion({ ...opts, snippet: makeSnippet({ content: "" }) });
    expect(enqueueSpy).toHaveBeenCalledTimes(expected);
    for (const [item] of enqueueSpy.mock.calls) {
      expect(item.linkReceiptId).toBe("receipt");
      expect(item.payload).not.toHaveProperty("linkReceiptId");
    }
  },
);

describe("captureSceneDeletion", () => {
  const bodyDoc = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "本文サンプル" }],
      },
    ],
  });

  it("ScenePayload を組み立てて enqueuePending を呼ぶ", () => {
    const node = makeNode();
    captureSceneDeletion({
      projectId: "p",
      node,
      content: bodyDoc,
      folderHintName: "Chapter 1",
      tempId: "tmp-1",
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const [input, options] = enqueueSpy.mock.calls[0];
    expect(input.kind).toBe("structure-item");
    expect(input.subKind).toBe("scene");
    expect(input.previewText).toBe("夜の散歩");
    expect(input.previewMeta).toMatchObject({
      folderName: "Chapter 1",
      nodeType: "scene",
    });
    const payload = input.payload as ScenePayload;
    expect(payload.originalId).toBe("node-1");
    expect(payload.title).toBe("夜の散歩");
    expect(payload.body).toBe(bodyDoc);
    expect(payload.beats).toBe("[]");
    expect(payload.folderHintId).toBe("folder-1");
    expect(payload.folderHintName).toBe("Chapter 1");
    expect(payload.metadata.status).toBe("draft");
    expect(payload.charCount).toBe(120);
    expect(options).toEqual({ tempId: "tmp-1" });
  });

  it("本文が空でも未配置ビートの読み取り状態を控える", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode(),
      content: "{}",
      beats: "[]",
      unplacedBeatsUnreadable: true,
      folderHintName: null,
      tempId: "beats-unreadable",
    });
    expect(enqueueSpy.mock.calls[0]?.[0].payload).toMatchObject({
      beats: "[]",
      unplacedBeatsUnreadable: true,
    });
  });

  it("未配置ビートが読めたときは控えに unplacedBeatsUnreadable を含めない", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode(),
      content: bodyDoc,
      beats: "[]",
      unplacedBeatsUnreadable: false,
      folderHintName: null,
      tempId: "beats-readable",
    });
    expect(enqueueSpy.mock.calls[0][0].payload).not.toHaveProperty(
      "unplacedBeatsUnreadable",
    );
  });

  it.each(['[ {"content":null} ]', "[null]"])(
    "本文が空でも未配置ビートの配列 %s を控える",
    (beats) => {
      captureSceneDeletion({
        projectId: "p",
        node: makeNode(),
        content: "",
        beats,
        folderHintName: null,
        tempId: "beats-only",
      });
      expect(enqueueSpy.mock.calls[0]?.[0].payload).toMatchObject({
        body: "{}",
        beats,
      });
    },
  );

  it.each(["[]", "not-json", "{}", "null"])(
    "本文が空で未配置ビートが %s なら記録を見送る",
    (beats) => {
      captureSceneDeletion({
        projectId: "p",
        node: makeNode(),
        content: "{}",
        beats,
        folderHintName: null,
        tempId: "empty",
      });
      expect(enqueueSpy).not.toHaveBeenCalled();
    },
  );

  it("title が空のときは body プレビューを previewText に使う", () => {
    const content = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "本文の最初の一行" }],
        },
      ],
    });
    captureSceneDeletion({
      projectId: "p",
      node: makeNode({ title: "" }),
      content,
      folderHintName: null,
      tempId: "tmp-2",
    });
    const [input] = enqueueSpy.mock.calls[0];
    expect(input.previewText).toBe("本文の最初の一行");
    expect((input.previewMeta as Record<string, unknown>).bodyPreview).toBe(
      "本文の最初の一行",
    );
  });

  it("previewText は 500 文字で truncate される", () => {
    const longTitle = "あ".repeat(600);
    captureSceneDeletion({
      projectId: "p",
      node: makeNode({ title: longTitle }),
      content: bodyDoc,
      folderHintName: null,
      tempId: "tmp-3",
    });
    const [input] = enqueueSpy.mock.calls[0];
    expect([...input.previewText].length).toBe(501); // 500 + …
    expect(input.previewText.endsWith("…")).toBe(true);
  });
});

describe("captureCodexDeletion", () => {
  it("空段落の概要と空の本文ならゴミ箱に入れない", () => {
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({
        summary: summaryDocFromPlain(""),
        content: "{}",
        readings: "{}",
      }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-cx",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("概要と本文が空でも読みがあれば記録する", () => {
    const readings = '{"ミレー":["みれー"]}';
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({ summary: null, readings }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-cx",
    });
    expect(enqueueSpy.mock.calls[0]?.[0].payload).toMatchObject({ readings });
  });

  it("概要のラベルは平文にし、payload には保存値を残す", () => {
    const summary = summaryDocFromPlain("テストの概要");
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({ name: "", summary, content: "{}" }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-cx",
    });
    const [input] = enqueueSpy.mock.calls[0];
    expect(input.previewText).toBe("テストの概要");
    expect((input.payload as CodexEntryPayload).summary).toBe(summary);
  });

  it("CodexEntryPayload を組み立てて enqueuePending を呼ぶ", () => {
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex(),
      categoryLabel: "人物",
      iconName: "User",
      tempId: "tmp-cx",
    });
    const [input, options] = enqueueSpy.mock.calls[0];
    expect(input.subKind).toBe("codex-entry");
    expect(input.previewText).toBe("ミレー");
    expect(input.previewMeta).toMatchObject({
      categoryLabel: "人物",
      iconName: "User",
      category: "character",
    });
    const payload = input.payload as CodexEntryPayload;
    expect(payload.originalId).toBe("cx-1");
    expect(payload.name).toBe("ミレー");
    expect(payload.category).toBe("character");
    expect(payload.summary).toBe("村の少女");
    expect(payload.fields).toEqual([]);
    expect(payload.links).toEqual([]);
    expect(payload.imageRefs).toEqual([]);
    expect(options.tempId).toBe("tmp-cx");
  });

  it("name が空なら summary または body プレビューを使う", () => {
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({ name: "", summary: "概要のみ" }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-cx-2",
    });
    const [input] = enqueueSpy.mock.calls[0];
    expect(input.previewText).toBe("概要のみ");
  });
});

describe("captureSnippetDeletion", () => {
  it("SnippetPayload を組み立てて enqueuePending を呼ぶ", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet({ tagsCache: '[{"name":"foo","color":"#f00"}]' }),
      tempId: "tmp-sn",
    });
    const [input, options] = enqueueSpy.mock.calls[0];
    expect(input.subKind).toBe("snippet");
    expect(input.previewText).toBe("メモ");
    expect((input.previewMeta as Record<string, unknown>).tagsCache).toBe(
      '[{"name":"foo","color":"#f00"}]',
    );
    const payload = input.payload as SnippetPayload;
    expect(payload.originalId).toBe("sn-1");
    expect(payload.title).toBe("メモ");
    expect(payload.body).toContain("snippet 本文");
    expect(payload.tags).toBe('[{"name":"foo","color":"#f00"}]');
    expect(options.tempId).toBe("tmp-sn");
  });
});

describe("captureSnippetDeletion: 本文の読み手が未登録", () => {
  it("HTML の本文は退避し、中身を失わない", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet({ content: "<p>本文</p>" }),
      tempId: "tmp",
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect((enqueueSpy.mock.calls[0][0].payload as SnippetPayload).body).toBe(
      "<p>本文</p>",
    );
  });

  it("JSON の本文は、登録がある時と同じ文字を使う", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet({
        content:
          '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"JSON 本文"}]}]}',
      }),
      tempId: "tmp",
    });
    expect(enqueueSpy.mock.calls[0][0].previewMeta).toMatchObject({
      bodyPreview: "JSON 本文",
    });
  });

  it("空の doc は退避しない", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet({ content: '{"type":"doc","content":[]}' }),
      tempId: "tmp",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});

describe("captureForeshadowDeletion", () => {
  it.each([1, 0, undefined])(
    "題だけの伏線は削除時の結びがある場合だけ記録する（件数 %s）",
    (linkCount) => {
      const input = {
        projectId: "p",
        tempId: "tmp",
        linkCount,
        foreshadow: {
          id: "f",
          projectId: "p",
          title: "伏線",
          intent: null,
          notes: null,
          payoffSceneId: null,
          payoffFromPos: null,
          payoffToPos: null,
          payoffConfirmed: false,
          abandoned: false,
          secret: false,
          loadBearing: null,
          version: 0,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
      };
      captureForeshadowDeletion(input);
      expect(enqueueSpy).toHaveBeenCalledTimes(linkCount ?? 0);
    },
  );

  it("restorable state axes and dirty timestamp are kept in the durable snapshot", () => {
    const foreshadow: ForeshadowRow = {
      id: "f1",
      projectId: "p",
      title: "伏線",
      intent: "意図",
      notes: "メモ",
      payoffSceneId: "scene-1",
      payoffFromPos: 2,
      payoffToPos: 8,
      payoffConfirmed: true,
      abandoned: true,
      secret: false,
      loadBearing: "critical",
      version: 0,
      codexLinkDirtyAt: new Date(1_784_000_000_000),
      createdAt: new Date(1_783_000_000_000),
      updatedAt: new Date(1_783_000_000_001),
    };

    captureForeshadowDeletion({
      projectId: "p",
      foreshadow,
      tempId: "tmp-foreshadow",
    });

    const [input] = enqueueSpy.mock.calls[0];
    const payload = input.payload as ForeshadowPayload;
    expect(payload).toMatchObject({
      originalId: "f1",
      payoffSceneRef: "scene-1",
      payoffFromPos: 2,
      payoffToPos: 8,
      payoffConfirmed: true,
      abandoned: true,
      secret: false,
      codexLinkDirtyAt: 1_784_000_000_000,
    });
  });
});

describe("空コンテンツのキャプチャは skip される", () => {
  it("scene: 本文空ならタイトルがあっても skip (デフォルト名対応)", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode({ title: "Scene 1", content: "{}" }),
      content: "{}",
      folderHintName: null,
      tempId: "tmp",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it.each(["[]", "[ ]", "{}", "not-json"])(
    "タグの配列に要素があるときだけ空の項目と断片を記録する: %s",
    (tagsCache) => {
      captureCodexDeletion({
        projectId: "p",
        entry: makeCodex({ summary: null, tagsCache }),
        categoryLabel: null,
        iconName: null,
        tempId: "entry",
      });
      captureSnippetDeletion({
        projectId: "p",
        snippet: makeSnippet({ content: "", tagsCache }),
        tempId: "snippet",
      });
      expect(enqueueSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    { sceneFields: { intent: "狙い" } },
    {
      sceneFields: {
        chronicleStartTime: 0,
        chronicleStartGranularity: "day",
        chronicleEndGranularity: "none",
        chroniclePrecision: "exact",
      },
    },
    { sceneFields: { chronicleUnreadable: true as const } },
    { sceneFields: { aliasesUnreadable: true as const } },
    { povCharacterId: "person" },
    { locationId: "place" },
  ])(
    "場面は本文が空でも設定があれば記録する: %j",
    ({ sceneFields, ...refs }) => {
      captureSceneDeletion({
        projectId: "p",
        node: makeNode(refs),
        content: "{}",
        sceneFields,
        folderHintName: null,
        tempId: "scene",
      });
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
    },
  );

  it("scene: 本文があれば保存される", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode({ title: "Scene 1" }),
      content:
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文だけ"}]}]}',
      folderHintName: null,
      tempId: "tmp",
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  it("scene: 空白のみの本文も skip", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode({ title: "夜の散歩" }),
      content:
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"   "}]}]}',
      folderHintName: null,
      tempId: "tmp",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("codex: summary + body 両方空なら name があっても skip", () => {
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({
        name: "新規キャラクター",
        summary: "",
        content: "{}",
      }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("codex: summary だけでも保存される", () => {
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({
        name: "新規キャラクター",
        summary: "概要だけ書かれた",
        content: "{}",
      }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp",
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  it("snippet: body 空なら title があっても skip", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet({ title: "新規スニペット", content: "{}" }),
      tempId: "tmp",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("folder: title 空なら grid-chapter として skip (title 専用)", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode({ nodeType: "folder", title: "" }),
      content: "{}",
      folderHintName: null,
      tempId: "tmp",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});

describe("ゴミ箱の記録に付箋を残す", () => {
  const body = JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "本文" }] }],
  });
  function sticky(over: Partial<EditorSticky> = {}): EditorSticky {
    return {
      id: "sticky-1",
      projectId: "p",
      documentKey: { kind: "tree", id: "node-1", storage: "database" },
      body,
      paletteId: "post-it-playful",
      colorSlot: 2,
      inlineOffset: 12.5,
      blockOffset: 40,
      zIndex: 3,
      version: 7,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      ...over,
    };
  }
  const kept = {
    body,
    paletteId: "post-it-playful",
    colorSlot: 2,
    inlineOffset: 12.5,
    blockOffset: 40,
    zIndex: 3,
  };
  const payloadOf = () =>
    enqueueSpy.mock.calls.at(-1)![0].payload as Record<string, unknown>;

  it("scene: 本文・色・位置・重なり順だけを残す（database と file の両方）", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode(),
      content: body,
      folderHintName: null,
      tempId: "tmp-s",
      stickies: [
        sticky(),
        sticky({
          id: "sticky-2",
          documentKey: { kind: "tree", id: "node-1", storage: "file" },
        }),
      ],
    });
    expect(payloadOf().stickies).toStrictEqual([kept, kept]);
  });

  it("codex: base の付箋は直下に、段階の付箋はその段階の中に残す", () => {
    const phase = (id: string) => ({
      id,
      entryId: "cx-1",
      anchorNodeId: null,
      label: id,
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: null,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      version: 0,
      detailOverrides: [],
    });
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex(),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-c",
      phases: [phase("phase-1"), phase("phase-2")],
      stickies: [
        sticky({
          documentKey: { kind: "codex", id: "cx-1", phaseId: "phase-1" },
        }),
        sticky({
          zIndex: 9,
          documentKey: { kind: "codex", id: "cx-1", phaseId: null },
        }),
      ],
    });
    expect(payloadOf().stickies).toStrictEqual([{ ...kept, zIndex: 9 }]);
    expect(payloadOf().phases).toStrictEqual([
      { ...phase("phase-1"), stickies: [kept] },
      phase("phase-2"),
    ]);
  });

  it("snippet: 付箋を残す", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet(),
      tempId: "tmp-sn",
      stickies: [sticky({ documentKey: { kind: "snippet", id: "sn-1" } })],
    });
    expect(payloadOf().stickies).toStrictEqual([kept]);
  });

  it("本文が空でも、付箋があれば保存する", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode(),
      content: "{}",
      folderHintName: null,
      tempId: "tmp-blank-s",
      stickies: [sticky()],
    });
    expect(payloadOf().stickies).toStrictEqual([kept]);
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({ summary: "", content: "{}" }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-blank-c",
      stickies: [
        sticky({
          documentKey: { kind: "codex", id: "cx-1", phaseId: null },
        }),
      ],
    });
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet({ content: "{}" }),
      tempId: "tmp-blank-sn",
      stickies: [sticky({ documentKey: { kind: "snippet", id: "sn-1" } })],
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(3);
  });

  it("本文が読めなかった場面は、復元できる空の本文で保存する", () => {
    captureSceneDeletion({
      projectId: "p",
      node: makeNode(),
      content: "",
      folderHintName: null,
      tempId: "tmp-unread",
      stickies: [sticky()],
    });
    expect(payloadOf().body).toBe("{}");
  });

  it("本文が空の Codex に Phase の付箋しか無ければ、保存しない", () => {
    captureCodexDeletion({
      projectId: "p",
      entry: makeCodex({ summary: "", content: "{}" }),
      categoryLabel: null,
      iconName: null,
      tempId: "tmp-phase-only",
      stickies: [
        sticky({
          documentKey: { kind: "codex", id: "cx-1", phaseId: "phase-1" },
        }),
      ],
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("付箋が無ければ欄を足さない", () => {
    captureSnippetDeletion({
      projectId: "p",
      snippet: makeSnippet(),
      tempId: "tmp-sn-2",
      stickies: [],
    });
    expect(payloadOf()).not.toHaveProperty("stickies");
  });
});

describe("ゴミ箱の記録に Codex のフェーズを残す", () => {
  const payloadOf = () =>
    enqueueSpy.mock.calls.at(-1)![0].payload as CodexEntryPayload;
  function phase(
    over: Partial<TrashCodexPhasePayload> = {},
  ): TrashCodexPhasePayload {
    return {
      id: "phase-1",
      entryId: "cx-1",
      anchorNodeId: "scene-1",
      label: "後半",
      summaryOverride: null,
      contentOverride: "{}",
      contextModeOverride: "hidden",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      version: 3,
      detailOverrides: [{ definitionId: "def-1", value: "値" }],
      ...over,
    };
  }
  const blank = () => makeCodex({ summary: "", content: "{}" });
  const base = {
    projectId: "p",
    categoryLabel: null,
    iconName: null,
    tempId: "tmp-phase",
  };

  it("読んだフェーズを、hidden を含む全列のまま記録に入れる", () => {
    const phases = [
      phase(),
      phase({ id: "phase-2", contextModeOverride: null }),
    ];
    captureCodexDeletion({ ...base, entry: makeCodex(), phases });
    expect(payloadOf().phases).toStrictEqual(phases);
    expect(payloadOf()).not.toHaveProperty("stickiesUnreadable");
    expect(payloadOf()).not.toHaveProperty("phasesUnreadable");
  });

  it("フェーズが 0 件でも、読めたなら phases: [] を入れる（旧い記録と区別できる）", () => {
    captureCodexDeletion({ ...base, entry: makeCodex(), phases: [] });
    expect(payloadOf().phases).toStrictEqual([]);
  });

  it("読めなかった時は phasesUnreadable を付け、phases は入れない", () => {
    captureCodexDeletion({
      ...base,
      entry: makeCodex(),
      phases: "unreadable",
    });
    expect(payloadOf().phasesUnreadable).toBe(true);
    expect(payloadOf()).not.toHaveProperty("phases");
  });

  it("phases を渡さない呼び出しは欄を足さない（旧い記録と同じ形）", () => {
    captureCodexDeletion({ ...base, entry: makeCodex() });
    expect(payloadOf()).not.toHaveProperty("phases");
    expect(payloadOf()).not.toHaveProperty("phasesUnreadable");
  });

  it("本文と概要が空でも、フェーズがあれば保存する", () => {
    captureCodexDeletion({ ...base, entry: blank(), phases: [phase()] });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(payloadOf().phases).toHaveLength(1);
  });

  it("本文と概要が空でも、フェーズを読めなかったなら保存する", () => {
    captureCodexDeletion({ ...base, entry: blank(), phases: "unreadable" });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(payloadOf().phasesUnreadable).toBe(true);
  });

  it("付箋の読み取り不可の印だけでも記録する", () => {
    captureCodexDeletion({
      ...base,
      entry: blank(),
      phases: [],
      stickies: [],
      stickiesUnreadable: true,
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(payloadOf().stickiesUnreadable).toBe(true);
    expect(payloadOf()).not.toHaveProperty("stickies");
  });

  it("本文と概要が空で、フェーズが 0 件なら保存しない（今まで通り）", () => {
    captureCodexDeletion({ ...base, entry: blank(), phases: [] });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});
