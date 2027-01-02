import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { PendingProseProposal } from "@/features/agent-writes/proseStagingStore";
import type { PersistSceneBodyOptions } from "@/features/editor/persistSceneBody";

/**
 * autoApplyProseProposal builds the scene doc with a real ProseMirror schema
 * (only the DB/store boundaries are stubbed), so these tests verify the actual
 * append + `source='ai'` provenance mark — the core correctness guarantee — and
 * the mode gating / finalize ordering.
 */

const h = vi.hoisted(() => ({
  state: {
    sceneContent: "" as string,
    sceneVersion: 0 as number,
    treeNodes: [] as Array<{ id: string; sourceUri?: string }>,
    fileBacked: false,
  },
  loadSceneFull: vi.fn(async () => ({
    content: h.state.sceneContent,
    unplacedBeatsDoc: "[]",
    projectId: "project-1",
    version: h.state.sceneVersion,
  })),
  loadAuthorshipSpans: vi.fn(async () => []),
  saveScene: vi.fn(async (_id: string) => {}),
  persistSceneBody: vi.fn(
    async (
      _id: string,
      doc: ProseMirrorNode,
      _options: PersistSceneBodyOptions,
    ) => ({
      contentVersion: 1,
      contentJson: JSON.stringify(doc.toJSON()),
      foreshadowRows: [] as { id: string; version: number }[],
    }),
  ),
  agentAcceptProseStage: vi.fn(async () => ({})),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  electron: false,
  codexRows: vi.fn(async (_projectId: string) => [
    { id: "taro", name: "太郎" },
    { id: "hid", name: "黒幕" },
  ]),
  hiddenIds: new Set<string>(),
  /** base は hidden で、この場面の Phase が見せるようにした項目。 */
  releasedIds: new Set<string>(),
  resolveCodex: vi.fn(
    async ({
      entryIds,
    }: {
      entryIds: readonly string[];
      projectId?: string | null;
      sceneId?: string | null;
    }) => ({
      hidden: new Set(entryIds.filter((id) => h.hiddenIds.has(id))),
      texts: new Map(
        entryIds
          .filter((id) => !h.hiddenIds.has(id))
          .map((id) => [id, { released: h.releasedIds.has(id) }]),
      ),
    }),
  ),
}));

vi.mock("@/lib/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/shell")>()),
  isElectron: () => h.electron,
}));

vi.mock("@/features/tree/api", () => ({
  loadSceneFull: h.loadSceneFull,
}));
vi.mock("@/features/attribution/api", () => ({
  loadAuthorshipSpans: h.loadAuthorshipSpans,
}));
vi.mock("@/features/editor/editorSaveRegistry", () => ({
  saveScene: h.saveScene,
}));
vi.mock("@/features/editor/persistSceneBody", () => ({
  persistSceneBody: h.persistSceneBody,
}));
vi.mock("@/features/foreshadow/saveAnchors", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/foreshadow/saveAnchors")
  >()),
  loadForeshadowAnchors: async () => [],
}));
vi.mock("@/features/agent-writes/prose", () => ({
  agentAcceptProseStage: h.agentAcceptProseStage,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ nodes: h.state.treeNodes }) },
}));
vi.mock(
  "@/../electron/shared/readDomain/core/chronicleReaders",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/../electron/shared/readDomain/core/chronicleReaders")
    >()),
    readCodexNames: async (_db: unknown, projectId: string) => {
      const rows = await h.codexRows(projectId);
      return { rows, names: new Map(rows.map((row) => [row.id, row.name])) };
    },
  }),
);
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<
    typeof import("@/features/codex/context/codexHiddenFromAi")
  >()),
  resolveCodexForAi: h.resolveCodex,
}));
vi.mock("sonner", () => ({
  toast: { error: h.toastError, success: h.toastSuccess },
}));
vi.mock("@/features/external-mount/externalRootStore", () => ({
  isFileBackedNode: () => h.state.fileBacked,
}));
import { autoApplyProseProposal } from "@/features/agent-writes/autoApplyProse";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { proseRevertWatch } from "@/features/editor/inlineAi/proseRevertWatch";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import { IpcInvokeError } from "@/lib/tauri";

const HELLO_DOC = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
});

