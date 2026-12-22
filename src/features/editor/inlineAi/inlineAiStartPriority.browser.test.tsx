import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { loadLatestProposedProse } from "@/features/agent-writes/prose";
import {
  useProseStagingStore as store,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import { EditorPane } from "../EditorPane";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  saveDocument,
} from "../editorSaveRegistry";
import { useEditorStore } from "../editorStore";
import type { SaveSceneBodyBundlePayload } from "../sceneBodyBundleApi";
import { repairTabGroups } from "../tabGroupInvariant";
import { useTabStore } from "../tabStore";
import { getSplitSceneEditors } from "./editorDocumentRegistry";
import { isReorderActiveInEditor } from "../reorder/ReorderInteractionExtension";
import { useAgentProseStaging } from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";
import { useInlineAiStore } from "./inlineAiStore";
import { proseRevertWatch } from "./proseRevertWatch";

vi.mock("../tabGroupInvariant", { spy: true });
vi.mock("../editorSaveRegistry", { spy: true });
vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: vi.fn(),
}));

const { generateInlineAi } = vi.hoisted(() => ({
  generateInlineAi: vi.fn(async () => ({
    text: "",
    model: "test",
    stopReason: "end",
    promptText: "",
  })),
}));
vi.mock("./inlineAiApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inlineAiApi")>()),
  generateInlineAi,
}));
vi.mock("@/features/settings/hooks/useEditorSettings", async (original) => {
  const actual =
    await original<
      typeof import("@/features/settings/hooks/useEditorSettings")
    >();
  return {
    ...actual,
    useEditorSettings: () => ({
      ...actual.useEditorSettings(),
      autoSaveDelay: 60_000,
    }),
  };
});
vi.mock(
  "@/features/revision/autoRevisionScheduler",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/revision/autoRevisionScheduler")
    >()),
    scheduleAutoRevision: vi.fn(() => false),
  }),
);
vi.mock("../useEditorPaneSave", async (original) => {
  const actual = await original<typeof import("../useEditorPaneSave")>();
  return {
    ...actual,
    useEditorPaneSave: (
      ...args: Parameters<typeof actual.useEditorPaneSave>
    ) => {
      const save = actual.useEditorPaneSave(...args);
      return {
        ...save,
        prepareSave: (canSave?: () => boolean) => {
          prepareSaveCalled();
          const waiting = saveWait;
          if (waiting)
            waiting.holdAtPrepare = state().reproposalHold?.stagingId;
          const result = save.prepareSave(canSave);
          if (!waiting || typeof result === "string") return result;
          return result.then(async (prepared) => {
            waiting.settled.release();
            await waiting.reply.promise;
            if (waiting.outcome === "reject")
              throw new Error("保存の応答を拒否");
            return waiting.outcome ?? prepared;
          });
        },
      };
    },
  };
});

const proposal: PendingProseProposal = {
  sceneId: "scene-priority",
  stagingId: "proposal-priority",
  text: "白い鳥が飛び立った。",
  mode: "insert",
};
const scope = {
  sceneId: proposal.sceneId,
  documentKey: encodeDocumentKey(
    documentKeyForEditor("scene", proposal.sceneId),
  ),
  projectionKey: null,
  groupIndex: null,
};
const state = store.getState;
const load = vi.mocked(loadLatestProposedProse);
const prepareSaveCalled = vi.fn();

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let saveWait:
  | {
      settled: ReturnType<typeof gate>;
      reply: ReturnType<typeof gate>;
      holdAtPrepare?: string;
      outcome?: "failed" | "deferred" | "reject";
    }
  | undefined;

afterEach(() => {
  cleanup();
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  state().reproposalHold?.release("left-scene");
  store.setState(store.getInitialState(), true);
  useInlineAiStore.getState().reset();
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  load.mockReset();
  generateInlineAi.mockClear();
  prepareSaveCalled.mockClear();
  saveWait?.reply.release();
  saveWait = undefined;
  vi.mocked(repairTabGroups).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { title: "保持の解除", otherNotice: false },
  { title: "別場面の通知と保持の解除", otherNotice: true },
])(
  "取得前に始めた再読は$title の後に一度表示される",
  async ({ otherNotice }) => {
    seedWritableProject();
    const editor = new Editor({ extensions: [StarterKit] });
    const shown: (string | null)[] = [];
    const stopWatching = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown") {
        shown.push(next.stagingId);
      }
    });
    const reading = gate();
    const reply = gate();
    load.mockResolvedValueOnce(null).mockResolvedValueOnce(proposal);
    load.mockImplementationOnce(async () => {
      reading.release();
      await reply.promise;
      return proposal;
    });
    const { unmount } = renderHook(() => {
      const ai = useInlineAiDiff(editor);
      useAgentProseStaging(editor, proposal.sceneId, ai);
    });
    try {
      act(() => {
        const previous = acquireReproposalPriority(scope, proposal.stagingId);
        expect(previous).not.toBeNull();
        previous!.release("normal-save");
        state().requestResurface(proposal.sceneId);
      });
      await reading.promise;
      act(() => {
        if (otherNotice) state().requestResurface("other-scene");
        state().enqueue(proposal);
        const hold = acquireReproposalPriority(scope, proposal.stagingId);
        expect(hold).not.toBeNull();
        hold!.release("normal-save");
      });
      await act(async () => reply.release());
      expect(load).toHaveBeenCalledTimes(3);
      expect(shown).toEqual([proposal.stagingId]);
    } finally {
      unmount();
      reply.release();
      stopWatching();
      editor.destroy();
    }
  },
);

