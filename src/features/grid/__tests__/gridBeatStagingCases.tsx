import type { Editor } from "@tiptap/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, type Mock } from "vitest";
import {
  isAutoAcceptEnabled,
  isAutoApplyUnapplied,
  setAutoApplyUnapplied,
} from "@/features/agent-writes/autoAcceptGate";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { isGridBeatPending } from "@/features/editor/beat/gridBeatMutationQueue";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { getSceneVersion } from "@/features/tree/api";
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

async function later() {
  const button = await screen.findByRole("button", {
    name: i18next.t("inlineAi.defer"),
  });
  await act(async () => fireEvent.click(button));
}

async function notifyProposal(scene: TreeNodeData, stagingId: string) {
  try {
    await act(() =>
      processExternalEventsForTest(
        [
          {
            id: 1,
            eventUid: "proposal",
            projectId: scene.projectId,
            sceneId: scene.id,
            domain: "prose",
            opType: "prose.propose",
            entityType: "prose_staging",
            entityId: stagingId,
            payload: "{}",
            sessionId: "external",
            sequence: 1,
            timestamp: Date.now(),
            prevHash: "0",
            hash: "1",
          },
        ],
        scene.projectId,
      ),
    );
  } finally {
    stopExternalWriteFeed();
  }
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
  propose: (mode: "insert" | "append", id: string) => { stagingId: string };
  freshProposal: () => { stagingId: string };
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

  async function holdSceneRead() {
    const read = holdFinalRead();
    act(() => staging().requestResurface(scene.id));
    await waitFor(() => expect(read.entered).toHaveBeenCalledTimes(2));
    return read;
  }

  it.each(["読込中", "読込前"])(
    "中央の Grid なし: %sに別場面の追記が枠に入っても照合した提案を表示",
    async (order) => {
      const other = addOtherScene();
      render(<EditorFrame />);
      await ready(scene.id);
      const p = freshProposal();
      if (order === "読込前") {
        setAutoApplyUnapplied(p.stagingId, true);
        propose("append", other.id);
      }
      const read = await holdSceneRead();
      if (order === "読込中") propose("append", other.id);
      expect(staging().pending?.sceneId).toBe(other.id);
      await act(async () => read.release());
      await waitFor(() => expect(ai().stagingId).toBe(p.stagingId));
      expect(starts).toHaveBeenCalledOnce();
      expect(staging().pending).toBeNull();
    },
  );

  it.each(["Grid 入力中", "Grid 取消後", "Grid 入力中・先着通知なし"])(
    "中央の最終 DB 照合が%sに完了しても、閉じた別場面の追記を残し両方を一度ずつ表示",
    async (order) => {
      const other = addOtherScene();
      const center = render(<EditorFrame />);
      await ready(scene.id);
      act(() =>
        useSettingsStore.getState().set("ai.autoAcceptBodyProposals", "true"),
      );
      const grid = await add(scene);
      grid.change();
      const p = freshProposal();
      const read = await holdSceneRead();
      if (order !== "Grid 入力中・先着通知なし") {
        await notifyProposal(scene, p.stagingId);
        expect(isAutoApplyUnapplied(p.stagingId)).toBe(true);
      }
      expect(staging().pending).toBeNull();
      const q = propose("append", other.id);
      expect(staging().pending).toBe(q);
      if (order === "Grid 取消後") grid.cancel();
      expect(isGridBeatPending(scene.id)).toBe(order !== "Grid 取消後");
      await act(async () => read.release());
      if (order !== "Grid 取消後") grid.cancel();
      expect(staging().pending).toBe(q);
      expect(isAutoApplyUnapplied(p.stagingId)).toBe(true);
      expect(isAutoApplyUnapplied(q.stagingId)).toBe(false);
      expect(starts).not.toHaveBeenCalled();
      center.unmount();
      expect(await isAutoAcceptEnabled(scene.projectId)).toBe(true);
      expect(await getSceneVersion(other.id)).toBe(0);
      for (const [id, proposal] of [
        [other.id, q],
        [scene.id, p],
      ] as const) {
        useTabStore.getState().ensureTab(id);
        useTreeStore.getState().setActiveScene(id);
        const view = render(<EditorFrame />);
        await waitFor(() => expect(ai().stagingId).toBe(proposal.stagingId));
        expect(editor(id)?.getText()).toContain(
          id === other.id ? "_" : "fresh",
        );
        expect(staging().pending).toBeNull();
        await later();
        view.unmount();
      }
      expect(starts).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["Grid なし", "別場面の Grid 入力中"])(
    "中央の二場面: %s、最終 DB 照合中の提案を一度だけ表示",
    async (order) => {
      const other = addOtherScene();
      useTabStore.getState().openInSecondaryGroup(other.id);
      render(<EditorFrame />);
      await ready(scene.id);
      await ready(other.id);
      const grid = order === "Grid なし" ? null : await add(other);
      grid?.change();
      freshProposal();
      const read = holdFinalRead();
      act(() => staging().requestResurface(scene.id));
      await waitFor(() => expect(read.entered).toHaveBeenCalledTimes(2));
      expect(starts).not.toHaveBeenCalled();
      propose("insert", other.id);
      await act(async () => read.release());
      if (!grid) {
        expect(ai().stagingId).toBe(`proposal-${other.id}`);
        expect(starts).toHaveBeenCalledOnce();
        expect(editor(other.id)?.getText()).toContain("_");
        expect(editor(scene.id)?.getText()).toBe("Seed");
        await later();
      }
      await waitFor(() => expect(ai().stagingId).toBe(`proposal-${scene.id}`));
      expect(editor(scene.id)?.getText()).toContain("fresh");
      expect(editor(other.id)?.getText()).toBe("Other");
      await later();
      expect(starts).toHaveBeenCalledTimes(grid ? 1 : 2);
      expect(editor(scene.id)?.getText()).toBe("Seed");
      expect(ai().status).toBe("idle");
      grid?.cancel();
    },
  );
}
