import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as autoSave from "@/hooks/useAutoSave";
import { acquireExclusiveDocumentMutationLease } from "./document/documentSaveCoordinator";
import {
  registerSaveHandler,
  unregisterSaveHandler,
  saveScene,
  saveDocument,
  saveDocumentAcrossSurfaces,
  registeredSaveHandlerIds,
  dirtyGatedSaveHandler,
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
  discardDocumentInGroup,
  discardRegisteredDocumentDrafts,
  clearRetainedEditorRecoveryDraft,
  clearRetainedEditorRecoveryDraftsForScopeChange,
  collectEditorRecoveryDrafts,
  hasRetainedRecoveryDraftForDocument,
  registerRecoveryDraftProvider,
  registerDiscardHandler,
  retainEditorRecoveryDraft,
  unregisterDiscardHandler,
  unregisterRecoveryDraftProvider,
  _resetRetainedEditorRecoveryDraftsForTests,
} from "./editorSaveRegistry";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "./document/documentKey";
import { createEditorMutationGate } from "./document/mutationGate";
import type { LoadedEditorBinding } from "./document/types";

beforeEach(() => {
  // モジュールシングルトンの Map を空にする (テスト間リーク防止)
  for (const id of registeredSaveHandlerIds()) {
    unregisterSaveHandler(id);
  }
  _resetRetainedEditorRecoveryDraftsForTests();
});