function proposal(
  over: Partial<PendingProseProposal> = {},
): PendingProseProposal {
  return {
    stagingId: "stage-1",
    sceneId: "scene-1",
    text: "World",
    mode: "append",
    ...over,
  } as PendingProseProposal;
}

/** Concatenated text of all spans carrying an authorship mark with source='ai'. */
function aiMarkedText(doc: ProseMirrorNode): string {
  let out = "";
  doc.descendants((node) => {
    if (
      node.isText &&
      node.marks.some(
        (m) => m.type.name === "authorship" && m.attrs.source === "ai",
      )
    ) {
      out += node.text ?? "";
    }
  });
  return out;
}

const TWO_PARA = JSON.stringify({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "First alpha." }] },
    { type: "paragraph", content: [{ type: "text", text: "Second beta." }] },
  ],
});

/** Top-level block texts of a doc, in order. */
function blockTexts(doc: ProseMirrorNode): string[] {
  const out: string[] = [];
  doc.forEach((n) => out.push(n.textContent));
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.state.sceneContent = HELLO_DOC;
  h.state.sceneVersion = 0;
  h.state.treeNodes = [{ id: "scene-1", sourceUri: undefined }];
  h.state.fileBacked = false;
  h.electron = false;
  h.hiddenIds = new Set();
  h.releasedIds = new Set();
  useExternalWriteStore.getState().clear();
});