const nextProposal = {
  ...proposal,
  stagingId: "proposal-next",
  text: "次の場面を書いた。",
};
const originalText = "窓が開いていた。";
const projectId = "project-priority";

async function acceptProposal(split = false) {
  const reply = gate();
  const requested = gate();
  const writes: string[] = [];
  const holdsAtWrite: (string | undefined)[] = [];
  let status = "proposed";
  const initialContent = JSON.stringify({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: originalText }] },
    ],
  });
  let body = {
    content: initialContent,
    version: 0,
    updatedAt: "2026-12-22T00:00:00.000Z",
    sourceUri: null,
    projectId,
    unplacedBeatsDoc: "[]",
  };
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (command === "db_execute") {
        const sql = args?.sql as string;
        if (
          sql.includes('from "tree_nodes"') &&
          (args?.params as unknown[])[0] === scope.sceneId
        ) {
          if (sql.startsWith('select "version" from'))
            return { ok: true, value: { rows: [[body.version]] } };
          if (
            sql.startsWith(
              'select "content", "unplaced_beats_doc", "project_id", "version"',
            )
          )
            return {
              ok: true,
              value: {
                rows: [
                  [
                    body.content,
                    body.unplacedBeatsDoc,
                    projectId,
                    body.version,
                  ],
                ],
              },
            };
          if (
            sql.startsWith(
              'select "version", "content", "unplaced_beats_doc", "source_uri", "updated_at"',
            )
          )
            return {
              ok: true,
              value: {
                rows: [
                  [
                    body.version,
                    body.content,
                    body.unplacedBeatsDoc,
                    body.sourceUri,
                    body.updatedAt,
                  ],
                ],
              },
            };
          if (sql.startsWith('select "id", "node_type", "context_mode"'))
            return {
              ok: true,
              value: { rows: [[scope.sceneId, "scene", null]] },
            };
        }
        return { ok: true, value: { rows: [] } };
      }
      const apply = command === "agent_apply_prose_stage";
      const revert = command === "agent_revert_prose_stage";
      if (apply || revert || command === "save_scene_body_bundle") {
        writes.push(command);
        const request = args?.payload as {
          body: SaveSceneBodyBundlePayload;
          stagingId: string;
        };
        const payload =
          apply || revert
            ? request.body
            : (args?.payload as SaveSceneBodyBundlePayload);
        if (apply || revert)
          expect(request.stagingId).toBe(nextProposal.stagingId);
        expect(payload.baseVersion).toBe(body.version);
        if (apply) status = "accepted";
        if (revert) {
          holdsAtWrite.push(state().reproposalHold?.stagingId);
          requested.release();
          await reply.promise;
          status = "proposed";
        }
        body = {
          ...body,
          version: body.version + 1,
          content: payload.contentJson,
          updatedAt: payload.updatedAt,
        };
        return {
          ok: true,
          value: {
            contentVersion: body.version,
            contentUpdatedAt: body.updatedAt,
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            foreshadowRows: [],
            dbTransactionCount: 1,
          },
        };
      }
      return {
        ok: true,
        value:
          command === "list_annotations_for_scene" ? { annotations: [] } : [],
      };
    },
  });
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/priority.gdx", openRevision: 1 });
  seedWritableProject();
  const scene = makeNodeData({ id: scope.sceneId, projectId });
  useTreeStore.setState({
    projectId,
    nodes: [scene],
    scenes: [scene],
    activeSceneId: scene.id,
  });
  useTabStore.getState().openPinned(scene.id);
  load
    .mockResolvedValue(null)
    .mockResolvedValueOnce(nextProposal)
    .mockResolvedValueOnce(nextProposal);
  const { unmount } = render(
    <EditorPane
      nodeId={scene.id}
      contentType="scene"
      groupIndex={0}
      inputProjectionAuthority={split ? "workspace" : "standalone"}
      onFocus={() => {}}
    />,
  );
  const button = await screen.findByRole("button", { name: /^反映/ });
  load.mockClear();
  await act(async () => fireEvent.click(button));
  await waitFor(() => {
    expect(proseRevertWatch.get(scene.id)?.stagingId).toBe(
      nextProposal.stagingId,
    );
    expect(load).toHaveBeenCalledTimes(1);
  });
  expect(status).toBe("accepted");
  const editor = useEditorStore.getState().editor!;
  return {
    editor,
    reply,
    requested,
    writes,
    holdsAtWrite,
    unmount,
    data: () => ({ status, body }),
  };
}

