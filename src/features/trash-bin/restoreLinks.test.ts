// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { useEditorStore } from "@/features/editor/editorStore";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import {
  recordShownForeshadowMarks,
  removedForeshadowMarks,
} from "@/features/editor/document/shownForeshadowMarks";
import { ForeshadowPayoffMark } from "@/features/foreshadow/marks/ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "@/features/foreshadow/marks/ForeshadowSetupMark";
import * as foreshadowApi from "@/features/foreshadow/api";
import type {
  ForeshadowSetupRow,
  ForeshadowWithLabel,
} from "@/features/foreshadow/types";
import scene from "../../../src-tauri/crates/grimodex-db/src/trash_bin/tests/links/open_scene.json";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import "@/application/composition/runtimeStoreComposition";
import { useProjectStore } from "@/features/project/projectStore";
import { useMapStore } from "@/features/map/mapStore";
import { useLabelStore } from "@/features/labels/labelStore";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useSceneCodexPinsStore } from "@/features/codex/sceneCodexPinsStore";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { useForeshadowStore } from "@/features/foreshadow/foreshadowStore";
import { useChatHistoryStore } from "@/features/chat/chatHistoryStore";
import { useChatStore } from "@/features/chat/chatStore";
import * as chatApi from "@/features/chat/chatApi";
import { pickupAndDispatch } from "./pickupHandlers";
import { afterLinkRestore, LINE_BREAKS } from "./restoreLinks";
import { restoreStructuralTrashItem } from "./api";
import type { TrashItemData } from "./types";