describe("saveDocumentAcrossSurfaces", () => {
  const key: DocumentKey = { kind: "tree", storage: "database", id: "scene" };
  const other: DocumentKey = { ...key, storage: "file" };
  const first = createEditorInstanceId();
  const second = createEditorInstanceId();
  const settled = { kind: "settled", version: 2 } as const;

  it("R1 全対象面が保存された時は all-persisted", async () => {
    const saved: string[] = [];
    for (const id of [first, second]) {
      registerSaveHandler(key, id, async (canSave, options) => {
        if (options?.prepare && canSave?.()) {
          saved.push(id);
          options.report?.(settled);
        }
      });
    }
    const unrelated = vi.fn(async () => {});
    registerSaveHandler(other, first, unrelated);
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "all-persisted",
    });
    expect(saved).toEqual([first, second]);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it.each([1, 3])(
    "U2 各面の保存版を照合し、当回にない版は通さない（先の面: v%d）",
    async (current) => {
      registerSaveHandler(key, first, async (_, options) => {
        options?.checkSurface?.((v) => v === undefined || v === current);
        options?.report?.({ kind: "settled", version: 1 });
      });
      registerSaveHandler(key, second, async (_, options) => {
        options?.checkSurface?.((v) => v === undefined || v === 2);
        options?.report?.(settled);
      });
      await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual(
        current === 1
          ? { kind: "all-persisted" }
          : { kind: "unsettled", reason: "surface-changed" },
      );
    },
  );

  it("R2 面が結果を返さない時は missing-surface", async () => {
    registerSaveHandler(key, first, async (_, options) => {
      options?.report?.(settled);
    });
    registerSaveHandler(key, second, async () => {});
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "missing-surface",
    });
  });

  it("R2 結果を返さない通常保存の面で直接の書込みを起こさない", async () => {
    const write = vi.fn(async () => {});
    registerSaveHandler(
      key,
      first,
      dirtyGatedSaveHandler(() => true, write),
    );
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "missing-surface",
    });
    expect(write).not.toHaveBeenCalled();
    await saveDocument(key);
    expect(write).toHaveBeenCalledOnce();
  });

  it("R2 保存口が欠けた面を未開と扱わない", async () => {
    registerRecoveryDraftProvider(key, first, () => null);
    try {
      await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
        kind: "unsettled",
        reason: "missing-surface",
      });
    } finally {
      unregisterRecoveryDraftProvider(key, first);
    }
  });

  it("R3 成立を返した面でも途中で退役した時は retired", async () => {
    registerSaveHandler(key, first, async (_, options) => {
      options?.report?.(settled);
      unregisterSaveHandler(key, first);
    });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "retired",
    });
  });

  it("R3 面が無くても退役稿があれば retired", async () => {
    retainEditorRecoveryDraft(key, first, { plainText: "甲", prosemirror: {} });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "retired",
    });
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
  });

  it("R4 面の保存が失敗した時は全員の終了を待って failed", async () => {
    registerSaveHandler(key, first, async () => {
      throw new Error("disk");
    });
    let finish!: () => void;
    registerSaveHandler(key, second, async (_, options) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      options?.report?.(settled);
    });
    const done = vi.fn();
    const saving = saveDocumentAcrossSurfaces(key).then(done);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    finish();
    await saving;
    expect(done).toHaveBeenCalledExactlyOnceWith({
      kind: "unsettled",
      reason: "failed",
    });
  });

  it("R5 同じ登録名の面が交替した時は surface-changed", async () => {
    registerSaveHandler(key, first, async (_, options) => {
      options?.report?.(settled);
      registerSaveHandler(key, first, async () => {});
    });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "surface-changed",
    });
  });

  it("R5 同じ保存口を再登録しても開始時の面とは区別する", async () => {
    const clean = vi.fn(async () => {});
    registerSaveHandler(key, first, async (_, options) => {
      options?.report?.(settled);
      unregisterSaveHandler(key, second);
      registerSaveHandler(key, second, clean);
    });
    registerSaveHandler(key, second, clean);
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "surface-changed",
    });
    expect(clean).not.toHaveBeenCalled();
  });

  it("R6 本人の排他がある時は保存せず exclusive", async () => {
    const save = vi.fn(async () => {});
    registerSaveHandler(key, first, save);
    const lease = acquireExclusiveDocumentMutationLease(key);
    try {
      await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
        kind: "unsettled",
        reason: "exclusive",
      });
      expect(save).not.toHaveBeenCalled();
    } finally {
      lease.release();
    }
  });

  it("R7 対象面が無く、退役稿も保存の失敗も無い時は unneeded", async () => {
    retainEditorRecoveryDraft(other, first, {
      plainText: "乙",
      prosemirror: {},
    });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unneeded",
    });
  });

  it("R7 全面が clean と報告した時だけ保存不要とする", async () => {
    registerSaveHandler(key, first, async (_, options) => {
      options?.report?.({ kind: "unneeded" });
    });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unneeded",
    });
    registerSaveHandler(key, second, async (_, options) => {
      options?.report?.({ kind: "unsettled", reason: "other-save" });
    });
    expect((await saveDocumentAcrossSurfaces(key)).kind).toBe("unsettled");
  });

  it("R8 対象面が無く、保存の失敗がある時は failed", async () => {
    const pending = vi
      .spyOn(autoSave, "hasPendingOrFailedAutoSaveForDocument")
      .mockImplementation((target) => target === key);
    try {
      await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
        kind: "unsettled",
        reason: "failed",
      });
    } finally {
      pending.mockRestore();
    }
  });
});