async function pressGenerate(editor: Editor) {
  editor.view.dom.focus();
  await userEvent.keyboard("{Control>}{Shift>}[Space]{/Shift}{/Control}");
  const input = await screen.findByPlaceholderText(
    i18next.t("inlineAi.additionalPrompt"),
  );
  await waitFor(() => expect(input).toHaveFocus());
  await userEvent.keyboard("{Enter}");
}

async function keyStart(editor: Editor) {
  editor.view.dom.focus();
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(editor.state.doc.textContent).toBe(originalText);
  const undone = JSON.stringify(editor.state.doc.toJSON());
  await pressGenerate(editor);
  return undone;
}

function watchStartRechecks() {
  const timer = vi.spyOn(window, "setTimeout");
  return async () => {
    timer.mockClear();
    await waitFor(() => {
      const rechecks = timer.mock.calls.filter(
        ([callback, delay]) =>
          typeof callback === "function" &&
          callback.name === "check" &&
          delay === 50,
      );
      expect(rechecks.length).toBeGreaterThanOrEqual(2);
    });
  };
}

it.each([true, false])(
  "単一ペインのキー操作で取消と最新の再読を一度表示する（受取登録済み=%s）",
  async (connected) => {
    const pane = await acceptProposal();
    const paneScope = {
      ...scope,
      groupIndex: 0 as const,
      projectionKey: document.querySelector<HTMLElement>(
        "[data-editor-target-projection-key]",
      )!.dataset.editorTargetProjectionKey!,
    };
    const shown: (string | null)[] = [];
    const unsubscribe = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown")
        shown.push(next.stagingId);
    });
    const oldRead = gate();
    const oldReply = gate();
    const initialRead = gate();
    const initialReply = gate();
    const latestRead = gate();
    const latestReply = gate();
    try {
      if (connected)
        acquireReproposalPriority(paneScope, proposal.stagingId)!.release(
          "normal-save",
        );
      load
        .mockResolvedValueOnce(proposal)
        .mockImplementationOnce(async () => {
          oldRead.release();
          await oldReply.promise;
          return proposal;
        })
        .mockImplementationOnce(async () => {
          initialRead.release();
          await initialReply.promise;
          return nextProposal;
        })
        .mockImplementationOnce(async () => {
          latestRead.release();
          await latestReply.promise;
          return nextProposal;
        });
      act(() => state().requestResurface(scope.sceneId));
      await oldRead.promise;
      const waiting = { settled: gate(), reply: gate() };
      saveWait = waiting;
      const undone = await keyStart(pane.editor);
      await pane.requested.promise;
      expect(saveWait.holdAtPrepare).toBe(nextProposal.stagingId);
      expect(pane.holdsAtWrite).toEqual([nextProposal.stagingId]);
      const hold = state().reproposalHold!;
      expect(hold.scope).toEqual(paneScope);
      const handOff = vi.spyOn(hold, "handOff");
      await act(async () => pane.reply.release());
      await initialRead.promise;
      if (connected) {
        await waiting.settled.promise;
        await act(async () => waiting.reply.release());
        await act(async () => oldReply.release());
        expect(shown).toEqual([]);
      }
      await act(async () => initialReply.release());
      await latestRead.promise;
      await act(async () => latestReply.release());
      await waiting.settled.promise;
      await act(async () => waiting.reply.release());
      await act(async () => oldReply.release());
      expect(shown).toEqual([nextProposal.stagingId]);
      expect(handOff).toHaveBeenCalledExactlyOnceWith(
        nextProposal,
        paneScope,
        2,
      );
      expect(handOff).toHaveReturnedWith({ ok: true });
      expect(state().lastReleaseReason).toBe("shown");
      expect(load).toHaveBeenCalledTimes(5);
      expect(pane.writes).toEqual([
        "agent_apply_prose_stage",
        "agent_revert_prose_stage",
      ]);
      expect(pane.data()).toMatchObject({
        status: "proposed",
        body: { content: undone },
      });
      expect(document.querySelector(".diff-add")).toHaveTextContent(
        nextProposal.text,
      );
      expect(generateInlineAi).not.toHaveBeenCalled();

      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "あとで" })),
      );
      pane.editor.view.dom.focus();
      await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
      expect(pane.editor.state.doc.textContent).toBe(originalText);
      await userEvent.keyboard("a");
      const edited = pane.editor.state.doc;
      await userEvent.keyboard("{Control>}z{/Control}");
      expect(pane.editor.state.doc.textContent).toBe(originalText);
      await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
      expect(pane.editor.state.doc.eq(edited)).toBe(true);
    } finally {
      pane.reply.release();
      oldReply.release();
      initialReply.release();
      latestReply.release();
      unsubscribe();
    }
  },
);