vi.mock("./api", () => ({ restoreStructuralTrashItem: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

function restore() {
  return pickupAndDispatch(
    { projectId: "p", subKind: "codex-entry" } as TrashItemData,
    {
      id: "codex",
      kind: "codex-panel",
      rect: () => null,
      accepts: () => true,
      onDrop: async () => {},
    },
    { x: 0, y: 0 },
  );
}

const newId = "restored-foreshadow:item";

function restoreForeshadow(payoffSceneId: string | null = null) {
  vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
    newId,
    brokenLinks: [],
  });
  const { load } = useForeshadowStore.getState();
  vi.mocked(load).mockImplementationOnce(async () => {
    useForeshadowStore.setState({
      items: [
        {
          id: newId,
          projectId: "p",
          version: 0,
          payoffSceneId,
        } as ForeshadowWithLabel,
      ],
    });
  });
  return pickupAndDispatch(
    {
      projectId: "p",
      subKind: "foreshadow",
      payload: { originalId: "f" },
    } as TrashItemData,
    {
      id: "foreshadow",
      kind: "foreshadow-panel",
      rect: () => null,
      accepts: () => true,
      onDrop: async () => {},
    },
    { x: 0, y: 0 },
  );
}

describe("ゴミ箱の復元結果", () => {
  beforeEach(async () => {
    await i18next.changeLanguage("ja");
    useProjectStore.setState({ currentProjectId: "p" });
    useChatStore.setState({
      activeProjectId: "p",
      activeSessionId: "chat",
      chatScope: "project",
      pinsVersion: 3,
    });
    vi.spyOn(chatApi, "listSessions").mockResolvedValue([]);
    vi.spyOn(useCodexStore.getState(), "loadEntries").mockResolvedValue();
    vi.spyOn(
      useSceneCodexPinsStore.getState(),
      "loadAllForProject",
    ).mockResolvedValue();
    vi.spyOn(useLabelStore.getState(), "load").mockResolvedValue();
    vi.spyOn(usePlotThreadStore.getState(), "load").mockResolvedValue();
    vi.spyOn(useTreeStore.getState(), "loadTree").mockResolvedValue();
    vi.spyOn(useTreeStore.getState(), "loadPinnedCodexIds").mockResolvedValue();
    vi.spyOn(useChronicleStore.getState(), "bumpRevision").mockImplementation(
      () => {},
    );
    vi.spyOn(useForeshadowStore.getState(), "load").mockResolvedValue();
    vi.spyOn(
      useChatHistoryStore.getState(),
      "loadSessions",
    ).mockResolvedValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("記録にある紐づけが空なら警告せず、一覧と開いている会話の範囲を更新する", async () => {
    vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
      newId: "entry",
      brokenLinks: [],
      skippedLinks: [],
    });
    await restore();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(
      useSceneCodexPinsStore.getState().loadAllForProject,
    ).toHaveBeenCalledWith("p");
    expect(useTreeStore.getState().loadTree).toHaveBeenCalledWith("p");
    expect(useLabelStore.getState().load).toHaveBeenCalledWith("p");
    expect(usePlotThreadStore.getState().load).toHaveBeenCalledWith("p");
    expect(useTreeStore.getState().loadPinnedCodexIds).toHaveBeenCalledOnce();
    expect(useForeshadowStore.getState().load).toHaveBeenCalledOnce();
    expect(useChronicleStore.getState().bumpRevision).toHaveBeenCalledOnce();
    expect(useChatHistoryStore.getState().loadSessions).toHaveBeenCalledWith(
      "p",
    );
    expect(chatApi.listSessions).toHaveBeenCalledWith(
      "p",
      null,
      undefined,
      undefined,
    );
    expect(useChatStore.getState()).toMatchObject({
      activeSessionId: null,
      pinsVersion: 4,
    });
  });

  it("伏線と保留していた紐づけの一覧を一度だけ更新する", async () => {
    vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
      newId: "f",
      brokenLinks: [],
    });
    await pickupAndDispatch(
      { projectId: "p", subKind: "foreshadow" } as TrashItemData,
      {
        id: "foreshadow",
        kind: "foreshadow-panel",
        rect: () => null,
        accepts: () => true,
        onDrop: async () => {},
      },
      { x: 0, y: 0 },
    );
    expect(useForeshadowStore.getState().load).toHaveBeenCalledOnce();
    expect(usePlotThreadStore.getState().load).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "開いたまま一字打つと復元先に戻った仕込みだけを付け替えて保存する（復元：%s）",
    async (restored) => {
      const editor = new Editor({
        extensions: [StarterKit, ForeshadowSetupMark],
        content: scene.before,
      });
      const unregister = registerEditorDocument(editor, () =>
        encodeDocumentKey({ kind: "tree", storage: "database", id: "s" }),
      );
      useEditorStore.getState().setEditor(editor);
      recordShownForeshadowMarks(editor);
      const previous = useForeshadowStore.getState();
      vi.spyOn(foreshadowApi, "listSetups").mockResolvedValue([
        {
          id: restored ? "a" : "other",
          sceneId: "s",
          foreshadowId: newId,
          isOrphan: false,
        } as ForeshadowSetupRow,
      ]);
      try {
        await restoreForeshadow();
        editor.commands.insertContentAt(4, "。");
        const { doc } = editor.state;
        const saved = deriveSceneBodySnapshot(doc, []);
        if (restored) {
          expect({
            ...saved,
            removedForeshadowMarks: removedForeshadowMarks(editor, doc),
          }).toMatchObject(scene.save);
          expect(JSON.parse(saved.contentJson)).toEqual(scene.after);
        } else {
          expect(saved.foreshadowSetups[0]).toMatchObject({
            id: "a",
            foreshadowId: "f",
            baseVersion: 1,
          });
        }
        editor.commands.undo();
        expect(editor.can().undo()).toBe(false);
      } finally {
        useForeshadowStore.setState(previous);
        useEditorStore.getState().setEditor(null);
        unregister();
        editor.destroy();
      }
    },
  );

  it.each([
    { payoffSceneId: "s", foreshadowId: newId, baseVersion: 0 },
    { payoffSceneId: "other", foreshadowId: "f", baseVersion: 1 },
  ])(
    "開いたまま一字打つと復元先の場面の回収だけを付け替えて保存する（回収先：$payoffSceneId）",
    async ({ payoffSceneId, foreshadowId, baseVersion }) => {
      const editor = new Editor({
        extensions: [StarterKit, ForeshadowPayoffMark],
        content:
          '<p><span data-foreshadow-payoff data-fp-id="f" data-fp-version="1">合</span>成文</p>',
      });
      const unregister = registerEditorDocument(editor, () =>
        encodeDocumentKey({ kind: "tree", storage: "database", id: "s" }),
      );
      useEditorStore.getState().setEditor(editor);
      recordShownForeshadowMarks(editor);
      const previous = useForeshadowStore.getState();
      // 回収先が別でも、仕込みがあれば開いている場面は照合の対象になる。
      const setup = {
        id: "a",
        sceneId: "s",
        foreshadowId: newId,
        isOrphan: false,
      } as ForeshadowSetupRow;
      vi.spyOn(foreshadowApi, "listSetups").mockResolvedValue(
        payoffSceneId === "s" ? [] : [setup],
      );
      try {
        await restoreForeshadow(payoffSceneId);
        editor.commands.insertContentAt(4, "。");
        const saved = deriveSceneBodySnapshot(editor.state.doc, []);
        expect(saved.foreshadowPayoffs).toEqual([
          { foreshadowId, baseVersion, fromPos: 1, toPos: 2 },
        ]);
        expect(saved.foreshadowBaseVersions).toEqual({
          [foreshadowId]: baseVersion,
        });
        editor.commands.undo();
        expect(editor.can().undo()).toBe(false);
      } finally {
        useForeshadowStore.setState(previous);
        useEditorStore.getState().setEditor(null);
        unregister();
        editor.destroy();
      }
    },
  );

  it("種類ごとの件数を理由でまとめ、一覧を更新する", async () => {
    vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
      newId: "entry",
      brokenLinks: [],
      skippedLinks: [
        { kind: "spotlight", count: 1, reason: "missing" },
        { kind: "anchor", count: 2, reason: "missing" },
        { kind: "spotlight", count: 1, reason: "missing" },
        { kind: "authorReveal", count: 1, reason: "occupied" },
      ],
    });
    await restore();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "Spotlight 2 件、会話の起点 2 件は、相手が削除されていたため戻していません",
      ),
      LINE_BREAKS,
    );
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("作者の開示場面 1 件"),
      LINE_BREAKS,
    );
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("復元しました");
    expect(toast.success).toHaveBeenCalledBefore(vi.mocked(toast.warning));
    expect(useChronicleStore.getState().bumpRevision).toHaveBeenCalledOnce();
  });

  it("英語で開示の欄ごとに件数を知らせる", async () => {
    await i18next.changeLanguage("en");
    await afterLinkRestore("p", {
      skippedLinks: [
        { kind: "reveal", reason: "unreadable", count: 1 },
        { kind: "authorReveal", reason: "unreadable", count: 2 },
      ],
    });
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "Not restored because the saved data could not be read: Reveal scenes: 1, Author disclosure scenes: 2.",
      LINE_BREAKS,
    );
  });

  it("復元と取り消しでマップを再読込し、版の総数と復元数を一度知らせる", async () => {
    const reload = vi.spyOn(useMapStore.getState(), "bumpBoardDataVersion");
    const skipped = {
      kind: "versions",
      reason: "limit",
      count: 1,
      versionCounts: { total: 3, restored: 2 },
    } as const;
    vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
      newId: "scene",
      brokenLinks: [],
      skippedLinks: [skipped],
    });
    await restore();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "版の履歴は 3 件のうち 2 件を戻しました",
      LINE_BREAKS,
    );
    expect(reload).toHaveBeenCalledOnce();
    await i18next.changeLanguage("en");
    await afterLinkRestore("p", { skippedLinks: [skipped] });
    expect(toast.warning).toHaveBeenLastCalledWith(
      "Restored 2 of 3 versions.",
      LINE_BREAKS,
    );
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("以前の記録について一度だけ知らせる", async () => {
    vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
      newId: "entry",
      brokenLinks: ["linksNotSaved"],
    });
    await restore();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "この記録は紐づけを保存していないため、紐づけは戻りません",
    );
  });

  it("本体の復元に続けて専用の注意と種類ごとの件数を一度ずつ知らせる", async () => {
    vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
      newId: "entry",
      brokenLinks: ["linksNotSaved", "entryHidden", "sourceChatMessage"],
      skippedLinks: [{ kind: "scenePin", reason: "missing", count: 2 }],
    });
    await restore();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("復元しました");
    expect(toast.success).toHaveBeenCalledBefore(vi.mocked(toast.warning));
    expect(vi.mocked(toast.warning).mock.calls).toEqual([
      [i18next.t("trashBin.linksNotSaved")],
      [i18next.t("trashBin.restoredHiddenWarning")],
      [
        "シーンのピン 2 件は、相手が削除されていたため戻していません\nチャットメッセージ 1 件は、相手が見つからないため戻していません",
        LINE_BREAKS,
      ],
    ]);
  });

  it("ゴミ箱から復元した後の取り消しでは写しに付いたことを一度だけ知らせる", async () => {
    await afterLinkRestore("p", {
      linksExpired: false,
      skippedLinks: [{ kind: "unknown", reason: "notRestored", count: 1 }],
    });
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "紐づけはゴミ箱から復元した写しの側に付いています",
      LINE_BREAKS,
    );
  });

  it("取り消しの時に保存期限を知らせる", async () => {
    await afterLinkRestore("p", { linksExpired: true });
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "紐づけの保存期限を過ぎていたため戻せません",
      LINE_BREAKS,
    );
  });
});