describe("editorSaveRegistry", () => {
  it("登録した handler を saveScene が呼ぶ / 未登録は no-op", async () => {
    const fn = vi.fn(async () => {});
    registerSaveHandler("n1", fn);
    await saveScene("n1");
    expect(fn).toHaveBeenCalledTimes(1);
    await saveScene("unknown");
  });

  it("registeredSaveHandlerIds は登録中の全 id を返す", () => {
    registerSaveHandler("n1", async () => {});
    registerSaveHandler("n2", async () => {});
    expect(registeredSaveHandlerIds().sort()).toEqual(["n1", "n2"]);
    unregisterSaveHandler("n1");
    expect(registeredSaveHandlerIds()).toEqual(["n2"]);
  });

  it("fn 指定の unregister は、新インスタンスが先に再登録していたら消さない (remount 競合ガード)", async () => {
    const oldFn = vi.fn(async () => {});
    const newFn = vi.fn(async () => {});
    registerSaveHandler("n1", oldFn);
    // remount: 新インスタンスの register が旧 cleanup より先に走るケース
    registerSaveHandler("n1", newFn);
    unregisterSaveHandler("n1", oldFn);

    await saveScene("n1");
    expect(newFn).toHaveBeenCalledTimes(1);
    expect(oldFn).not.toHaveBeenCalled();

    // 自分自身の fn なら消える
    unregisterSaveHandler("n1", newFn);
    expect(registeredSaveHandlerIds()).toEqual([]);
  });

  it("fn 省略の unregister は無条件で消す (後方互換)", () => {
    registerSaveHandler("n1", async () => {});
    unregisterSaveHandler("n1");
    expect(registeredSaveHandlerIds()).toEqual([]);
  });

  it("同じ文書の複数 editor instance を個別に登録・解除する", async () => {
    const key: DocumentKey = {
      kind: "codex",
      id: "entry-1",
      phaseId: "phase-1",
    };
    const firstId = createEditorInstanceId("test");
    const secondId = createEditorInstanceId("test");
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});

    registerSaveHandler(key, firstId, first);
    registerSaveHandler(key, secondId, second);
    await saveDocument(key);

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();

    unregisterSaveHandler(key, firstId, first);
    await saveDocument(key);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("Codex base と Phase の exact flush を混線させない", async () => {
    const base: DocumentKey = {
      kind: "codex",
      id: "entry-1",
      phaseId: null,
    };
    const phase: DocumentKey = {
      kind: "codex",
      id: "entry-1",
      phaseId: "phase-1",
    };
    const baseSave = vi.fn(async () => {});
    const phaseSave = vi.fn(async () => {});
    registerSaveHandler(base, createEditorInstanceId("base"), baseSave);
    registerSaveHandler(phase, createEditorInstanceId("phase"), phaseSave);

    await saveDocument(base);
    expect(baseSave).toHaveBeenCalledOnce();
    expect(phaseSave).not.toHaveBeenCalled();

    // Legacy entity flush intentionally drains every variant for that id.
    await saveScene("entry-1");
    expect(baseSave).toHaveBeenCalledTimes(2);
    expect(phaseSave).toHaveBeenCalledOnce();
  });

  it("explicit discard targets only the closing split-view group", () => {
    const key: DocumentKey = { kind: "snippet", id: "snippet-1" };
    const primaryId = createEditorInstanceId("primary");
    const secondaryId = createEditorInstanceId("secondary");
    const primaryDiscard = vi.fn();
    const secondaryDiscard = vi.fn();
    registerDiscardHandler(key, primaryId, primaryDiscard, 0);
    registerDiscardHandler(key, secondaryId, secondaryDiscard, 1);

    discardDocumentInGroup("snippet-1", 0);

    expect(primaryDiscard).toHaveBeenCalledOnce();
    expect(secondaryDiscard).not.toHaveBeenCalled();
    unregisterDiscardHandler(key, primaryId, primaryDiscard);
    unregisterDiscardHandler(key, secondaryId, secondaryDiscard);
  });

  it("external reload discards the open instances of only the exact document and keeps the closed drafts that can be offered", () => {
    const key: DocumentKey = {
      kind: "tree",
      id: "scene-reload",
      storage: "file",
    };
    const otherKey: DocumentKey = {
      kind: "tree",
      id: "scene-other",
      storage: "file",
    };
    const firstId = createEditorInstanceId("reload-first");
    const secondId = createEditorInstanceId("reload-second");
    const otherId = createEditorInstanceId("reload-other");
    const closedId = createEditorInstanceId("reload-closed");
    const firstDiscard = vi.fn();
    const secondDiscard = vi.fn();
    const otherDiscard = vi.fn();
    registerDiscardHandler(key, firstId, firstDiscard);
    registerDiscardHandler(key, secondId, secondDiscard);
    registerDiscardHandler(otherKey, otherId, otherDiscard);
    retainEditorRecoveryDraft(key, firstId, {
      plainText: "discard me",
      prosemirror: { type: "doc" },
    });
    retainEditorRecoveryDraft(
      key,
      closedId,
      { plainText: "offer me next", prosemirror: { type: "doc" } },
      { scope: "workspace", version: 1 },
    );
    retainEditorRecoveryDraft(otherKey, otherId, {
      plainText: "keep me",
      prosemirror: { type: "doc" },
    });

    expect([...discardRegisteredDocumentDrafts(key)]).toEqual([closedId]);

    expect(firstDiscard).toHaveBeenCalledOnce();
    expect(secondDiscard).toHaveBeenCalledOnce();
    expect(otherDiscard).not.toHaveBeenCalled();
    expect(
      collectEditorRecoveryDrafts().map(({ plainText }) => plainText),
    ).toEqual(["offer me next", "keep me"]);

    unregisterDiscardHandler(key, firstId, firstDiscard);
    unregisterDiscardHandler(key, secondId, secondDiscard);
    unregisterDiscardHandler(otherKey, otherId, otherDiscard);
  });

  it("keeps an unmounted dirty draft recoverable until its save succeeds", () => {
    const key: DocumentKey = {
      kind: "tree",
      id: "scene-recovery",
      storage: "database",
    };
    const instanceId = createEditorInstanceId("recovery");
    const liveDraft = {
      plainText: "latest manuscript",
      prosemirror: { type: "doc", content: [] },
    };
    const provider = () => liveDraft;
    registerRecoveryDraftProvider(key, instanceId, provider);

    retainEditorRecoveryDraft(key, instanceId, liveDraft);
    unregisterRecoveryDraftProvider(key, instanceId, provider);

    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
    expect(collectEditorRecoveryDrafts()).toEqual([
      expect.objectContaining({
        documentId: "scene-recovery",
        instanceId,
        plainText: "latest manuscript",
      }),
    ]);

    clearRetainedEditorRecoveryDraft(key, instanceId);
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
    expect(collectEditorRecoveryDrafts()).toEqual([]);
  });

  it("drops only old-scope retained drafts after successful lifecycle quiescence", () => {
    const oldKey: DocumentKey = {
      kind: "tree",
      id: "old-workspace-scene",
      storage: "database",
    };
    const liveKey: DocumentKey = {
      kind: "tree",
      id: "live-scene",
      storage: "database",
    };
    const oldInstance = createEditorInstanceId("old-scope");
    const liveInstance = createEditorInstanceId("live-scope");
    retainEditorRecoveryDraft(oldKey, oldInstance, {
      plainText: "old workspace",
      prosemirror: { type: "doc" },
    });
    const liveProvider = () => ({
      plainText: "still mounted",
      prosemirror: { type: "doc" },
    });
    registerRecoveryDraftProvider(liveKey, liveInstance, liveProvider);

    clearRetainedEditorRecoveryDraftsForScopeChange();

    expect(collectEditorRecoveryDrafts()).toEqual([
      expect.objectContaining({
        documentId: "live-scene",
        instanceId: liveInstance,
        plainText: "still mounted",
      }),
    ]);
    unregisterRecoveryDraftProvider(liveKey, liveInstance, liveProvider);
  });

  it("一方のpane保存versionを同じ文書のpeerだけへ伝播する", () => {
    const key: DocumentKey = { kind: "snippet", id: "snippet-1" };
    const otherKey: DocumentKey = { kind: "snippet", id: "snippet-2" };
    const firstId = createEditorInstanceId("first");
    const peerId = createEditorInstanceId("peer");
    const otherId = createEditorInstanceId("other");
    const peerGate = createEditorMutationGate();
    const otherGate = createEditorMutationGate();
    const initial: LoadedEditorBinding = {
      kind: "snippet",
      id: "snippet-1",
      loadedVersion: 3,
    };
    peerGate.commitLoad(initial);
    otherGate.commitLoad({
      kind: "snippet",
      id: "snippet-2",
      loadedVersion: 9,
    });
    const persistedContent = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "peer" }] },
      ],
    };
    const peerContents: object[] = [];
    const peerHandler = (binding: LoadedEditorBinding, content?: object) => {
      peerGate.advancePeerSave(binding);
      if (content) peerContents.push(content);
    };
    const originHandler = vi.fn();
    const otherHandler = (binding: LoadedEditorBinding) => {
      otherGate.advancePeerSave(binding);
    };
    registerPersistedBindingHandler(key, firstId, originHandler);
    registerPersistedBindingHandler(key, peerId, peerHandler);
    registerPersistedBindingHandler(otherKey, otherId, otherHandler);

    announcePersistedBinding(
      key,
      firstId,
      {
        ...initial,
        loadedVersion: 4,
      },
      persistedContent,
    );

    expect(peerGate.captureSave()?.binding).toMatchObject({
      id: "snippet-1",
      loadedVersion: 4,
    });
    expect(peerContents).toEqual([persistedContent]);
    peerGate.markEdited();
    expect(peerGate.captureSave()?.binding).toMatchObject({
      id: "snippet-1",
      loadedVersion: 4,
    });
    expect(originHandler).not.toHaveBeenCalled();
    expect(otherGate.captureSave()?.binding).toMatchObject({
      id: "snippet-2",
      loadedVersion: 9,
    });

    unregisterPersistedBindingHandler(key, firstId, originHandler);
    unregisterPersistedBindingHandler(key, peerId, peerHandler);
    unregisterPersistedBindingHandler(otherKey, otherId, otherHandler);
  });
});