it.each([
  { title: "再読が null", reason: "no-target" },
  { title: "再読が reject", reason: "load-failed" },
  { title: "保持中に再確認を継続", reason: "no-target", recheck: true },
])(
  "単一ペインで$title の後に通常生成を一度表示する",
  async ({ reason, recheck }) => {
    const pane = await acceptProposal();
    prepareSaveCalled.mockClear();
    const error = vi.spyOn(toast, "error");
    const info = vi.spyOn(toast, "info");
    const shown: (string | null)[] = [];
    const unsubscribe = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown")
        shown.push(next.stagingId);
    });
    const reading = gate();
    const readReply = gate();
    const waiting = { settled: gate(), reply: gate() };
    saveWait = waiting;
    const waitForRechecks = recheck ? watchStartRechecks() : undefined;
    load
      .mockResolvedValueOnce(nextProposal)
      .mockImplementationOnce(async () => {
        reading.release();
        await readReply.promise;
        if (reason === "load-failed") throw new Error("再読に失敗");
        return null;
      });
    try {
      const pressedAt = Date.now();
      await keyStart(pane.editor);
      await pane.requested.promise;
      await act(async () => pane.reply.release());
      await reading.promise;
      await waiting.settled.promise;
      await act(async () => waiting.reply.release());
      await waitForRechecks?.();
      expect(state().reproposalHold?.stagingId).toBe(nextProposal.stagingId);
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(shown).toEqual([]);

      await act(async () => readReply.release());
      expect(state().lastReleaseReason).toBe(reason);
      await waitFor(() => expect(shown).toEqual([null]));
      expect(Date.now() - pressedAt).toBeLessThan(10_000);
      expect(generateInlineAi).toHaveBeenCalledOnce();
      expect(prepareSaveCalled).toHaveBeenCalledOnce();
      expect(error).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    } finally {
      pane.reply.release();
      waiting.reply.release();
      readReply.release();
      unsubscribe();
    }
  },
);

it.each([
  { outcome: "failed", reason: "save-failed", redisplay: false },
  { outcome: "deferred", reason: "normal-save", redisplay: true },
  { outcome: "reject", reason: "save-failed", redisplay: false },
] as const)(
  "非同期の保存応答が $outcome なら保持を一度解除し、通常生成を始めない",
  async ({ outcome, reason, redisplay }) => {
    const pane = await acceptProposal();
    prepareSaveCalled.mockClear();
    const waiting = { settled: gate(), reply: gate(), outcome };
    saveWait = waiting;
    const readReply = gate();
    const preview = redisplay ? nextProposal : null;
    load
      .mockImplementationOnce(async () => {
        await readReply.promise;
        return preview;
      })
      .mockResolvedValueOnce(preview);
    const shown: (string | null)[] = [];
    const stopWatchingDisplay = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown") {
        shown.push(next.stagingId);
      }
    });
    let releases = 0;
    const stopWatchingHold = store.subscribe((next, previous) => {
      if (previous.reproposalHold && !next.reproposalHold) {
        releases++;
        readReply.release();
      }
    });
    try {
      await keyStart(pane.editor);
      await pane.requested.promise;
      await act(async () => pane.reply.release());
      await waiting.settled.promise;
      expect(state().reproposalHold?.stagingId).toBe(nextProposal.stagingId);
      await act(async () => waiting.reply.release());

      await waitFor(() => expect(state().lastReleaseReason).toBe(reason));
      if (redisplay)
        await waitFor(() => expect(shown).toEqual([nextProposal.stagingId]));
      else expect(shown).toEqual([]);
      expect(releases).toBe(1);
      expect(prepareSaveCalled).toHaveBeenCalledOnce();
      expect(generateInlineAi).not.toHaveBeenCalled();
    } finally {
      pane.reply.release();
      waiting.reply.release();
      readReply.release();
      stopWatchingDisplay();
      stopWatchingHold();
    }
  },
);

