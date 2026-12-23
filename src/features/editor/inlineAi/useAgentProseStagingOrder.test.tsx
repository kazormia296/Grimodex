// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { createProjectLifecycleRegistry } from "@/application/project/ProjectLifecycleRegistry";
import { registerProjectLifecycle } from "@/application/project/projectLifecycle";
import {
  isAutoApplyUnapplied,
  setAutoApplyUnapplied,
} from "@/features/agent-writes/autoAcceptGate";
import {
  useProseStagingStore as store,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import { executeTool } from "@/features/chat/agent/toolExecutors";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { reloadProjectData } from "@/features/project/reloadProjectData";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { debugLog } from "@/lib/debugLog";
import i18next from "@/lib/i18n";
import { seedWritableProject } from "@/test-utils/writableProject";
import { beginBeatStream } from "../beat/insertBeatStream";
import { documentKeyForEditor } from "../document/documentKey";
import {
  _resetDocumentSaveCoordinatorForTests,
  acquireExclusiveDocumentMutationLease,
  runCoordinatedDocumentSave,
} from "../document/documentSaveCoordinator";
import { useEditorSessionStore } from "../editorSessionStore";
import { repairTabGroups } from "../tabGroupInvariant";
import { useTabStore } from "../tabStore";
import { useInlineAiStore } from "./inlineAiStore";
import { useAgentProseStaging } from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("../tabGroupInvariant", { spy: true });
const h = vi.hoisted(() => ({
  save: vi.fn<() => Promise<void>>(),
  read: vi.fn<
    typeof import("@/features/agent-writes/prose").loadProposedProseById
  >(),
  latest:
    vi.fn<
      typeof import("@/features/agent-writes/prose").loadLatestProposedProse
    >(),
  propose: vi.fn(),
  discard: vi.fn(),
  grid: "",
  reorder: false,
}));
vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));
vi.mock("@/features/agent-writes/prose", () => ({
  agentProposeSceneBody: h.propose,
  loadProposedProseById: h.read,
  loadLatestProposedProse: h.latest,
  agentDiscardProseStage: h.discard,
}));
vi.mock("@/features/agent-writes/proseDeferral", () => ({
  isProseDeferred: async () => false,
  markProseDeferred: vi.fn(),
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ aiPolicy: "" }),
}));
vi.mock("@/features/ai-policy/parse", async (original) => ({
  ...(await original<typeof import("@/features/ai-policy/parse")>()),
  isBodyWriteDisabled: () => false,
}));
vi.mock("../editorSaveRegistry", async (original) => ({
  ...(await original<typeof import("../editorSaveRegistry")>()),
  saveDocument: h.save,
}));
vi.mock("../beat/gridBeatMutationQueue", async (original) => ({
  ...(await original<typeof import("../beat/gridBeatMutationQueue")>()),
  isGridBeatPending: (scene: string) => h.grid === scene,
}));
vi.mock("./sameDocumentReorder", () => ({
  isReorderActiveInSameDocument: () => h.reorder,
}));
vi.mock("./applyStagedProse", () => ({
  captureStagedProse: (
    editor: Editor,
    proposal: PendingProseProposal,
    sessionId: string,
  ) => ({ editor, proposal, sessionId }),
  applyStagedProse: async () => {
    useInlineAiStore.getState().reset();
    return "applied";
  },
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

const ai = useInlineAiStore.getState;
const state = store.getState;
const queue = (scene = "a") =>
  (state().queue?.[scene] ?? []).map((p) => p.stagingId);
const gate = () => state().gate?.["a"];
const key = documentKeyForEditor("scene", "a");
const dirty = (value = true) =>
  useEditorSessionStore.getState().setDocumentDirty(key, value);
const row = (stagingId: string, sceneId = "a"): PendingProseProposal => ({
  stagingId,
  sceneId,
  text: stagingId,
  mode: "append",
});
const rows = new Map<string, PendingProseProposal>();
const editors: Editor[] = [];
const shown: string[] = [];
const ports = {
  captureSave: () => null,
  isCurrentEditor: () => true,
  persist: vi.fn(),
  reload: vi.fn(),
};
const first = "inlineAi.proposalSaveNotConfirmed";
const paused = "inlineAi.proposalSavePaused";
const notices = () => vi.mocked(toast.error).mock.calls.map(([text]) => text);
const tick = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
function wait() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function saving() {
  dirty();
  const task = wait();
  h.save.mockReturnValueOnce(task.promise);
  return {
    done: () =>
      act(async () => {
        dirty(false);
        task.resolve();
      }),
    fail: () => act(async () => task.reject(new Error("save"))),
  };
}
function split(secondary = "a") {
  vi.mocked(repairTabGroups).mockImplementation((_prev, next) => next);
  const tab = { nodeId: "a", isPreview: false, contentType: "scene" } as const;
  useTabStore.setState({
    tabs: [tab],
    secondaryTabs: [{ ...tab, nodeId: secondary }],
    activeTabId: "a",
    secondaryActiveTabId: secondary,
    secondaryGroupOpen: true,
    activeGroupIndex: 0,
  });
}
function open(scene = "a", group?: 0 | 1) {
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>本文</p>",
  });
  editors.push(editor);
  const view = renderHook(
    (id: string) => {
      const diff = useInlineAiDiff(editor, group);
      const actions = useAgentProseStaging(editor, id, diff, group, ports);
      return { ...actions, rollback: diff.rollback };
    },
    { initialProps: scene },
  );
  return {
    ...view,
    editor,
    accept: () => act(() => view.result.current.acceptWithStaging()),
    reject: () => act(() => view.result.current.rejectWithStaging()),
    defer: () => act(() => view.result.current.deferWithStaging()),
    change: () => act(async () => editor.view.dispatch(editor.state.tr)),
    reopen: async () => {
      view.rerender("other");
      view.rerender(scene);
      await tick();
    },
  };
}
async function arrive(id: string, scene = "a", proposal = row(id, scene)) {
  rows.set(id, proposal);
  const projectId = getCurrentProjectId();
  await act(() =>
    processExternalEventsForTest(
      [
        {
          id: 1,
          eventUid: id,
          projectId,
          sceneId: scene,
          domain: "prose",
          opType: "prose.propose",
          entityType: "prose_staging",
          entityId: id,
          payload: "{}",
          sessionId: "external",
          sequence: 1,
          timestamp: 1,
          prevHash: "0",
          hash: "1",
        },
      ],
      projectId,
    ),
  );
}
async function append(id: string) {
  const proposal = row(id);
  rows.set(id, proposal);
  h.propose.mockResolvedValueOnce({ ...proposal, status: "proposed" });
  await act(async () => {
    const result = await executeTool("propose_scene_body", id, {
      sceneId: "a",
      text: id,
      mode: "append",
    });
    expect(result.error).toBeUndefined();
  });
}
function enableAuto() {
  vi.spyOn(useSettingsStore.getState(), "getBoolean").mockReturnValue(true);
}

beforeEach(() => {
  vi.useFakeTimers();
  seedWritableProject();
  vi.spyOn(debugLog, "warn").mockImplementation(() => {});
  h.grid = "";
  h.reorder = false;
  h.save.mockReset().mockResolvedValue(undefined);
  h.latest.mockReset().mockResolvedValue(null);
  h.read.mockReset().mockImplementation(async (id, scope) => {
    const proposal = rows.get(id);
    return proposal?.sceneId === scope.sceneId &&
      scope.projectId === getCurrentProjectId()
      ? proposal
      : null;
  });
  h.propose.mockReset();
  h.discard.mockReset();
  vi.mocked(toast.error).mockReset();
  return useInlineAiStore.subscribe((next, previous) => {
    if (
      next.status === "diffShown" &&
      previous.status !== next.status &&
      next.stagingId
    )
      shown.push(next.stagingId);
  });
});
afterEach(() => {
  cleanup();
  _resetDocumentSaveCoordinatorForTests();
  useExternalWriteStore.getState().clear();
  for (const editor of editors.splice(0)) editor.destroy();
  stopExternalWriteFeed();
  for (const id of rows.keys()) setAutoApplyUnapplied(id, false);
  rows.clear();
  shown.length = 0;
  store.setState(store.getInitialState(), true);
  ai().reset();
  useEditorSessionStore.getState().resetForProject();
  vi.mocked(repairTabGroups).mockReset();
  useTabStore.setState(useTabStore.getInitialState());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([["two", "three"], ["two"]].map((ids) => ({ ids })))(
  "保存の間に届いた $ids は先頭の後に一件ずつ表示する",
  async ({ ids }) => {
    const task = saving();
    const pane = open();
    await arrive("one");
    expect(h.save).toHaveBeenCalledOnce();
    for (const id of ids) await arrive(id);
    expect(state().pending?.stagingId).toBe("one");
    expect(shown).toEqual([]);
    await task.done();
    expect(shown).toEqual(["one"]);
    for (const id of ids) {
      await pane.reject();
      expect(ai().stagingId).toBe(id);
    }
    expect(shown).toEqual(["one", ...ids]);
  },
);

it("期限の時に後続があれば先頭を未適用とし、次を表示する", async () => {
  const task = saving();
  open();
  await arrive("one");
  await arrive("two");
  act(() => dirty(false));
  await tick(10_000);
  expect(notices()).toEqual([i18next.t(first)]);
  expect(isAutoApplyUnapplied("one")).toBe(true);
  expect(shown).toEqual(["two"]);
  await task.done();
  expect(shown).toEqual(["two"]);
});

it("あとでを選んだ行は開き直した時に先頭で表示する", async () => {
  const pane = open();
  await arrive("one");
  await pane.defer();
  await arrive("two");
  expect(ai().status).toBe("idle");
  await pane.reopen();
  expect(shown).toEqual(["one", "one"]);
  await pane.reject();
  expect(ai().stagingId).toBe("two");
});

it.each([
  ["初読前", 0],
  ["初読中", 1],
  ["再読中", 2],
] as const)(
  "分割の相手が%sに枠を使ったら、空いた後に DB だけの提案を一度表示する",
  async (when, before) => {
    split("b");
    const task = saving();
    const left = open("a", 0);
    const reading = wait();
    const db = row("db", "b");
    const reads = () => h.latest.mock.calls.filter(([id]) => id === "b").length;
    h.latest.mockImplementation(async (scene) => {
      if (scene !== "b") return null;
      if (reads() === before) await reading.promise;
      return db;
    });
    if (when === "初読前") await arrive("one");
    const right = open("b", 1);
    await tick();
    expect(reads()).toBe(before);
    if (when !== "初読前") await arrive("one");
    if (when !== "初読中") await act(async () => reading.resolve());
    expect(state().pending?.stagingId).toBe("one");
    await task.done();
    expect(shown).toEqual(["one"]);
    expect(ai().activeEditor).toBe(left.editor);
    if (when === "初読中") await act(async () => reading.resolve());
    expect(reads()).toBe(before);
    await left.reject();
    expect(shown).toEqual(["one", "db"]);
    await right.change();
    expect(shown).toEqual(["one", "db"]);
    expect(ai().activeEditor).toBe(right.editor);
    expect(right.editor.view.dom.textContent).toBe("本文db");
    expect(left.editor.view.dom.textContent).toBe("本文");
    // 一度の表示に、初読と enqueue 直前の照合が各一回。
    expect(reads()).toBe(before + 2);
  },
);

it("開いていない場面への到着中も準備を続ける", async () => {
  const task = saving();
  open();
  await arrive("one");
  await arrive("two", "b");
  expect(state().pending?.stagingId).toBe("one");
  await task.done();
  expect(shown).toEqual(["one"]);
});

it("開く前の場面に届いた提案は開くと表示する", async () => {
  await arrive("one", "b");
  expect(queue("b")).toEqual(["one"]);
  open("b");
  await tick();
  expect(shown).toEqual(["one"]);
});

it.each(["解除", "場面の切替"])(
  "%s の前の保存待ちを開き直した時に先に表示する",
  async (exit) => {
    const task = saving();
    const pane = open();
    await arrive("one");
    if (exit === "解除") pane.unmount();
    else pane.rerender("b");
    await task.done();
    await arrive("two");
    h.latest.mockResolvedValue(row("two"));
    if (exit === "解除") open();
    else pane.rerender("a");
    await tick();
    expect(shown).toEqual(["one"]);
    expect(queue()).toEqual(["two"]);
  },
);

it("表示中に届いた二件は反映の後に順に表示する", async () => {
  const pane = open();
  await arrive("one");
  await arrive("two");
  await arrive("three");
  expect(state().pending).toBeNull();
  expect(shown).toEqual(["one"]);
  await pane.accept();
  expect(shown).toEqual(["one", "two"]);
  await pane.accept();
  expect(shown).toEqual(["one", "two", "three"]);
});

it("準備中と待ち列の同じ通知を一件として扱う", async () => {
  const task = saving();
  const pane = open();
  for (const id of ["one", "one", "two", "two", "three"]) await arrive(id);
  await task.done();
  expect(ai().stagingId).toBe("one");
  await pane.reject();
  await pane.reject();
  expect(shown).toEqual(["one", "two", "three"]);
});

it("自動適用がオンでもアプリ内の追記を差分で表示する", async () => {
  enableAuto();
  open();
  await append("one");
  expect(ai().stagingId).toBe("one");
});

it("再提示が先行したら準備中の行をその次に表示する", async () => {
  const task = saving();
  const pane = open();
  await arrive("one");
  act(() => {
    dirty(false);
    state().enqueue(row("again"));
  });
  await task.done();
  expect(ai().stagingId).toBe("again");
  await pane.reject();
  expect(shown).toEqual(["again", "one"]);
});

it("作品の切替で準備中の行、待ち列と場面の記録を初期化する", async () => {
  const lifecycle =
    await import("@/application/project/defaultProjectLifecycle");
  registerProjectLifecycle(
    createProjectLifecycleRegistry(
      lifecycle.projectLifecycleParticipants.filter((p) =>
        ["inline-ai", "prose-staging"].includes(p.id),
      ),
    ),
    lifecycle,
  );
  const task = saving();
  open();
  await arrive("one");
  await task.fail();
  await arrive("two", "b");
  expect(state().pending).not.toBeNull();
  await act(async () => {
    await reloadProjectData("next");
  });
  expect(state().pending).toBeNull();
  expect(state().queue ?? {}).toEqual({});
  expect(state().gate ?? {}).toEqual({});
});

it("同じ場面で二回拒否されたら打鍵でも表示を止め、開き直すと二件目から再開する", async () => {
  const task = saving();
  const pane = open();
  await arrive("one");
  await task.fail();
  expect(state().pending?.stagingId).toBe("one");
  expect(notices()).toEqual([i18next.t(first)]);
  expect(gate()?.waiting).toBe("one");
  const second = saving();
  await arrive("two");
  expect(isAutoApplyUnapplied("one")).toBe(true);
  await second.fail();
  await arrive("three");
  act(() => {
    dirty(false);
    pane.editor.commands.insertContent("字");
  });
  await tick();
  expect(shown).toEqual([]);
  expect(h.save).toHaveBeenCalledTimes(2);
  expect(notices()).toEqual([i18next.t(first), i18next.t(paused)]);
  const retry = saving();
  await pane.reopen();
  expect(h.save).toHaveBeenCalledTimes(3);
  await retry.done();
  expect(shown).toEqual(["two"]);
});

it("二回の保存拒否で先頭を残して枠を譲り、別の場面の画面に表示する", async () => {
  split("b");
  const task = saving();
  const left = open("a", 0);
  const right = open("b", 1);
  await arrive("one");
  await task.fail();
  const second = saving();
  await arrive("two");
  await arrive("three");
  await arrive("other", "b");
  expect(state().pending?.stagingId).toBe("two");
  expect(shown).toEqual([]);
  await second.fail();
  expect(gate()?.paused).toBe(true);
  expect(state().pending).toBeNull();
  expect(queue()).toEqual(["two", "three"]);
  expect(h.discard).not.toHaveBeenCalled();
  expect(shown).toEqual(["other"]);
  expect(ai().activeEditor).toBe(right.editor);
  expect(right.editor.view.dom.textContent).toBe("本文other");
  expect(left.editor.view.dom.textContent).toBe("本文");
  await arrive("two");
  await right.reject();
  act(() => dirty(false));
  await tick();
  expect(queue()).toEqual(["two", "three"]);
  expect(shown).toEqual(["other"]);
  expect(notices()).toEqual([i18next.t(first), i18next.t(paused)]);
  h.read.mockClear();
  await left.reopen();
  expect(h.read).toHaveBeenCalledExactlyOnceWith("two", {
    projectId: getCurrentProjectId(),
    sceneId: "a",
  });
  expect(ai().activeEditor).toBe(left.editor);
  await left.reject();
  expect(shown).toEqual(["other", "two", "three"]);
  expect(queue()).toEqual([]);
});

it.each(["帯", "変換", "保存", "ビート", "並べ替え", "排他"])(
  "保存待ちの期限後、%sが片付いたら先頭を一度だけ照合して表示する",
  async (reason) => {
    const task = wait();
    const saved = runCoordinatedDocumentSave(key, () => task.promise);
    const pane = open();
    await arrive("one");
    h.read.mockClear();
    await tick(6_000);
    const finishSave = async () => {
      task.resolve();
      await saved;
    };
    const composing = vi.spyOn(pane.editor.view, "composing", "get");
    const endBeat = reason === "ビート" && beginBeatStream(pane.editor);
    const lease =
      reason === "排他" && acquireExclusiveDocumentMutationLease(key);
    if (reason === "変換") composing.mockReturnValue(true);
    if (reason === "並べ替え") h.reorder = true;
    if (reason === "帯") {
      act(() => dirty());
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: "a",
        domain: "editor",
        opType: "scene.update",
        entityId: "a",
      });
    }
    if (reason !== "保存") await act(finishSave);
    await tick(3_999);
    expect(notices()).toEqual([]);
    await tick(1);
    expect(notices()).toEqual([i18next.t(first)]);
    expect(state().pending).toBeNull();
    expect(queue()).toEqual(["one"]);
    if (reason === "帯") act(() => dirty(false));
    await pane.change();
    expect(h.read).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    await act(async () => {
      if (reason === "保存") await finishSave();
      if (reason === "帯") useExternalWriteStore.getState().shiftConflict(key);
      if (reason === "変換") {
        composing.mockReturnValue(false);
        pane.editor.view.dom.dispatchEvent(new Event("compositionend"));
      }
      if (endBeat) endBeat();
      if (lease) lease.release();
      if (reason === "並べ替え") {
        h.reorder = false;
        pane.editor.view.dispatch(pane.editor.state.tr);
      }
    });
    await tick();
    expect(h.read).toHaveBeenCalledExactlyOnceWith("one", {
      projectId: getCurrentProjectId(),
      sceneId: "a",
    });
    expect(shown).toEqual(["one"]);
    expect(gate()?.streak).toBe(0);
    expect(queue()).toEqual([]);
    expect(h.save).not.toHaveBeenCalled();
    expect(notices()).toEqual([i18next.t(first)]);
  },
);

it("期限後の照合中に再び未保存になったら、次の保存まで照合を繰り返さない", async () => {
  const task = saving();
  open();
  await arrive("one");
  await tick(10_000);
  const reading = wait();
  h.read.mockClear().mockImplementationOnce(async () => {
    await reading.promise;
    return row("one");
  });
  await task.done();
  expect(h.read).toHaveBeenCalledOnce();
  act(() => dirty());
  await act(async () => reading.resolve());
  await tick(10_000);
  expect(h.read).toHaveBeenCalledOnce();
  expect(shown).toEqual([]);
  act(() => dirty(false));
  await tick();
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(shown).toEqual(["one"]);
  expect(h.save).toHaveBeenCalledOnce();
  expect(notices()).toEqual([i18next.t(first)]);
});

it("期限後に保存済みになっても proposed でなくなった先頭は表示しない", async () => {
  const task = saving();
  const pane = open();
  await arrive("one");
  await tick(10_000);
  h.read.mockClear();
  await pane.change();
  expect(h.read).not.toHaveBeenCalled();
  rows.delete("one");
  await task.done();
  await tick();
  expect(h.read).toHaveBeenCalledExactlyOnceWith("one", {
    projectId: getCurrentProjectId(),
    sceneId: "a",
  });
  expect(queue()).toEqual([]);
  expect(shown).toEqual([]);
  expect(h.save).toHaveBeenCalledOnce();
  expect(notices()).toEqual([i18next.t(first)]);
  expect(gate()?.streak).toBe(1);
});

it.each(["変更なし", "本文変更", "受取画面の切替"])(
  "期限をまたいだ並べ替えの後、置換は開き直すまで出さない（%s）",
  async (change) => {
    const task = wait();
    const saved = runCoordinatedDocumentSave(key, () => task.promise);
    const switching = change === "受取画面の切替";
    if (switching) split();
    const pane = open("a", 0);
    const other = switching ? open("a", 1) : null;
    await arrive("one", "a", {
      ...row("one"),
      mode: "replace",
      replaceFrom: 1,
      replaceTo: 2,
    });
    h.reorder = true;
    await act(async () => {
      task.resolve();
      await saved;
    });
    h.read.mockClear();
    await tick(10_000);
    const recipient = other ?? pane;
    if (change !== "変更なし")
      act(() => void recipient.editor.commands.insertContentAt(1, "字"));
    if (other) act(() => useTabStore.setState({ activeGroupIndex: 1 }));
    h.reorder = false;
    await recipient.change();
    expect(shown).toEqual([]);
    expect(h.read).not.toHaveBeenCalled();
    expect(state().pending).toBeNull();
    expect(isAutoApplyUnapplied("one")).toBe(true);
    expect(notices()).toEqual([i18next.t(first)]);
    expect(h.discard).not.toHaveBeenCalled();
    if (other) pane.unmount();
    await recipient.reopen();
    expect(h.read).toHaveBeenCalledExactlyOnceWith("one", {
      projectId: getCurrentProjectId(),
      sceneId: "a",
    });
    expect(shown).toEqual(["one"]);
  },
);

it.each([9_999, 10_000])(
  "別の保存が %i ms 続いた時も最初からの期限を使う",
  async (ms) => {
    const task = wait();
    const saved = runCoordinatedDocumentSave(key, () => task.promise);
    open();
    await arrive("one");
    await tick(ms);
    const atDeadline = notices();
    // 保存の決着で始まる再照合が返る前に後続が届く。
    const checking = wait();
    if (ms === 10_000) {
      expect(queue()).toEqual(["one"]);
      h.read.mockClear();
      h.read.mockImplementationOnce(async () => {
        await checking.promise;
        return row("one");
      });
    }
    await act(async () => {
      task.resolve();
      await saved;
    });
    expect(atDeadline).toEqual(ms === 10_000 ? [i18next.t(first)] : []);
    if (ms === 10_000) {
      expect(queue()).toEqual(["one"]);
      expect(h.read).toHaveBeenCalledExactlyOnceWith("one", {
        projectId: getCurrentProjectId(),
        sceneId: "a",
      });
      await arrive("two");
      await act(async () => checking.resolve());
      expect(isAutoApplyUnapplied("one")).toBe(true);
      expect(shown).toEqual(["two"]);
    } else {
      await tick(1);
      expect(shown).toEqual(["one"]);
      expect(notices()).toEqual([]);
    }
  },
);

it("別の保存の決着後に未保存なら当初の期限まで待つ", async () => {
  const task = wait();
  const saved = runCoordinatedDocumentSave(key, () => task.promise);
  dirty();
  open();
  await arrive("one");
  await tick(6_000);
  await act(async () => {
    task.resolve();
    await saved;
  });
  await tick(3_999);
  expect(notices()).toEqual([]);
  await tick(1);
  expect(notices()).toEqual([i18next.t(first)]);
  expect(state().pending).toBeNull();
});

it("決めずに閉じた提案は開き直すまで先頭で待つ", async () => {
  const pane = open();
  await arrive("one");
  await arrive("two");
  act(() => {
    pane.result.current.rollback();
  });
  await tick();
  expect(ai().status).toBe("idle");
  expect(queue()).toEqual(["one", "two"]);
  expect(isAutoApplyUnapplied("one")).toBe(true);
  await pane.reopen();
  expect(shown).toEqual(["one", "one"]);
});

it("表示が成功すると次の期限の知らせは一回目になる", async () => {
  saving();
  const pane = open();
  await arrive("one");
  await tick(10_000);
  act(() => dirty(false));
  await arrive("two");
  expect(ai().stagingId).toBe("two");
  expect(gate()?.streak ?? 0).toBe(0);
  await pane.reject();
  saving();
  await arrive("three");
  await tick(10_000);
  expect(notices()).toEqual([i18next.t(first), i18next.t(first)]);
});

it("先頭を照合中の到着は同じ読込を始めず後ろに並ぶ", async () => {
  const task = wait();
  h.read.mockImplementationOnce(async () => {
    await task.promise;
    return row("one");
  });
  const pane = open();
  await append("one");
  await append("two");
  expect(h.read).toHaveBeenCalledExactlyOnceWith("one", {
    projectId: getCurrentProjectId(),
    sceneId: "a",
  });
  expect(shown).toEqual([]);
  await act(async () => task.resolve());
  expect(shown).toEqual(["one"]);
  await pane.reject();
  expect(shown).toEqual(["one", "two"]);
});

it.each([false, true])(
  "照合の例外では待つ間の到着（%s）がある時だけ一度再評価する",
  async (changed) => {
    const task = wait();
    h.read.mockImplementationOnce(async () => {
      await task.promise;
      return null;
    });
    h.read.mockRejectedValueOnce(new Error("read"));
    open();
    await append("one");
    if (changed) await append("two");
    await act(async () => task.reject(new Error("read")));
    await tick();
    expect(h.read).toHaveBeenCalledTimes(changed ? 2 : 1);
    expect(queue()[0]).toBe("one");
    expect(shown).toEqual([]);
  },
);

it("照合中に別の場面へ移ると元の先頭を保ち、開き直して読み直す", async () => {
  const task = wait();
  h.read.mockImplementationOnce(async () => {
    await task.promise;
    return row("one");
  });
  const pane = open();
  await append("one");
  pane.rerender("b");
  await act(async () => task.resolve());
  expect(shown).toEqual([]);
  expect(state().pending).toBeNull();
  expect(queue()).toEqual(["one"]);
  pane.rerender("a");
  await tick();
  expect(shown).toEqual(["one"]);
  expect(h.read).toHaveBeenCalledTimes(2);
});

it("保存後にも未保存なら知らせや印なしで先頭を保つ", async () => {
  dirty();
  open();
  await arrive("one");
  await arrive("two");
  await tick(10_000);
  expect(state().pending?.stagingId).toBe("one");
  expect(gate()?.waiting).toBeFalsy();
  expect(gate()?.streak ?? 0).toBe(0);
  expect(notices()).toEqual([]);
  expect(shown).toEqual([]);
  act(() => dirty(false));
  await tick();
  expect(shown).toEqual(["one"]);
});

it("Grid の間の到着は場面を開き直してから順に表示する", async () => {
  h.grid = "a";
  const pane = open();
  await arrive("one");
  await arrive("two");
  h.grid = "";
  await pane.change();
  expect(shown).toEqual([]);
  await pane.reopen();
  expect(shown).toEqual(["one"]);
  await pane.reject();
  expect(shown).toEqual(["one", "two"]);
});

it("Grid で見送った場面とは別の場面では表示する", async () => {
  h.grid = "a";
  open();
  const pane = open("b");
  await arrive("one");
  await arrive("two", "b");
  expect(ai().activeEditor).toBe(pane.editor);
  expect(shown).toEqual(["two"]);
});

it("非表示の場面の準備中の行は表示先の提案を確認できた時だけ譲る", async () => {
  const other = row("previous", "x");
  state().enqueue(other);
  open("b");
  await tick();
  expect(state().pending).toBe(other);
  await arrive("next", "b");
  expect(shown).toEqual(["next"]);
});

it("非表示の場面の行は別の先頭が確定済みならそのまま、未確定なら元の場面で待つ", async () => {
  const other = row("previous", "x");
  state().enqueue(other);
  open();
  h.read.mockResolvedValueOnce(null);
  await append("done");
  expect(state().pending).toBe(other);
  await append("one");
  expect(queue("x")).toEqual(["previous"]);
  expect(shown).toEqual(["one"]);
});

it("別の場面の Grid 入力中も準備中の場面の画面だけが表示する", async () => {
  h.grid = "b";
  open("b");
  const pane = open();
  const proposal = row("one");
  act(() => state().enqueue(proposal));
  expect(ai().activeEditor).toBe(pane.editor);
  expect(shown).toEqual(["one"]);
});

it("自動適用オンの追記を期限後に見送り、開き直すと表示する", async () => {
  enableAuto();
  saving();
  const pane = open();
  await append("one");
  await tick(10_000);
  act(() => dirty(false));
  await append("two");
  expect(ai().stagingId).toBe("two");
  await pane.reject();
  h.latest.mockImplementation(async (scene, excluded) =>
    scene === "a" && !excluded?.includes("one") ? row("one") : null,
  );
  await pane.reopen();
  expect(shown).toEqual(["two", "one"]);
});

it("同じ場面の受取りを切り替えても『あとで』を保つ", async () => {
  split();
  const pane = open("a", 0);
  open("a", 1);
  await arrive("one");
  expect(ai().activeEditor).toBe(pane.editor);
  await pane.defer();
  h.latest.mockImplementation(async (_, excluded) =>
    excluded?.includes("one") ? null : row("one"),
  );
  await act(async () => {
    useTabStore.setState({ activeGroupIndex: 1 });
    state().requestResurface("a");
  });
  expect(ai().status).toBe("idle");
  expect(shown).toEqual(["one"]);
});

it.each([false, true])(
  "拒否の前の到着（%s）にかかわらず後続を一度表示する",
  async (early) => {
    const task = saving();
    open();
    await arrive("one");
    if (early) await arrive("two");
    act(() => dirty(false));
    await tick();
    expect(shown).toEqual([]);
    await task.fail();
    expect(notices()).toEqual([i18next.t(first)]);
    if (!early) {
      expect(state().pending?.stagingId).toBe("one");
      expect(gate()?.waiting).toBe("one");
      await arrive("two");
    }
    expect(isAutoApplyUnapplied("one")).toBe(true);
    expect(shown).toEqual(["two"]);
  },
);

it.each([
  [
    first,
    "本文の保存を確認できず、この提案は表示を見送りました。場面を開き直すと表示される場合があります。",
    "This suggestion wasn't shown because the text couldn't be confirmed as saved. It may appear again when you reopen the scene.",
  ],
  [
    paused,
    "本文の保存を続けて確認できないため、この場面では提案の表示を止めました。場面を開き直すと再開します。",
    "The text still couldn't be confirmed as saved, so suggestions are paused in this scene. Reopen the scene to resume.",
  ],
])("保存の知らせ %s を日本語と英語で表示する", (key, ja, en) => {
  expect(i18next.t(key, { lng: "ja" })).toBe(ja);
  expect(i18next.t(key, { lng: "en" })).toBe(en);
});

it.each(["期限", "拒否"])(
  "%s から続けて確認できない時は停止だけを知らせ、開き直すと到着順で再開する",
  async (cause) => {
    const task = saving();
    const pane = open();
    await arrive("one");
    if (cause === "期限") await tick(10_000);
    else await task.fail();
    expect(notices()).toEqual([i18next.t(first)]);
    const second = saving();
    await arrive("two");
    if (cause === "期限") await second.fail();
    else await tick(10_000);
    expect(gate()?.paused).toBe(true);
    act(() => dirty(false));
    await arrive("three");
    await arrive("four");
    expect(notices()).toEqual([i18next.t(first), i18next.t(paused)]);
    expect(shown).toEqual([]);
    await pane.reopen();
    await pane.reject();
    await pane.reject();
    expect(shown).toEqual(["two", "three", "four"]);
    await pane.reject();
    const next = saving();
    await arrive("five");
    await next.fail();
    expect(notices()).toEqual([
      i18next.t(first),
      i18next.t(paused),
      i18next.t(first),
    ]);
  },
);

it.each([false, true])(
  "並べ替え中の拒否は数えず、先頭から試し直す（後続 %s）",
  async (next) => {
    let task = saving();
    const pane = open();
    await arrive("one");
    for (let i = 0; i < 2; i++) {
      h.reorder = true;
      await task.fail();
      expect(gate()?.waiting).toBeFalsy();
      expect(gate()?.streak ?? 0).toBe(0);
      expect(gate()?.paused ?? false).toBe(false);
      if (next && i === 1) await arrive("two");
      task = saving();
      h.reorder = false;
      await pane.change();
    }
    await task.done();
    expect(notices()).toEqual([]);
    expect(shown).toEqual(["one"]);
    if (next) {
      await pane.reject();
      expect(shown).toEqual(["one", "two"]);
    }
  },
);

it("置換の範囲が動いた時は保存が拒否されても範囲の判定を優先する", async () => {
  const task = saving();
  const pane = open();
  await arrive("one", "a", {
    ...row("one"),
    mode: "replace",
    replaceFrom: 1,
    replaceTo: 2,
  });
  act(() => {
    pane.editor.commands.insertContentAt(1, "字");
  });
  await task.fail();
  expect(state().pending).toBeNull();
  expect(notices()).toEqual([]);
  expect(gate()?.waiting).toBeFalsy();
  expect(gate()?.streak ?? 0).toBe(0);
  expect(isAutoApplyUnapplied("one")).toBe(true);
  expect(gate()?.hidden.has("one")).toBe(true);
});