describe("autoApplyProseProposal — append", () => {
  it("appends the text and tags it source='ai'", async () => {
    const result = await autoApplyProseProposal(proposal());
    expect(result.applied).toBe(true);
    expect(h.persistSceneBody).toHaveBeenCalledTimes(1);
    const [sceneId, doc, options] = h.persistSceneBody.mock.calls[0];
    expect(sceneId).toBe("scene-1");
    expect(options).toEqual({
      origin: "ai-apply",
      timelapseSteps: expect.arrayContaining([expect.any(Object)]),
      unplacedBeatsDoc: "[]",
      baseVersion: h.state.sceneVersion,
    });
    expect(doc.textContent).toContain("World");
    expect(doc.textContent).toContain("Hello");
    // The appended text — and only the appended text — must carry source='ai'.
    expect(aiMarkedText(doc)).toBe("World");
  });

  it("passes replay steps to the atomic Native scene-body write", async () => {
    await autoApplyProseProposal(proposal());
    const options = h.persistSceneBody.mock.calls[0]?.[2];
    expect(options?.timelapseSteps).toEqual(
      expect.arrayContaining([expect.any(Object)]),
    );
  });

  it("taskList と画像のある場面に追記しても、元の node と attrs は同じ", async () => {
    const image = {
      src: "data:image/png;base64,AAAA",
      alt: "地図",
      title: "港の地図",
    };
    const item = (checked: boolean, text: string) => ({
      type: "taskItem",
      attrs: { checked },
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    const original = {
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [item(true, "荷造り"), item(false, "出発")],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前" },
            { type: "image", attrs: image },
            { type: "text", text: "後" },
          ],
        },
      ],
    };
    h.state.sceneContent = JSON.stringify(original);

    await expect(autoApplyProseProposal(proposal())).resolves.toEqual({
      applied: true,
    });

    expect(h.persistSceneBody).toHaveBeenCalledTimes(1);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(() => doc.check()).not.toThrow();
    const checked: boolean[] = [];
    const images: unknown[] = [];
    doc.descendants((node) => {
      if (node.type.name === "taskItem") checked.push(node.attrs.checked);
      if (node.type.name === "image") images.push(node.attrs);
    });
    expect(checked).toEqual([true, false]);
    expect(images).toEqual([expect.objectContaining(image)]);
    const before = doc.type.schema.nodeFromJSON(original);
    expect(doc.childCount).toBe(before.childCount + 1);
    before.forEach((node, _offset, index) => {
      expect(doc.child(index).eq(node)).toBe(true);
    });
    expect(doc.lastChild?.textContent).toBe("World");
    expect(aiMarkedText(doc)).toBe("World");
  });

  it("does not persist replay steps when the proposal is skipped", async () => {
    h.state.sceneContent = '{"foo":"bar"}'; // unparseable → abort
    await autoApplyProseProposal(proposal());
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("appends to an empty scene", async () => {
    h.state.sceneContent = "";
    const result = await autoApplyProseProposal(proposal());
    expect(result.applied).toBe(true);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(aiMarkedText(doc)).toBe("World");
  });

  it("Electron の自動適用は取り消し用の watch を作らない", async () => {
    h.electron = true;
    const arm = vi.spyOn(proseRevertWatch, "arm");
    try {
      expect((await autoApplyProseProposal(proposal())).applied).toBe(true);
      expect(arm).not.toHaveBeenCalled();
    } finally {
      arm.mockRestore();
    }
  });

  it("Electron は確定を別に呼ばず、本文の書込みに提案を渡す", async () => {
    h.electron = true;
    h.state.sceneVersion = 4;
    await expect(autoApplyProseProposal(proposal())).resolves.toEqual({
      applied: true,
    });
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
    expect(h.persistSceneBody.mock.calls[0][2]).toMatchObject({
      origin: "ai-apply",
      baseVersion: 4,
      proseStagingId: "stage-1",
    });
  });

  it("Native の延期エラーは確定済みと区別し、再試行しない", async () => {
    h.electron = true;
    h.persistSceneBody.mockRejectedValueOnce(
      new IpcInvokeError("agent_apply_prose_stage", {
        code: "UNKNOWN",
        message: "prose staging entry is deferred",
        retryable: false,
        outcome: "failed",
      }),
    );
    await expect(autoApplyProseProposal(proposal())).resolves.toEqual({
      applied: false,
      reason: "deferred",
    });
    expect(h.persistSceneBody).toHaveBeenCalledTimes(1);
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it("finalizes the staging row BEFORE writing the body (browser fallback)", async () => {
    const order: string[] = [];
    h.agentAcceptProseStage.mockImplementationOnce(async () => {
      order.push("accept");
      return {};
    });
    const persist = h.persistSceneBody.getMockImplementation()!;
    h.persistSceneBody.mockImplementationOnce(async (...args) => {
      order.push("persist");
      return persist(...args);
    });
    await autoApplyProseProposal(proposal());
    expect(order).toEqual(["accept", "persist"]);
  });

  it("hands off the committed body, versions, and sidecars together", async () => {
    h.electron = true;
    const receive = vi.fn();
    const unsubscribe = onSceneVersionHandoff("scene-1", receive);
    const foreshadowRows = [{ id: "clue", version: 6 }];
    h.persistSceneBody.mockResolvedValueOnce({
      contentVersion: 4,
      contentJson: HELLO_DOC,
      foreshadowRows,
    });
    try {
      await expect(autoApplyProseProposal(proposal())).resolves.toEqual({
        applied: true,
      });
      expect(receive).toHaveBeenCalledExactlyOnceWith({
        from: 0,
        to: 4,
        contentJson: HELLO_DOC,
        unplacedBeatsDoc: "[]",
        foreshadowRows,
      });
    } finally {
      unsubscribe();
    }
  });

  it.each(["failed", "unknown"] as const)(
    "does not announce a body or success when the write outcome is %s",
    async (outcome) => {
      h.electron = true;
      const receive = vi.fn();
      const unsubscribe = onSceneVersionHandoff("scene-1", receive);
      const error = new IpcInvokeError("agent_apply_prose_stage", {
        code: "UNKNOWN",
        message: "scene content conflict",
        retryable: false,
        outcome,
      });
      h.persistSceneBody.mockRejectedValue(error);
      try {
        await expect(autoApplyProseProposal(proposal())).rejects.toBe(error);
        expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
        expect(h.persistSceneBody).toHaveBeenCalledTimes(
          outcome === "failed" ? 3 : 1,
        );
        expect(receive).not.toHaveBeenCalled();
        expect(h.toastSuccess).not.toHaveBeenCalled();
        // 失敗の知らせは足していない（呼び手が記録に残す。直しの前と同じ）。
        expect(h.toastError).not.toHaveBeenCalled();
      } finally {
        h.persistSceneBody.mockReset();
        unsubscribe();
      }
    },
  );

  it.each(["browser", "electron", "retry"] as const)(
    "leaves the proposal pending while linear inline AI is active (%s)",
    async (path) => {
      h.electron = path !== "browser";
      const editor = { isDestroyed: false } as Editor;
      const unsubscribe = onSceneVersionHandoff("scene-1", vi.fn(), () => ({
        editor,
        version: 0,
        dirty: false,
      }));
      const showDiff = () =>
        useInlineAiStore.setState({
          status: "diffShown",
          activeEditor: editor,
        });
      if (path === "retry") {
        h.persistSceneBody.mockImplementationOnce(async () => {
          showDiff();
          throw new IpcInvokeError("agent_apply_prose_stage", {
            code: "UNKNOWN",
            message: "scene content conflict",
            retryable: false,
            outcome: "failed",
          });
        });
      } else {
        showDiff();
      }
      try {
        await expect(autoApplyProseProposal(proposal())).resolves.toEqual({
          applied: false,
          reason: "inline-ai-pending",
        });
        expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
        expect(h.persistSceneBody).toHaveBeenCalledTimes(
          path === "retry" ? 1 : 0,
        );
      } finally {
        useInlineAiStore.getState().reset();
        unsubscribe();
      }
    },
  );
});

describe("autoApplyProseProposal — authority", () => {
  it("rechecks authority after the editor flush before reading or writing", async () => {
    let releaseSave!: () => void;
    h.saveScene.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );
    let authoritative = true;

    const applying = autoApplyProseProposal(proposal(), () => authoritative);
    await vi.waitFor(() => expect(h.saveScene).toHaveBeenCalledOnce());
    authoritative = false;
    releaseSave();

    await expect(applying).resolves.toEqual({
      applied: false,
      reason: "authority-changed",
    });
    expect(h.loadSceneFull).not.toHaveBeenCalled();
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("作者の行を読めなければブラウザーでも確定・保存しない", async () => {
    const error = new Error("span read failed");
    h.loadAuthorshipSpans.mockRejectedValueOnce(error);

    await expect(autoApplyProseProposal(proposal())).rejects.toBe(error);
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("作者の行を読む間に権限が失効したら確定・保存しない", async () => {
    let authoritative = true;
    h.loadAuthorshipSpans.mockImplementationOnce(async () => {
      authoritative = false;
      return [];
    });

    await expect(
      autoApplyProseProposal(proposal(), () => authoritative),
    ).resolves.toEqual({ applied: false, reason: "authority-changed" });
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("rechecks authority immediately before the scene-body write", async () => {
    let releaseAccept!: () => void;
    h.agentAcceptProseStage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseAccept = () => resolve({});
        }),
    );
    let authoritative = true;

    const applying = autoApplyProseProposal(proposal(), () => authoritative);
    await vi.waitFor(() =>
      expect(h.agentAcceptProseStage).toHaveBeenCalledOnce(),
    );
    authoritative = false;
    releaseAccept();

    await expect(applying).resolves.toEqual({
      applied: false,
      reason: "authority-changed",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });
});

describe("autoApplyProseProposal — unsaved live-edit flush", () => {
  it("flushes the scene's pending save BEFORE reading the DB body", async () => {
    const order: string[] = [];
    h.saveScene.mockImplementationOnce(async () => {
      order.push("flush");
    });
    h.loadSceneFull.mockImplementationOnce(async () => {
      order.push("load");
      return {
        content: h.state.sceneContent,
        unplacedBeatsDoc: "[]",
        projectId: "project-1",
        version: h.state.sceneVersion,
      };
    });
    const result = await autoApplyProseProposal(proposal());
    expect(result.applied).toBe(true);
    expect(h.saveScene).toHaveBeenCalledWith("scene-1");
    expect(order).toEqual(["flush", "load"]);
  });

  it("appends onto the flushed body, not the stale DB row", async () => {
    // Simulate an open editor holding unsaved typing: the flush persists the
    // newer doc into the DB, and the append must build on THAT, not on the
    // pre-flush HELLO_DOC — otherwise the resync clobbers the user's edit.
    h.saveScene.mockImplementationOnce(async () => {
      h.state.sceneContent = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Hello edited" }],
          },
        ],
      });
    });
    const result = await autoApplyProseProposal(proposal());
    expect(result.applied).toBe(true);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(blockTexts(doc)).toEqual(["Hello edited", "World"]);
    expect(aiMarkedText(doc)).toBe("World");
  });

  it("proceeds with the DB body when no editor is mounted (no-op flush)", async () => {
    const result = await autoApplyProseProposal(proposal());
    expect(result.applied).toBe(true);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(blockTexts(doc)).toEqual(["Hello", "World"]);
  });

  it("does not flush proposals gated before the body read", async () => {
    h.state.fileBacked = true;
    await autoApplyProseProposal(proposal());
    expect(h.saveScene).not.toHaveBeenCalled();

    h.state.fileBacked = false;
    await autoApplyProseProposal(proposal({ text: "  " }));
    expect(h.saveScene).not.toHaveBeenCalled();
  });
});

describe("autoApplyProseProposal — anchored insert", () => {
  beforeEach(() => {
    h.state.sceneContent = TWO_PARA;
  });

  it("inserts after the anchored block", async () => {
    const result = await autoApplyProseProposal(
      proposal({
        mode: "insert",
        anchorText: "alpha",
        anchorPosition: "after",
      }),
    );
    expect(result.applied).toBe(true);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(blockTexts(doc)).toEqual(["First alpha.", "World", "Second beta."]);
    expect(aiMarkedText(doc)).toBe("World");
  });

  it("inserts before the anchored block", async () => {
    const result = await autoApplyProseProposal(
      proposal({
        mode: "insert",
        anchorText: "alpha",
        anchorPosition: "before",
      }),
    );
    expect(result.applied).toBe(true);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(blockTexts(doc)).toEqual(["World", "First alpha.", "Second beta."]);
  });

  it("defaults to inserting after when position is omitted", async () => {
    const result = await autoApplyProseProposal(
      proposal({ mode: "insert", anchorText: "beta" }),
    );
    expect(result.applied).toBe(true);
    const [, doc] = h.persistSceneBody.mock.calls[0];
    expect(blockTexts(doc)).toEqual(["First alpha.", "Second beta.", "World"]);
  });

  it("aborts when the anchor matches no block", async () => {
    const result = await autoApplyProseProposal(
      proposal({ mode: "insert", anchorText: "nonexistent" }),
    );
    expect(result).toEqual({ applied: false, reason: "anchor-not-found" });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
  });

  it("aborts when the anchor matches multiple blocks (ambiguous)", async () => {
    // "a" appears in both "alpha" and "beta" → 2 matches → refuse to guess.
    const result = await autoApplyProseProposal(
      proposal({ mode: "insert", anchorText: "a" }),
    );
    expect(result).toEqual({ applied: false, reason: "anchor-ambiguous" });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });
});

describe("autoApplyProseProposal — 言及を含む錨", () => {
  const text = (value: string) => ({ type: "text", text: value });
  const mention = (id: string, kind = "codex") => ({
    type: "mention",
    attrs: { id, kind, label: "旧名" },
  });
  const scene = (...blocks: object[][]) =>
    JSON.stringify({
      type: "doc",
      content: blocks.map((content) => ({ type: "paragraph", content })),
    });
  const insert = (
    anchorText: string,
    anchorPosition: "before" | "after" = "after",
  ) =>
    autoApplyProseProposal(
      proposal({ mode: "insert", anchorText, anchorPosition }),
    );
  const written = () => {
    const doc = h.persistSceneBody.mock.calls[0]![1];
    return Array.from(
      { length: doc.childCount },
      (_, i) => doc.child(i).textContent,
    );
  };

  beforeEach(() => {
    h.state.sceneContent = scene(
      [text("朝。")],
      [text("前"), mention("taro"), text("が笑った。")],
      [text("夜。")],
    );
  });

  it.each([
    ["言及で終わる一節", "前@太郎"],
    ["言及で始まる一節", "@太郎が笑った"],
    ["言及をまたぐ一節", "前@太郎が笑った。"],
  ])("%sは、元の段落の境目に入る", async (_name, anchor) => {
    await expect(insert(anchor, "after")).resolves.toEqual({ applied: true });
    expect(written()).toEqual(["朝。", "前が笑った。", "World", "夜。"]);
    h.persistSceneBody.mockClear();
    await expect(insert(anchor, "before")).resolves.toEqual({ applied: true });
    expect(written()).toEqual(["朝。", "World", "前が笑った。", "夜。"]);
  });

  it("入れた後も、言及の節はそのまま残る", async () => {
    await insert("@太郎が笑った");
    const doc = h.persistSceneBody.mock.calls[0]![1];
    expect(doc.child(1).child(1).attrs).toMatchObject({
      id: "taro",
      label: "旧名",
    });
  });

  it("今の本文で 1 か所に決まる一節は、同じ場所に入る", async () => {
    await expect(insert("前が笑った")).resolves.toEqual({ applied: true });
    expect(written()).toEqual(["朝。", "前が笑った。", "World", "夜。"]);
  });

  it("言及の無い本文では、名前を引かず、@ の有無もそのまま比べる", async () => {
    h.state.sceneContent = scene(
      [text("太郎が笑った。")],
      [text("@太郎が笑った。")],
    );
    await expect(insert("@太郎が笑った")).resolves.toEqual({ applied: true });
    expect(written()).toEqual(["太郎が笑った。", "@太郎が笑った。", "World"]);
    await expect(insert("花子が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-not-found",
    });
    expect(h.codexRows).not.toHaveBeenCalled();
    expect(h.resolveCodex).not.toHaveBeenCalled();
  });

  it("末尾への追記では、言及があっても名前を引かない", async () => {
    await expect(autoApplyProseProposal(proposal())).resolves.toEqual({
      applied: true,
    });
    expect(h.codexRows).not.toHaveBeenCalled();
  });

  it.each(["太郎が笑った", "@太郎が笑った"])(
    "地の文で 1 か所に決まる「%s」が言及の段落にも当たる時は、書かない",
    async (anchor) => {
      h.state.sceneContent = scene(
        [text(`${anchor}。`)],
        [mention("taro"), text("が笑った。")],
      );
      await expect(insert(anchor)).resolves.toEqual({
        applied: false,
        reason: "anchor-ambiguous",
      });
      expect(h.persistSceneBody).not.toHaveBeenCalled();
    },
  );

  it("言及を抜いた文でだけ当たる段落と、AI が読んだ段落が違う時は、書かない", async () => {
    // AI の読んだ文では「騎士が笑った」は 1 段落目だけ。今の本文では 2 段落目だけに当たる。
    h.codexRows.mockResolvedValueOnce([
      { id: "knight", name: "白銀の騎士" },
      { id: "taro", name: "太郎" },
    ]);
    h.state.sceneContent = scene(
      [mention("knight"), text("が笑った。")],
      [text("騎士"), mention("taro"), text("が笑った。")],
    );
    await expect(insert("騎士が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("一節の途中の @ の有無だけが違う段落も、数に入れる", async () => {
    h.state.sceneContent = scene(
      [text("前太郎が笑った。")],
      [text("前"), mention("taro"), text("が笑った。")],
    );
    await expect(insert("前太郎が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
  });

  it.each([
    ["場面の言及だけの本文", []],
    ["項目の言及もある本文", [text("昨日、"), mention("taro")]],
  ])("%sでは、題を数えられないので自動で入れない", async (_name, extra) => {
    h.state.sceneContent = scene(
      [mention("s2", "scene"), text("の約束。")],
      [text("再会の約束。")],
      [text("夜。"), ...extra],
    );
    await expect(insert("再会の約束")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("@ の有無を問わない比べ方では、入る場所を決めない", async () => {
    await expect(insert("前太郎が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-not-found",
    });
  });

  it("地の文で 1 か所に決まっても、名前を読めず数え直せない時は、書かない", async () => {
    h.resolveCodex.mockRejectedValueOnce(new Error("read failed"));
    await expect(insert("前が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("今の本文で 2 か所に当たる時は、名前入りの文で探し直さない", async () => {
    h.state.sceneContent = scene(
      [text("@太郎")],
      [text("@太郎")],
      [mention("taro")],
    );
    await expect(insert("@太郎")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
    expect(h.codexRows).not.toHaveBeenCalled();
  });

  it("名前入りの文で 2 か所に当たる時は、書かない", async () => {
    h.state.sceneContent = scene([mention("taro")], [mention("taro")]);
    await expect(insert("@太郎")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it.each([
    ["保存された古い名前", "前@旧名が笑った", () => {}],
    ["見せない項目", "前@太郎が笑った", () => h.hiddenIds.add("taro")],
    [
      "削除された項目",
      "前@太郎が笑った",
      () => h.codexRows.mockResolvedValueOnce([]),
    ],
    [
      "名前を読めない時",
      "前@太郎が笑った",
      () => h.codexRows.mockRejectedValueOnce(new Error("read failed")),
    ],
  ])("%sでは一致せず、提案を残す", async (_name, anchor, arrange) => {
    arrange();
    await expect(insert(anchor)).resolves.toEqual({
      applied: false,
      reason: "anchor-not-found",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
  });

  it("場面の言及がある本文では、名前入りの文で探さない", async () => {
    // 場面の題が項目の名前と同じだと、AI には 2 か所とも「@太郎が笑った」に見える。
    h.state.sceneContent = scene(
      [mention("s2", "scene"), text("が笑った。")],
      [mention("taro"), text("が笑った。")],
    );
    await expect(insert("@太郎が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-not-found",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("この場面でだけ見せる項目は、AI が読んだ文と同じく空として数える", async () => {
    h.releasedIds.add("hid");
    h.state.sceneContent = scene(
      [mention("taro"), mention("hid"), text("が笑った。")],
      [mention("taro"), text("が笑った。")],
    );
    await expect(insert("@太郎が笑った")).resolves.toEqual({
      applied: false,
      reason: "anchor-ambiguous",
    });
    await expect(insert("@黒幕")).resolves.toEqual({
      applied: false,
      reason: "anchor-not-found",
    });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("名前を読む間に AI の差分の表示が始まったら、書かない", async () => {
    const editor = { isDestroyed: false } as unknown as Editor;
    h.codexRows.mockImplementationOnce(async () => {
      useInlineAiStore.setState({
        status: "diffShown",
        activeEditor: editor,
        activeDocumentKey: encodeDocumentKey({
          kind: "tree",
          id: "scene-1",
          storage: "database",
        }),
      });
      return [{ id: "taro", name: "太郎" }];
    });
    try {
      await expect(insert("@太郎が笑った")).resolves.toEqual({
        applied: false,
        reason: "inline-ai-pending",
      });
      expect(h.persistSceneBody).not.toHaveBeenCalled();
    } finally {
      useInlineAiStore.setState({
        status: "idle",
        activeEditor: null,
        activeDocumentKey: null,
      });
    }
  });

  it("見せてよいかは、その場面と作品で決める", async () => {
    await insert("@太郎が笑った");
    expect(h.codexRows).toHaveBeenCalledWith("project-1");
    expect(h.resolveCodex).toHaveBeenCalledWith({
      entryIds: ["taro"],
      projectId: "project-1",
      sceneId: "scene-1",
    });
  });

  it("名前を読む間に権限が失効したら、書かない", async () => {
    let active = true;
    h.codexRows.mockImplementationOnce(async () => {
      active = false;
      return [];
    });
    await expect(
      autoApplyProseProposal(
        proposal({ mode: "insert", anchorText: "@太郎が笑った" }),
        () => active,
      ),
    ).resolves.toEqual({ applied: false, reason: "authority-changed" });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });
});

describe("autoApplyProseProposal — skips", () => {
  it("leaves insert/replace proposals untouched (needs a live editor)", async () => {
    for (const mode of ["insert", "replace"] as const) {
      vi.clearAllMocks();
      const result = await autoApplyProseProposal(proposal({ mode }));
      expect(result).toEqual({ applied: false, reason: "unsupported-mode" });
      expect(h.persistSceneBody).not.toHaveBeenCalled();
      expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
    }
  });

  it("skips empty text", async () => {
    const result = await autoApplyProseProposal(proposal({ text: "   " }));
    expect(result).toEqual({ applied: false, reason: "empty-text" });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("skips a missing scene", async () => {
    h.state.treeNodes = [];
    const result = await autoApplyProseProposal(proposal());
    expect(result).toEqual({ applied: false, reason: "scene-missing" });
  });

  it("skips file-backed scenes", async () => {
    h.state.fileBacked = true;
    const result = await autoApplyProseProposal(proposal());
    expect(result).toEqual({ applied: false, reason: "file-backed" });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
  });

  it("aborts (does NOT clobber) when existing content is non-empty but unparseable", async () => {
    // Valid JSON the schema rejects — building an empty doc + persisting would
    // destroy the real prose. Must leave the row untouched.
    h.state.sceneContent = '{"foo":"bar"}';
    const result = await autoApplyProseProposal(proposal());
    expect(result).toEqual({ applied: false, reason: "content-unparseable" });
    expect(h.persistSceneBody).not.toHaveBeenCalled();
    expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
  });

  it("treats empty-ish content ({} / []) as a fresh doc, not a clobber risk", async () => {
    for (const empty of ["", "{}", "[]"]) {
      vi.clearAllMocks();
      h.state.sceneContent = empty;
      const result = await autoApplyProseProposal(proposal());
      expect(result.applied).toBe(true);
      expect(h.persistSceneBody).toHaveBeenCalledTimes(1);
    }
  });
});

describe("autoApplyProseProposal — stale base_version 検知", () => {
  it("baseVersion 不一致 → 適用せず proposed のまま残し conflict を surface する", async () => {
    h.state.sceneVersion = 3; // propose (base=1) の後に本文が保存され version が進んだ
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await autoApplyProseProposal(proposal({ baseVersion: 1 }));
      expect(result).toEqual({
        applied: false,
        reason: "stale-base-version",
      });
      // 適用も finalize もしない (row は `proposed` のまま → 手動レビューへ)
      expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
      expect(h.persistSceneBody).not.toHaveBeenCalled();
      // 既存の scene 用 conflict 導線 (ExternalEditConflictBanner) に流す
      expect(useExternalWriteStore.getState().conflicts).toEqual([
        {
          documentKey: {
            kind: "tree",
            id: "scene-1",
            storage: "database",
          },
          sceneId: "scene-1",
          domain: "prose",
          opType: "prose.stale",
          entityId: "stage-1",
        },
      ]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("baseVersion 一致 → 従来通り適用する", async () => {
    h.state.sceneVersion = 2;
    const result = await autoApplyProseProposal(proposal({ baseVersion: 2 }));
    expect(result.applied).toBe(true);
    expect(h.persistSceneBody).toHaveBeenCalledTimes(1);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  });

  it("version は flush の後の 1 回の読みで取る (直前の flush 分も検知)", async () => {
    const order: string[] = [];
    h.saveScene.mockImplementationOnce(async () => {
      order.push("flush");
    });
    h.loadSceneFull.mockImplementationOnce(async () => {
      order.push("load");
      return {
        content: h.state.sceneContent,
        unplacedBeatsDoc: "[]",
        projectId: "project-1",
        version: 0,
      };
    });
    await autoApplyProseProposal(proposal({ baseVersion: 0 }));
    expect(order).toEqual(["flush", "load"]);
    expect(h.loadSceneFull).toHaveBeenCalledTimes(1);
  });

  it("baseVersion 未指定 (DB 由来でない proposal) → 比較せず従来動作", async () => {
    h.state.sceneVersion = 99;
    const result = await autoApplyProseProposal(proposal());
    expect(result.applied).toBe(true);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  });
});

describe("autoApplyProseProposal — open editor (dirty ゲート付き flush との協調)", () => {
  // saveScene() の外部 flush は dirty ゲート付き (editorSaveRegistry の
  // dirtyGatedSaveHandler)。externalWriteFeed の既存ポリシー
  // 「dirty なら conflict / clean なら自動反映」と揃える。
  it("dirty な open editor: flush が保存 + bump → stale ブロック → 手動レビューへ", async () => {
    h.state.sceneVersion = 2;
    h.saveScene.mockImplementationOnce(async () => {
      // dirty flush = 実保存 → saveSceneContent が version を bump する
      h.state.sceneVersion += 1;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await autoApplyProseProposal(proposal({ baseVersion: 2 }));
      expect(result).toEqual({ applied: false, reason: "stale-base-version" });
      expect(h.persistSceneBody).not.toHaveBeenCalled();
      expect(h.agentAcceptProseStage).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