async function splitPane() {
  const pane = await acceptProposal(true);
  // 同じ場面を両面に表示する条件だけを固定する。
  vi.mocked(repairTabGroups).mockImplementation((_prev, next) => next);
  act(() => {
    useTabStore.setState({
      secondaryTabs: useTabStore.getState().tabs,
      secondaryActiveTabId: scope.sceneId,
      secondaryGroupOpen: true,
      activeGroupIndex: 0,
    });
  });
  const peer = render(
    <EditorPane
      nodeId={scope.sceneId}
      contentType="scene"
      groupIndex={1}
      inputProjectionAuthority="workspace"
      onFocus={() => {}}
    />,
  );
  await waitFor(() =>
    expect(getSplitSceneEditors(scope.documentKey)).toHaveLength(2),
  );
  vi.mocked(saveDocument).mockClear();
  return { pane, peer };
}

it.each(["解放", "開始元の離脱"])(
  "分割の deferred は別場面の保持を待つ（%s）",
  async (end) => {
    const { pane } = await splitPane();
    const sceneId = "other-scene";
    const hold = acquireReproposalPriority(
      {
        ...scope,
        sceneId,
        documentKey: encodeDocumentKey(documentKeyForEditor("scene", sceneId)),
      },
      proposal.stagingId,
    )!;
    const error = vi.spyOn(toast, "error");
    await pressGenerate(pane.editor);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(saveDocument).not.toHaveBeenCalled();
    expect(generateInlineAi).not.toHaveBeenCalled();
    if (end === "開始元の離脱") pane.unmount();
    expect(state().reproposalHold).toBe(hold);
    act(() => hold.release("normal-save"));
    if (end === "解放") {
      await waitFor(() => expect(generateInlineAi).toHaveBeenCalledOnce());
      expect(saveDocument).toHaveBeenCalledOnce();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(saveDocument).not.toHaveBeenCalled();
    }
    expect(error).not.toHaveBeenCalled();
    expect(pane.writes).toEqual(["agent_apply_prose_stage"]);
  },
);

it.each([
  "shown",
  "no-target",
  "load-failed",
  "suppressed",
  "superseded",
  "normal-save",
  "scope-changed",
  "expired",
] as const)(
  "分割の保持終了: %s",
  async (reason) => {
    const { pane } = await splitPane();
    const error = vi.spyOn(toast, "error");
    const info = vi.spyOn(toast, "info");
    const read = gate();
    load
      .mockResolvedValueOnce(nextProposal)
      .mockImplementationOnce(async () => {
        await read.promise;
        if (reason === "load-failed") throw new Error("再読に失敗");
        return reason === "shown" ? nextProposal : null;
      });
    try {
      await keyStart(pane.editor);
      await pane.requested.promise;
      const hold = state().reproposalHold!;
      await act(async () => pane.reply.release());
      expect(state().reproposalHold).toBe(hold);
      expect(generateInlineAi).not.toHaveBeenCalled();
      if (reason === "superseded") {
        act(() => state().enqueue({ ...proposal, sceneId: "other-scene" }));
      } else if (
        reason === "suppressed" ||
        reason === "normal-save" ||
        reason === "scope-changed"
      ) {
        act(() => hold.release(reason));
      } else if (reason === "expired") {
        await waitFor(() => expect(state().reproposalHold).toBeNull(), {
          timeout: 11_000,
        });
      }
      await act(async () => read.release());
      await waitFor(() => expect(state().lastReleaseReason).toBe(reason));
      expect(state().reproposalHold).toBeNull();
      if (
        reason === "shown" ||
        reason === "scope-changed" ||
        reason === "expired"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(generateInlineAi).not.toHaveBeenCalled();
        if (reason === "shown")
          expect(useInlineAiStore.getState().stagingId).toBe(
            nextProposal.stagingId,
          );
      } else {
        await waitFor(() => expect(generateInlineAi).toHaveBeenCalledOnce());
        expect(useInlineAiStore.getState().activeEditor).toBe(pane.editor);
        expect(useInlineAiStore.getState().stagingId).toBeNull();
      }
      if (reason === "expired")
        expect(error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("inlineAi.saveNotConfirmed"),
        );
      else expect(error).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
      if (reason !== "shown") expect(saveDocument).toHaveBeenCalledOnce();
      expect(pane.writes).toEqual([
        "agent_apply_prose_stage",
        "agent_revert_prose_stage",
      ]);
    } finally {
      pane.reply.release();
      read.release();
    }
  },
  15_000,
);

it("分割で保持を取得しない通常の保存失敗は一度通知する", async () => {
  const { pane } = await splitPane();
  const error = vi.spyOn(toast, "error");
  vi.mocked(saveDocument).mockRejectedValueOnce(new Error("保存に失敗"));
  await pressGenerate(pane.editor);
  await waitFor(() =>
    expect(error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("inlineAi.splitStartFailed.save"),
    ),
  );
  expect(generateInlineAi).not.toHaveBeenCalled();
  expect(saveDocument).toHaveBeenCalledOnce();
});

