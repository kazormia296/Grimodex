import type { Editor } from "@tiptap/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, type Mock } from "vitest";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";

const staging = useProseStagingStore.getState;
const ai = useInlineAiStore.getState;
const editor = (id: string) =>
  document.querySelector<HTMLElement & { editor: Editor }>(
    `[data-editor-loaded-document-id="${id}"] .ProseMirror`,
  )?.editor;

const ready = (id: string) =>
  waitFor(() => expect(editor(id)?.isEditable).toBe(true), { timeout: 3500 });

export async function later() {
  const button = await screen.findByRole("button", {
    name: i18next.t("inlineAi.defer"),
  });
  await act(async () => fireEvent.click(button));
}

// gridBeatEditorPane の実中央・Grid・メモリ内 SQLite を共用する。
export function registerGridBeatStagingCases({
  scene,
  addOtherScene,
  switchWorkspace,
  EditorFrame,
  add,
  propose,
  freshProposal,
  starts,
  holdFinalRead,
}: {
  scene: TreeNodeData;
  addOtherScene: () => TreeNodeData;
  switchWorkspace: () => void;
  EditorFrame: React.ComponentType;
  add: (
    target: TreeNodeData,
  ) => Promise<{ change(): void; cancel(): void; unmount(): void }>;
  propose: (mode: "insert", id: string) => { stagingId: string };
  freshProposal: () => void;
  starts: Mock;
  holdFinalRead: () => { entered: Mock; release(): void };
}) {
  it.each([
    ["同じ", true],
    ["別の", true],
    ["別の", false],
  ] as const)(
    "中央の Grid 見送り後に閉じ、%s workspace の別場面を開く（DB 提案あり=%s）",
    async (workspace, hasProposal) => {
      const other = addOtherScene();
      useTabStore.getState().ensureTab(other.id);
      useTreeStore.getState().setActiveScene(other.id);
      const center = render(<EditorFrame />);
      await ready(other.id);
      const grid = await add(other);
      grid.change();
      propose("insert", other.id);
      expect(editor(other.id)?.getText()).toBe("Other");
      center.unmount();
      grid.cancel();
      grid.unmount();
      expect(starts).not.toHaveBeenCalled();
      if (workspace === "別の") switchWorkspace();
      useTabStore.getState().ensureTab(scene.id);
      useTreeStore.getState().setActiveScene(scene.id);
      if (hasProposal) freshProposal();
      render(<EditorFrame />);
      if (hasProposal) {
        await waitFor(() =>
          expect(ai().stagingId).toBe(`proposal-${scene.id}`),
        );
        expect(starts).toHaveBeenCalledOnce();
        expect(editor(scene.id)?.getText()).toContain("fresh");
      } else {
        await ready(scene.id);
        expect(starts).not.toHaveBeenCalled();
        expect(editor(scene.id)?.getText()).toBe("Seed");
      }
      expect(staging().pending).toBeNull();
    },
  );

  it.each([
    "読込前",
    "最終 DB 照合中",
    "見送り後に再開",
    "直接 enqueue",
    "Grid なし",
  ])("中央の二場面: %s、後着と先着を各一度だけ表示", async (order) => {
    const other = addOtherScene();
    const direct = order === "直接 enqueue";
    const noGrid = order === "Grid なし";
    const reopen = order === "見送り後に再開";
    if (direct || noGrid || reopen)
      useTabStore.getState().openInSecondaryGroup(other.id);
    render(<EditorFrame />);
    await ready(scene.id);
    if (direct || noGrid || reopen) await ready(other.id);
    const grid = noGrid ? null : await add(other);
    grid?.change();
    if (!noGrid) propose("insert", other.id);
    if (reopen) {
      act(() => useTabStore.getState().closeSecondaryTab(other.id));
      await waitFor(() => expect(editor(other.id)).toBeUndefined());
      expect(editor(scene.id)?.getText()).toBe("Seed");
    }
    const held = order === "最終 DB 照合中" || noGrid || reopen;
    if (!direct) freshProposal();
    const read = held ? holdFinalRead() : null;
    if (read) {
      act(() => staging().requestResurface(scene.id));
      await waitFor(() => expect(read.entered).toHaveBeenCalledTimes(2));
    }
    if (!direct && !noGrid) {
      act(() => useTabStore.getState().openInSecondaryGroup(other.id));
      await ready(other.id);
    }
    expect(starts).not.toHaveBeenCalled();
    expect(editor(other.id)?.getText()).toBe("Other");
    if (noGrid) propose("insert", other.id);
    if (direct) propose("insert", scene.id);
    await act(async () => {
      if (read) read.release();
      else if (!direct) staging().requestResurface(scene.id);
    });
    const [first, second] = noGrid ? [other, scene] : [scene, other];
    await waitFor(() => expect(ai().stagingId).toBe(`proposal-${first.id}`));
    expect(starts).toHaveBeenCalledOnce();
    expect(editor(first.id)?.getText()).toContain(
      direct || noGrid ? "_" : "fresh",
    );
    expect(editor(second.id)?.getText()).toBe(noGrid ? "Seed" : "Other");
    if (order === "読込前") grid?.cancel();
    await later();
    if (order !== "読込前") grid?.cancel();
    await waitFor(() => expect(ai().stagingId).toBe(`proposal-${second.id}`));
    expect(editor(second.id)?.getText()).toContain(noGrid ? "fresh" : "_");
    await later();
    expect(starts).toHaveBeenCalledTimes(2);
    expect(editor(scene.id)?.getText()).toBe("Seed");
    expect(editor(other.id)?.getText()).toBe("Other");
    expect(ai().status).toBe("idle");
  });
}