/**
 * saveScene() の外部 flush 契約は「DB を live editor の状態に追いつかせる」。
 * clean な editor まで無条件保存すると、saveSceneContent の OCC version が
 * flush のたびに bump され、開いているだけのシーンへの headless 自動適用
 * (autoApplyProse の base_version 突き合わせ) が恒久 stale ブロックになる。
 * dirty ゲートで「未保存編集があるときだけ書く」ことを保証する。
 */
describe("dirtyGatedSaveHandler (外部 flush の dirty ゲート)", () => {
  it("dirty のとき save を呼ぶ", async () => {
    const save = vi.fn(async () => {});
    const handler = dirtyGatedSaveHandler(() => true, save);
    await handler();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("clean のとき no-op で resolve する (保存も version bump も走らない)", async () => {
    const save = vi.fn(async () => {});
    const handler = dirtyGatedSaveHandler(() => false, save);
    await expect(handler()).resolves.toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("dirty は登録時ではなく呼び出し時点で評価する", async () => {
    const save = vi.fn(async () => {});
    let dirty = false;
    const handler = dirtyGatedSaveHandler(() => dirty, save);
    registerSaveHandler("scene-x", handler);
    await saveScene("scene-x");
    expect(save).not.toHaveBeenCalled();
    dirty = true;
    await saveScene("scene-x");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("save の失敗はそのまま伝播する (呼び出し側が dirty を維持できる)", async () => {
    const save = vi.fn(async () => {
      throw new Error("boom");
    });
    const handler = dirtyGatedSaveHandler(() => true, save);
    await expect(handler()).rejects.toThrow("boom");
  });
});

describe("エディタの save handler 登録 (ソース invariant)", () => {
  // EditorPane / LinearSceneBlock はコンポーネントテスト基盤の無い巨大
  // コンポーネントなので、EditorPane.snippetSave.test.ts と同じく
  // レンダリングせず構造 invariant として gate する。素の saveFn を直接
  // 登録し直すと dirty ゲートが外れて上記の恒久 stale ブロックが再発する。
  it("EditorPane は dirtyGatedSaveHandler 経由で登録する", () => {
    const src = readFileSync(
      resolve(__dirname, "./useEditorPaneSave.ts"),
      "utf-8",
    );
    const pane = readFileSync(resolve(__dirname, "./EditorPane.tsx"), "utf-8");
    expect(pane).toMatch(/useEditorPaneSave\(/);
    expect(src).toMatch(/dirtyGatedSaveHandler\(/);
    expect(src).not.toMatch(/registerSaveHandler\(nodeId, saveFn\)/);
  });

  it("LinearSceneBlock は dirtyGatedSaveHandler 経由で登録する", () => {
    const src = readFileSync(
      resolve(__dirname, "./LinearSceneBlock.tsx"),
      "utf-8",
    );
    expect(src).toMatch(/dirtyGatedSaveHandler\(/);
    expect(src).not.toMatch(/registerSaveHandler\(sceneId, saveFn\)/);
  });

  it("LinearSceneBlock は保存済み本文と OCC binding を同じ peer 通知へ載せる", () => {
    const src = readFileSync(
      resolve(__dirname, "./LinearSceneBlock.tsx"),
      "utf-8",
    );
    const persistedContentIndex = src.indexOf(
      "const persistedContent = docAtStart.toJSON()",
    );
    const announcementIndex = src.indexOf(
      "announcePersistedBinding(",
      persistedContentIndex,
    );
    const announcementContentIndex = src.indexOf(
      "persistedContent",
      announcementIndex,
    );
    expect(persistedContentIndex).toBeGreaterThan(-1);
    expect(announcementIndex).toBeGreaterThan(persistedContentIndex);
    expect(announcementContentIndex).toBeGreaterThan(announcementIndex);

    const handlerIndex = src.indexOf("const persistedBindingHandler =");
    const handlerSetContentIndex = src.indexOf(
      "currentEditor.commands.setContent(persistedContent",
      handlerIndex,
    );
    const handlerVersionIndex = src.indexOf(
      "sceneVersionRef.current = binding.loadedVersion",
      handlerIndex,
    );
    expect(handlerSetContentIndex).toBeGreaterThan(handlerIndex);
    expect(handlerVersionIndex).toBeGreaterThan(handlerSetContentIndex);
  });

  it("EditorPane は inline-AI 非 idle 遷移で armed autosave を cancel する", () => {
    // onUpdate の gate は「新規 schedule の抑止」のみで、arm 済みタイマーは
    // 発火して未 accept のプレビュー/生成テキストごと persist してしまう
    // (無帰属 AI テキストの焼き込み)。owner 一致の非 idle 遷移で cancel する
    // こと (挙動テストは LinearSceneBlock 側、こちらはソース invariant)。
    const pane = readFileSync(resolve(__dirname, "./EditorPane.tsx"), "utf-8");
    expect(pane).toContain("= useEditorPaneInlineAi({");
    const src = readFileSync(
      resolve(__dirname, "./inlineAi/useEditorPaneInlineAi.ts"),
      "utf-8",
    );
    expect(src).toMatch(
      /inlineAiStatus !== "idle" && inlineAiOwnerEditor === editor[\s\S]{0,120}?cancel\(\)/,
    );
  });

  it("EditorPane の切替前 save は旧 loaded key の retained draft も掃除する", () => {
    const src = readFileSync(
      resolve(__dirname, "./useEditorPaneSave.ts"),
      "utf-8",
    );
    expect(src).toMatch(
      /const saveKey =\s*activeLoadedDocumentKey \?\? loadedDocumentKeyRef\.current/,
    );
    expect(src).toMatch(
      /clearRetainedEditorRecoveryDraft\(\s*saveKey,\s*editorInstanceIdRef\.current/,
    );
  });

  it("Project/Workspace authority switch は旧 scope の retained drafts を掃除する", () => {
    const projectStore = readFileSync(
      resolve(__dirname, "../project/projectStore.ts"),
      "utf-8",
    );
    const workspaceOpenLifecycle = readFileSync(
      resolve(__dirname, "../workspace/workspaceOpenLifecycle.ts"),
      "utf-8",
    );
    expect(projectStore).toMatch(
      /flushProjectStrictQuiescence\([^;]*\);[\s\S]{0,160}?clearRetainedEditorRecoveryDraftsForScopeChange\(\)/,
    );
    const quiescenceIndex = workspaceOpenLifecycle.indexOf(
      "flushStrictQuiescence(undefined",
    );
    const recoveryDraftCleanupIndex = workspaceOpenLifecycle.indexOf(
      "clearRetainedEditorRecoveryDraftsForScopeChange()",
    );
    expect(quiescenceIndex).toBeGreaterThanOrEqual(0);
    expect(recoveryDraftCleanupIndex).toBeGreaterThan(quiescenceIndex);
  });
});