it("分割で保持の解放待ちに選択を変えたら一度通知する", async () => {
  const { pane } = await splitPane();
  const error = vi.spyOn(toast, "error");
  const read = gate();
  load.mockImplementationOnce(async () => {
    await read.promise;
    return null;
  });
  try {
    await keyStart(pane.editor);
    await pane.requested.promise;
    await act(async () => pane.reply.release());
    expect(state().reproposalHold?.stagingId).toBe(nextProposal.stagingId);
    act(() => {
      pane.editor.commands.setTextSelection(
        pane.editor.state.selection.from === 1 ? 2 : 1,
      );
    });
    await waitFor(() =>
      expect(error).toHaveBeenCalledExactlyOnceWith(
        i18next.t("inlineAi.splitStartFailed.changed"),
      ),
    );
    expect(state().reproposalHold).toBeNull();
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(saveDocument).toHaveBeenCalledOnce();
  } finally {
    pane.reply.release();
    read.release();
  }
});

it("分割で保存後の保持の解放待ちに相手ペインへ打鍵したら一度通知する", async () => {
  const { pane } = await splitPane();
  const peer = getSplitSceneEditors(scope.documentKey).find(
    (editor) => editor !== pane.editor,
  )!;
  const error = vi.spyOn(toast, "error");
  const read = gate();
  load.mockImplementationOnce(async () => {
    await read.promise;
    return null;
  });
  try {
    await keyStart(pane.editor);
    await pane.requested.promise;
    await act(async () => pane.reply.release());
    expect(state().reproposalHold?.stagingId).toBe(nextProposal.stagingId);
    peer.view.dom.focus();
    // 打鍵が開始元へ写る次のフレームより先に、保存済みの両面を再照合する。
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    await userEvent.keyboard("a");
    expect(peer.state.doc.textContent).toContain("a");
    expect(pane.editor.state.doc.textContent).toBe(originalText);
    await waitFor(() => expect(state().lastReleaseReason).toBe("save-failed"));
    expect(state().reproposalHold).toBeNull();
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(saveDocument).toHaveBeenCalledOnce();
    expect(pane.writes).toEqual([
      "agent_apply_prose_stage",
      "agent_revert_prose_stage",
    ]);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("inlineAi.splitStartFailed.save"),
    );
  } finally {
    pane.reply.release();
    read.release();
  }
});

it("分割で保存の決着より先に再提示しても開始側は通知しない", async () => {
  const { pane } = await splitPane();
  const error = vi.spyOn(toast, "error");
  const info = vi.spyOn(toast, "info");
  const saved = gate();
  const reply = gate();
  // 一度だけ開始側の応答を止め、実際の保存と再提示側の確認は通す。
  vi.mocked(saveDocument).mockImplementationOnce(async (...args) => {
    await saveDocument(...args);
    saved.release();
    await reply.promise;
  });
  const shown: (string | null)[] = [];
  const unsubscribe = useInlineAiStore.subscribe((next, previous) => {
    if (next.status === "diffShown" && previous.status !== "diffShown")
      shown.push(next.stagingId);
  });
  load.mockResolvedValueOnce(nextProposal).mockImplementationOnce(async () => {
    await saved.promise;
    return nextProposal;
  });
  try {
    await keyStart(pane.editor);
    await pane.requested.promise;
    await act(async () => pane.reply.release());
    await waitFor(() => expect(state().lastReleaseReason).toBe("shown"));
    expect(state().reproposalHold).toBeNull();
    await act(async () => reply.release());
    expect(shown).toEqual([nextProposal.stagingId]);
    expect(pane.writes).toEqual([
      "agent_apply_prose_stage",
      "agent_revert_prose_stage",
    ]);
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  } finally {
    pane.reply.release();
    saved.release();
    reply.release();
    unsubscribe();
  }
});

it("分割で保持の解放待ちに別の生成が始まっても通知しない", async () => {
  const { pane } = await splitPane();
  const error = vi.spyOn(toast, "error");
  const info = vi.spyOn(toast, "info");
  const read = gate();
  load.mockResolvedValueOnce(nextProposal).mockImplementationOnce(async () => {
    await read.promise;
    return nextProposal;
  });
  try {
    await keyStart(pane.editor);
    await pane.requested.promise;
    await act(async () => pane.reply.release());
    expect(state().reproposalHold?.stagingId).toBe(nextProposal.stagingId);
    await act(async () => {
      useInlineAiStore.setState({ status: "generating", sessionId: "other" });
      read.release();
    });
    await waitFor(() => expect(state().lastReleaseReason).toBe("suppressed"));
    expect(state().reproposalHold).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(saveDocument).toHaveBeenCalledOnce();
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  } finally {
    pane.reply.release();
    read.release();
  }
});

it("分割の保持終了: save-failed", async () => {
  const { pane } = await splitPane();
  const error = vi.spyOn(toast, "error");
  const info = vi.spyOn(toast, "info");
  vi.mocked(saveDocument).mockRejectedValueOnce(new Error("保存に失敗"));
  await keyStart(pane.editor);
  await waitFor(() => expect(state().lastReleaseReason).toBe("save-failed"));
  expect(state().reproposalHold).toBeNull();
  expect(generateInlineAi).not.toHaveBeenCalled();
  expect(saveDocument).toHaveBeenCalledOnce();
  expect(pane.writes).toEqual(["agent_apply_prose_stage"]);
  expect(error).not.toHaveBeenCalled();
  expect(info).not.toHaveBeenCalled();
});

it("分割の相手が離れても保持を再照合し、対象なしなら一度生成する", async () => {
  const { pane, peer } = await splitPane();
  const read = gate();
  load.mockImplementationOnce(async () => {
    await read.promise;
    return null;
  });
  try {
    await keyStart(pane.editor);
    await pane.requested.promise;
    const hold = state().reproposalHold!;
    peer.unmount();
    act(() => useTabStore.setState({ secondaryGroupOpen: false }));
    await act(async () => pane.reply.release());
    expect(state().reproposalHold).toBe(hold);
    expect(generateInlineAi).not.toHaveBeenCalled();
    await act(async () => read.release());
    await waitFor(() => expect(generateInlineAi).toHaveBeenCalledOnce());
    expect(state().lastReleaseReason).toBe("no-target");
    expect(saveDocument).toHaveBeenCalledTimes(2);
    expect(pane.writes).toEqual([
      "agent_apply_prose_stage",
      "agent_revert_prose_stage",
    ]);
  } finally {
    pane.reply.release();
    read.release();
  }
});

it.each(["相手", "開始元"])(
  "同じ場面の分割表示で%sが離れたときの再提示",
  async (leaving) => {
    const { pane, peer } = await splitPane();
    const read = gate();
    load.mockImplementation(async () => {
      await read.promise;
      return nextProposal;
    });
    const shown: (string | null)[] = [];
    const unsubscribe = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown")
        shown.push(next.stagingId);
    });
    try {
      await keyStart(pane.editor);
      await pane.requested.promise;
      expect(pane.holdsAtWrite).toEqual([nextProposal.stagingId]);
      const hold = state().reproposalHold!;
      expect(hold.scope.groupIndex).toBe(0);
      expect(saveDocument).toHaveBeenCalledOnce();
      if (leaving === "相手") {
        await pressGenerate(pane.editor);
        expect(saveDocument).toHaveBeenCalledOnce();
        peer.unmount();
        act(() => useTabStore.setState({ secondaryGroupOpen: false }));
      }
      await act(async () => pane.reply.release());
      expect(saveDocument).toHaveBeenCalledTimes(leaving === "相手" ? 2 : 1);
      expect(state().reproposalHold).toBe(hold);
      expect(shown).toEqual([]);
      if (leaving === "開始元") {
        pane.unmount();
        expect(state().reproposalHold).toBeNull();
        expect(state().lastReleaseReason).toBe("left-scene");
      }
      await act(async () => read.release());
      if (leaving === "相手") {
        await waitFor(() => expect(shown).toEqual([nextProposal.stagingId]));
        expect(state().lastReleaseReason).toBe("shown");
        expect(saveDocument).toHaveBeenCalledTimes(2);
      } else expect(shown).toEqual([]);
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(state().reproposalHold).toBeNull();
      expect(pane.writes).toEqual([
        "agent_apply_prose_stage",
        "agent_revert_prose_stage",
      ]);
    } finally {
      pane.reply.release();
      read.release();
      unsubscribe();
    }
  },
);

it("別場面の保持中は保存済みの場面でも通常生成を待つ", async () => {
  const pane = await acceptProposal();
  prepareSaveCalled.mockClear();
  const waitForRechecks = watchStartRechecks();
  const sceneId = "other-scene";
  const hold = acquireReproposalPriority(
    {
      ...scope,
      sceneId,
      documentKey: encodeDocumentKey(documentKeyForEditor("scene", sceneId)),
    },
    proposal.stagingId,
  );
  expect(hold).not.toBeNull();
  await pressGenerate(pane.editor);
  await waitForRechecks();
  expect(state().reproposalHold).toBe(hold);
  expect(prepareSaveCalled).not.toHaveBeenCalled();
  expect(generateInlineAi).not.toHaveBeenCalled();

  act(() => hold!.release("normal-save"));
  await waitFor(() => expect(generateInlineAi).toHaveBeenCalledOnce());
  expect(prepareSaveCalled).toHaveBeenCalledOnce();
  expect(pane.writes).toEqual(["agent_apply_prose_stage"]);
});

it("別の提案が待機中なら通常の取消保存を使う", async () => {
  const pane = await acceptProposal();
  const pending = { ...proposal, sceneId: "other-scene" };
  try {
    act(() => state().enqueue(pending));
    const undone = await keyStart(pane.editor);
    await pane.requested.promise;
    expect(pane.holdsAtWrite).toEqual([undefined]);
    expect(state().pending).toBe(pending);
    expect(state().reproposalHold).toBeNull();
    await act(async () => pane.reply.release());
    expect(pane.data()).toMatchObject({
      status: "proposed",
      body: { content: undone },
    });
  } finally {
    await act(async () => pane.reply.release());
  }
});

it.each([
  { title: "別場面の通知", nextScene: false, otherScene: true },
  { title: "同じ場面の通知", nextScene: true, otherScene: false },
  { title: "同じ場面と別場面の通知", nextScene: true, otherScene: true },
])(
  "再読中に$title が来ても同じ場面の最新の再読を一度表示する",
  async ({ nextScene, otherScene }) => {
    seedWritableProject();
    const editor = new Editor({ extensions: [StarterKit] });
    const shown: (string | null)[] = [];
    const stopWatching = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown") {
        shown.push(next.stagingId);
      }
    });
    const reading = gate();
    const reply = gate();
    const nextReading = gate();
    const nextReply = gate();
    load
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(proposal)
      .mockImplementationOnce(async () => {
        reading.release();
        await reply.promise;
        return proposal;
      })
      .mockResolvedValueOnce(proposal)
      .mockImplementationOnce(async () => {
        nextReading.release();
        await nextReply.promise;
        return proposal;
      });
    const { unmount } = renderHook(() => {
      const ai = useInlineAiDiff(editor);
      useAgentProseStaging(editor, proposal.sceneId, ai);
    });
    try {
      const hold = acquireReproposalPriority(scope, proposal.stagingId)!;
      const handOff = vi.spyOn(hold, "handOff");
      act(() => state().requestResurface(proposal.sceneId));
      await reading.promise;
      act(() => {
        if (nextScene) state().requestResurface(proposal.sceneId);
        if (otherScene) state().requestResurface("other-scene");
      });
      await act(async () => reply.release());
      if (nextScene) {
        await nextReading.promise;
        expect(shown).toEqual([]);
        expect(handOff).not.toHaveBeenCalled();
        await act(async () => nextReply.release());
      }
      expect(load).toHaveBeenCalledTimes(nextScene ? 5 : 3);
      expect(handOff).toHaveBeenCalledExactlyOnceWith(
        proposal,
        scope,
        nextScene ? 2 : 1,
      );
      expect(handOff).toHaveReturnedWith({ ok: true });
      expect(shown).toEqual([proposal.stagingId]);
      expect(state().lastReleaseReason).toBe("shown");
    } finally {
      unmount();
      reply.release();
      nextReply.release();
      stopWatching();
      editor.destroy();
    }
  },
);

it("分割の保存を待つ間に並べ替えが始まったら、生成は始めない（並べ替えが終わった後で押せば始まる）", async () => {
  const { pane } = await splitPane();
  const save = gate();
  vi.mocked(saveDocument).mockImplementationOnce(async () => {
    await save.promise;
  });
  try {
    await pressGenerate(pane.editor);
    await waitFor(() => expect(saveDocument).toHaveBeenCalled());
    pane.editor.view.dom.focus();
    await userEvent.keyboard("{Alt>}{Shift>}");
    expect(isReorderActiveInEditor(pane.editor)).toBe(true);
    save.release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(useInlineAiStore.getState().status).toBe("idle");
    await userEvent.keyboard("{/Shift}{/Alt}");
    expect(isReorderActiveInEditor(pane.editor)).toBe(false);
    await pressGenerate(pane.editor);
    await waitFor(() => expect(generateInlineAi).toHaveBeenCalledOnce());
  } finally {
    save.release();
    await userEvent.keyboard("{/Shift}{/Alt}");
  }
});

it("分割の保存を待つ間に、相手の画面で並べ替えが始まったら、生成は始めない", async () => {
  const { pane } = await splitPane();
  const peerEditor = getSplitSceneEditors(scope.documentKey).find(
    (editor) => editor !== pane.editor,
  )!;
  const save = gate();
  vi.mocked(saveDocument).mockImplementationOnce(async () => {
    await save.promise;
  });
  try {
    await pressGenerate(pane.editor);
    await waitFor(() => expect(saveDocument).toHaveBeenCalled());
    peerEditor.view.dom.focus();
    await userEvent.keyboard("{Alt>}{Shift>}");
    expect(isReorderActiveInEditor(peerEditor)).toBe(true);
    save.release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(useInlineAiStore.getState().status).toBe("idle");
  } finally {
    save.release();
    await userEvent.keyboard("{/Shift}{/Alt}");
  }
});
