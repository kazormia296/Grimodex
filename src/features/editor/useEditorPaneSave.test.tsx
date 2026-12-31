// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { Schema } from "@tiptap/pm/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { setUnseenWriteDelivery } from "@/features/concurrency/keepConflictHold";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
  SAVE_DEFER_RETRY_MS,
} from "@/hooks/useAutoSave";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import {
  createEditorInstanceId,
  documentKeyForEditor,
  encodeDocumentKey,
} from "./document/documentKey";
import {
  _resetDocumentSaveCoordinatorForTests,
  acquireExclusiveDocumentMutationLease,
  hasPendingCoordinatedDocumentMutation,
  runCoordinatedDocumentSave,
} from "./document/documentSaveCoordinator";
import { defaultEditorDocumentServices as services } from "./document/saveEditorDocument";
import {
  AlreadyNotifiedSaveError,
  SaveDeferredError,
} from "./document/saveErrors";
import { createSplitLineage } from "./document/splitLineage";
import { createLoadedEditorBinding } from "./document/types";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  hasRetainedRecoveryDraftForDocument,
  registerSaveHandler,
  unregisterSaveHandler,
  saveDocument,
  saveDocumentAcrossSurfaces,
  saveScene,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { resetPendingGuardThrottle } from "./inlineAi/pendingGuard";
import { useAgentProseStaging } from "./inlineAi/useAgentProseStaging";
import { createPaneSessionBinding } from "./sceneSession/paneSessionBinding";
import { ExternalEditConflictBanner } from "./ExternalEditConflictBanner";
import { useEditorPaneSave } from "./useEditorPaneSave";

const sceneVersion = vi.hoisted(() => ({ read: async () => 1 }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/a11y/announcer", () => ({ announce: vi.fn() }));
vi.mock("@/features/settings/hooks/useEditorSettings", () => ({
  useEditorSettings: () => ({ autoSaveDelay: 2000 }),
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  getSceneVersion: () => sceneVersion.read(),
}));
vi.mock("@/features/agent-writes/prose", () => ({
  loadLatestProposedProse: async () => null,
}));

const key = documentKeyForEditor("scene", "save-ahead");
const schema = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
const pending = () => hasPendingOrFailedAutoSaveForDocument(key);
const advance = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const direct = () => saveScene(key.id);
const delay = 2000;

// 実際の保存列・世代確定を通し、DB 境界で発行順と確定版を別々に数える。
function mockStore() {
  const row = { version: 0, text: "" };
  const write = vi.spyOn(services, "persistSceneBody");
  const commit: typeof services.persistSceneBody = async (
    scene,
    doc,
    options,
  ) => {
    expect(scene).toBe(key.id);
    expect(options.baseVersion).toBe(row.version);
    expect(options.preexistingDraft).toBeUndefined();
    row.text = doc.textContent;
    return {
      contentVersion: ++row.version,
      contentJson: JSON.stringify(doc.toJSON()),
      contentUpdatedAt: "",
      foreshadowRows: [],
    };
  };
  write.mockImplementation(commit);
  function hold() {
    let release!: () => void;
    let fail!: (error: Error) => void;
    const wait = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    write.mockImplementationOnce(async (...args) => {
      await wait;
      return commit(...args);
    });
    return { release, fail };
  }
  return { row, write, hold };
}

function mount({ loading = false, store = mockStore() } = {}) {
  const pane = createPaneSessionBinding();
  const gate = pane.mutationGate;
  if (!loading) gate.commitLoad(createLoadedEditorBinding("scene", key.id));
  const id = createEditorInstanceId();
  const state = { doc: schema.node("doc") };
  const editor = {
    state,
    getText: () => state.doc.textContent,
    getJSON: () => state.doc.toJSON(),
    view: { dom: document.createElement("div") },
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as Editor;
  const loaded = loading ? null : key;
  const options = {
    documentSession: {
      ...pane,
      sceneBodyBaselineRef: { current: null },
      isDirty: false,
    },
    activeLoadedDocumentKey: loaded,
    sceneDocumentKey: loaded,
    editorRef: { current: editor },
    editorInstanceIdRef: { current: id },
    loadedDocumentKeyRef: { current: loaded },
    loadedTimelapseDescriptorRef: { current: null },
    inputProjectionReadyRef: { current: !loading },
    inputProjectionKeyRef: {
      current: loading
        ? JSON.stringify(["scope", "scene", key.id, encodeDocumentKey(key)])
        : "projection",
    },
    splitLineage: createSplitLineage(id),
    beginApplyingExternalUpdate: () => () => {},
    runProgrammaticProjectionUpdate: (run: () => void) => run(),
    groupIndex: 0 as const,
  };
  const view = renderHook(() => useEditorPaneSave(options));
  const save = view.result.current;
  function edit(text = "甲") {
    state.doc = schema.node("doc", null, schema.text(text));
    expect(save.schedule()).toBe(true);
    pane.setDirtyRef.current(true);
    useEditorSessionStore.getState().setDocumentDirty(key, true, id);
  }
  function stage(mode: "append" | "replace" = "append", priority = false) {
    const atShow: boolean[] = [];
    const showProvidedText = vi.fn(() => {
      atShow.push(hasPendingCoordinatedDocumentMutation(key));
      return true;
    });
    const ports = {
      captureSave: gate.captureSave,
      isCurrentEditor: () => true,
      persist: save.persistStagedProse,
      reload: save.reloadStagedProse,
    };
    const proposal = {
      sceneId: key.id,
      stagingId: "proposal",
      mode,
      ...(mode === "replace" && { replaceFrom: 0, replaceTo: 1 }),
      text: "案",
    };
    const projection = {
      keyRef: options.inputProjectionKeyRef,
      readyRef: options.inputProjectionReadyRef,
      documentKeyRef: options.loadedDocumentKeyRef,
    };
    const state = useProseStagingStore.getState();
    if (!priority) state.enqueue(proposal);
    const staging = renderHook(() =>
      useAgentProseStaging(
        editor,
        key.id,
        {
          showProvidedText,
          accept: vi.fn(),
          rejectOrAbort: vi.fn(),
          getActiveStagingId: () => null,
        },
        undefined,
        ports,
        priority ? projection : undefined,
      ),
    );
    if (priority) {
      const scope = {
        sceneId: key.id,
        documentKey: encodeDocumentKey(key),
        projectionKey: projection.keyRef.current,
        groupIndex: null,
      };
      act(() => {
        const hold = acquireReproposalPriority(scope, proposal.stagingId)!;
        expect(hold.handOff(proposal, scope, state.resurfaceNonce)).toEqual({
          ok: true,
        });
      });
    }
    return { showProvidedText, atShow, projection, leave: staging.unmount };
  }
  return {
    save,
    edit,
    editor,
    pane,
    gate,
    ...store,
    lineage: options.splitLineage,
    stage,
    projection: options.inputProjectionKeyRef,
    close: view.unmount,
  };
}

function conflict() {
  useExternalWriteStore.getState().pushConflict({
    documentKey: key,
    sceneId: key.id,
    domain: "editor",
    opType: "scene.update",
    entityId: key.id,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  _resetEditorAnalysisSchedulerForTests();
});
afterEach(async () => {
  discardAllAutoSaves();
  cleanup();
  await advance();
  discardAllAutoSaves();
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  useInlineAiStore.setState(useInlineAiStore.getInitialState());
  resetPendingGuardThrottle();
  useExternalWriteStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetDocumentSaveCoordinatorForTests();
  _resetQuiescenceLeasesForTests();
  _resetEditorAnalysisSchedulerForTests();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("T1 通常予約を一度だけ前倒しし、旧期限を過ぎても一版", async () => {
  const { save, edit, row, write } = mount();
  edit();
  await advance(delay - 1);
  const result = await save.prepareSave();
  const reserved = pending();
  expect(row).toEqual({ version: 1, text: "甲" });
  await advance(delay * 2);
  expect(write).toHaveBeenCalledTimes(1);
  expect(row.version).toBe(1);
  expect(result).toBe("done");
  expect(reserved).toBe(false);
});

it("T2 保存中は決着まで合流し、書き直さない", async () => {
  const { save, edit, hold, write } = mount();
  const first = hold();
  edit();
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(1);
  const settled = vi.fn();
  const joined = Promise.resolve(save.prepareSave()).then(settled);
  await advance();
  expect(settled).not.toHaveBeenCalled();
  first.release();
  await joined;
  expect(settled).toHaveBeenCalledWith("done");
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(1);
});

it("T3 別の面に残る停止済みの旧稿には触れない", async () => {
  const old = mount();
  old.edit();
  old.write.mockRejectedValueOnce(new Error("disk"));
  old.close();
  await advance();
  old.write.mockRestore();
  const { save, write } = mount();
  expect(save.prepareSave()).toBe("done");
  expect(write).not.toHaveBeenCalled();
  expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
  expect(pending()).toBe(true);
});

it("T3 登録済みで仕事がなければ同期で完了", () => {
  const { save, write } = mount();
  expect(save.prepareSave()).toBe("done");
  expect(write).not.toHaveBeenCalled();
});

it.each(["disk", "WORKSPACE_QUARANTINED"])(
  "T4 %s を消さず再試行しない",
  async (code) => {
    const { save, edit, write } = mount();
    write.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    edit();
    await advance(delay);
    expect(pending()).toBe(true);
    expect(await save.prepareSave()).toBe("failed");
    await advance(delay);
    expect(write).toHaveBeenCalledTimes(1);
    expect(pending()).toBe(true);
  },
);

it("T4 先行失敗は後続の直接保存成功後も残る", async () => {
  const { save, edit, write, hold, row } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  const later = direct();
  first.fail(new Error("first"));
  expect(await prepared).toBe("failed");
  await later;
  expect(row.version).toBe(1);
  expect(pending()).toBe(true);
  expect(await save.prepareSave()).toBe("failed");
  expect(write).toHaveBeenCalledTimes(2);
});

it("T4 後続失敗は呼出元へ返し、先行確定を戻さない", async () => {
  const { save, edit, write, hold, row, gate } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  write.mockRejectedValueOnce(new Error("later"));
  const later = expect(direct()).rejects.toThrow("later");
  first.release();
  await Promise.all([prepared, later]);
  expect(gate.captureSave()?.binding.loadedVersion).toBe(1);
  expect(row).toEqual({ version: 1, text: "甲" });
  expect(pending()).toBe(false);
});

it("T5 延期中の予約は前倒しせず元の短い期限を守る", async () => {
  const { save, edit, write } = mount();
  write.mockRejectedValueOnce(new SaveDeferredError());
  edit();
  expect(await save.prepareSave()).toBe("deferred");
  await advance(SAVE_DEFER_RETRY_MS - 1);
  expect(await save.prepareSave()).toBe("deferred");
  expect(write).toHaveBeenCalledTimes(1);
  expect(pending()).toBe(true);
  await advance(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(pending()).toBe(false);
});

it("T5 列登録前の排他で延期し、離脱で保存できなくても稿を残す", async () => {
  const { save, edit, write, close } = mount();
  edit();
  const prepared = save.prepareSave();
  const lease = acquireExclusiveDocumentMutationLease(key);
  expect(await prepared).toBe("deferred");
  close();
  await advance();
  expect(write).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
  expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
  lease.release();
  await flushAllAutoSaves();
  expect(write).toHaveBeenCalledTimes(1);
  expect(pending()).toBe(false);
});

it("T6 前倒しが世代を確定できないときは予約を残す", async () => {
  const { save, edit, gate, write } = mount();
  edit();
  vi.spyOn(gate, "commitSave").mockReturnValueOnce(false);
  expect(await save.prepareSave()).toBe("deferred");
  expect(pending()).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  // 期限を過ぎても書かない（この予約には timer が無い）。次の打鍵で通常の timer に戻り、
  // 期限後に保存を試みる（この mock は版を進めないので、その試行の成否は見ない）。
  await advance(delay * 2);
  expect(write).toHaveBeenCalledTimes(1);
  edit("乙");
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(2);
});

it("T6 直接保存が同じ稿を確定した時だけ予約を解消", async () => {
  const { save, edit, row, write } = mount();
  edit();
  await direct();
  expect(pending()).toBe(true);
  expect(await save.prepareSave()).toBe("done");
  expect(pending()).toBe(false);
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(1);
  expect(row.version).toBe(1);
});

it("T6 dirty=false でも世代の確定が拒まれた予約は残す", async () => {
  const { save, edit, pane, gate, write } = mount();
  const commit = gate.commitSave;
  vi.spyOn(gate, "commitSave").mockImplementationOnce((snapshot, binding) => {
    commit(snapshot, binding);
    return false;
  });
  edit();
  await direct();
  pane.setDirtyRef.current(false);
  expect(await save.prepareSave()).toBe("deferred");
  expect(pending()).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
});

it.each(["世代", "予約", "版"])(
  "T6 直接保存後に%sが変われば予約を解消しない",
  async (change) => {
    const { save, edit, gate, write } = mount();
    edit();
    await direct();
    if (change === "世代") gate.markEdited();
    if (change === "予約") save.schedule();
    if (change === "版")
      gate.advancePeerSave(
        createLoadedEditorBinding("scene", key.id, undefined, null, 2),
      );
    expect(await save.prepareSave()).toBe("deferred");
    expect(pending()).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  },
);

it("T7 保持の版待ち中に同じ面が差分を持てば保持を受け付けない", async () => {
  const { save, gate, editor } = mount();
  conflict();
  const keep = save.handleKeepExternalEdit();
  useInlineAiStore.setState({ status: "diffShown", activeEditor: editor });
  await expect(keep).rejects.toBeInstanceOf(AlreadyNotifiedSaveError);
  expect(gate.captureSave()?.binding.loadedVersion).toBe(0);
  expect(pending()).toBe(false);
});

it("T7 pause の反映前でも帯と予約を残し、解除後は通常保存", async () => {
  const { save, edit, write } = mount();
  edit();
  conflict();
  expect(await save.prepareSave()).toBe("deferred");
  save.pause();
  await advance(delay);
  expect(write).not.toHaveBeenCalled();
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
  expect(pending()).toBe(true);
  useExternalWriteStore.getState().shiftConflict(key);
  save.resume();
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(1);
});

it("T8 列の受付後でも本文捕捉前の破棄は復活させない", async () => {
  const { save, edit, write } = mount();
  edit();
  const prepared = save.prepareSave();
  await Promise.resolve();
  expect(hasPendingCoordinatedDocumentMutation(key)).toBe(true);
  discardAllAutoSaves();
  await prepared;
  await advance(delay);
  expect(write).not.toHaveBeenCalled();
  expect(pending()).toBe(false);
});

it("T8 明示破棄された予約は dirty が残っても復活させない", async () => {
  const { save, edit, write } = mount();
  edit();
  discardAllAutoSaves();
  expect(await save.prepareSave()).toBe("deferred");
  await advance(delay);
  expect(write).not.toHaveBeenCalled();
  expect(pending()).toBe(false);
});

it("T9 捕捉前の追加入力は次の通常予約に任せる", async () => {
  const { save, edit, write, row } = mount();
  edit();
  const prepared = save.prepareSave();
  edit("乙");
  expect(await prepared).toBe("deferred");
  await advance(delay - 1);
  expect(write).not.toHaveBeenCalled();
  await advance(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(row.text).toBe("乙");
});

it.each(["なし", "直保存前", "直保存後"])(
  "T9 通常と同じ順で最新稿まで比較：追加入力%s",
  async (input) => {
    async function run(ahead: boolean) {
      const { save, edit, hold, write, row, close } = mount();
      const first = hold();
      const second = hold();
      edit();
      const prepared = ahead ? save.prepareSave() : undefined;
      await advance(ahead ? 0 : delay);
      expect(write).toHaveBeenCalledTimes(1);
      const later = direct();
      if (input === "直保存前") edit("乙");
      first.release();
      await advance();
      expect(write).toHaveBeenCalledTimes(2);
      if (ahead) expect(await prepared).toBe("deferred");
      if (input === "直保存後") edit("乙");
      second.release();
      await Promise.all([prepared, later]);
      await advance(delay * 2);
      expect(row.text).toBe(input === "なし" ? "甲" : "乙");
      expect(pending()).toBe(false);
      const writes = write.mock.calls.map(([, doc]) => doc.textContent);
      close();
      await advance();
      write.mockRestore();
      return { writes, versions: row.version };
    }
    const normal = await run(false);
    expect(normal.versions).toBe(input === "なし" ? 2 : 3);
    expect(await run(true)).toEqual(normal);
  },
);

it.each(["成功", "失敗→後続成功"])(
  "T10 直接保存列の%s後にだけ同じ提案を一度再照合",
  async (order) => {
    const { save, edit, hold, stage, write, row } = mount();
    const first = hold();
    edit();
    const a = direct();
    await advance();
    conflict();
    save.pause();
    const { showProvidedText, atShow } = stage();
    await advance();
    expect(showProvidedText).not.toHaveBeenCalled();
    if (order === "成功") {
      first.release();
      await a;
    } else {
      const b = direct();
      first.fail(new Error("first"));
      await expect(a).rejects.toThrow("first");
      await b;
    }
    await advance();
    expect(showProvidedText).toHaveBeenCalledTimes(1);
    expect(atShow).toEqual([false]);
    expect(showProvidedText).toHaveBeenCalledWith(
      "案",
      expect.objectContaining({ stagingId: "proposal" }),
    );
    expect(useProseStagingStore.getState().pending).toBeNull();
    expect(write).toHaveBeenCalledTimes(order === "成功" ? 1 : 2);
    expect(row.version).toBe(1);
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
  },
);

it("T10 前倒し中の提案は列の決着後に一度だけ再照合し、保存を再発行しない", async () => {
  const { save, edit, hold, stage, write } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  const { showProvidedText, atShow } = stage();
  await advance();
  expect(showProvidedText).not.toHaveBeenCalled();
  first.release();
  await prepared;
  await advance(delay);
  expect(showProvidedText).toHaveBeenCalledTimes(1);
  expect(atShow).toEqual([false]);
  expect(write).toHaveBeenCalledTimes(1);
});

it("T10 前倒し後の追加入力は、提案があっても通常期限まで待つ", async () => {
  const { save, edit, hold, stage, write, row } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  const { showProvidedText } = stage();
  edit("乙");
  first.release();
  await prepared;
  await advance(delay - 1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(showProvidedText).not.toHaveBeenCalled();
  await advance(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(row.text).toBe("乙");
  expect(showProvidedText).toHaveBeenCalledTimes(1);
});

it("引渡し後に保存中の追加入力で優先を解いても、次の通常保存で一度表示する", async () => {
  const { save, edit, hold, stage, write, row } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  const { showProvidedText, atShow } = stage("append", true);
  await act(async () => {
    edit("乙");
    first.release();
    await prepared;
  });
  await advance(delay - 1);
  expect(useProseStagingStore.getState().lastReleaseReason).toBe("save-failed");
  expect(useProseStagingStore.getState().pending?.stagingId).toBe("proposal");
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledOnce();
  await advance(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(row.text).toBe("乙");
  expect(atShow).toEqual([false]);
  expect(useProseStagingStore.getState().pending).toBeNull();
});

it("再描画前の変換終了でも投影の変わった提案を表示しない", async () => {
  const { editor, stage } = mount();
  Object.assign(editor.view, { composing: true });
  const { projection, showProvidedText } = stage("append", true);
  const state = useProseStagingStore.getState;
  const proposal = state().pending;
  expect(proposal?.receipt).toBeDefined();
  expect(state().lastReleaseReason).toBe("suppressed");
  Object.assign(editor.view, { composing: false });
  const finishComposition = async (key: string) => {
    projection.keyRef.current = key;
    editor.view.dom.dispatchEvent(new Event("compositionend"));
    await advance();
  };
  await finishComposition("other");
  expect(state().pending).toBe(proposal);
  expect(showProvidedText).not.toHaveBeenCalled();
  await finishComposition("projection");
  expect(showProvidedText).toHaveBeenCalledOnce();
});

it("保存列の決着後の再試行で表示が同期的に失敗しても優先を解く", async () => {
  const { stage } = mount();
  const prepared = runCoordinatedDocumentSave(key, async () => {});
  const { showProvidedText } = stage("append", true);
  showProvidedText.mockImplementationOnce(() => {
    throw new Error("show failed");
  });
  await act(async () => prepared);
  await advance();
  expect(showProvidedText).toHaveBeenCalledOnce();
  expect(useProseStagingStore.getState().lastReleaseReason).toBe("show-failed");
  expect(useProseStagingStore.getState().reproposalHold).toBeNull();
});

it("T10 提案側の準備中に直接保存が並べば末尾の決着まで表示しない", async () => {
  const { edit, hold, stage, write } = mount();
  const first = hold();
  const second = hold();
  edit();
  const { showProvidedText, atShow } = stage();
  await advance();
  const later = direct();
  first.release();
  await advance();
  expect(write).toHaveBeenCalledTimes(2);
  expect(showProvidedText).not.toHaveBeenCalled();
  second.release();
  await later;
  await advance();
  expect(atShow).toEqual([false]);
});

it("T10 列を待つ間に本文が動いた置換を古い座標で表示しない", async () => {
  const { edit, hold, stage } = mount();
  const first = hold();
  edit();
  const a = direct();
  await advance();
  const { showProvidedText } = stage("replace");
  edit("乙");
  first.release();
  await a;
  await advance(delay);
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(useProseStagingStore.getState().pending).toBeNull();
});

it("T10 直接保存の失敗時に再照合から再保存しない", async () => {
  const { edit, hold, stage, write } = mount();
  const first = hold();
  edit();
  const a = direct();
  await advance();
  const { showProvidedText } = stage();
  first.fail(new Error("first"));
  await expect(a).rejects.toThrow("first");
  await advance();
  expect(write).toHaveBeenCalledTimes(1);
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
  await advance(delay);
  expect(showProvidedText).toHaveBeenCalledTimes(1);
});

it("引渡し後に保存列が拒否されても未保存がなければ次の通知なしで一度表示する", async () => {
  const { stage, write } = mount();
  const saving = runCoordinatedDocumentSave(key, async () => {
    throw new Error("disk");
  });
  const { showProvidedText, atShow } = stage("append", true);
  expect(showProvidedText).not.toHaveBeenCalled();
  await act(async () => {
    await expect(saving).rejects.toThrow("disk");
  });
  await advance();
  expect(useProseStagingStore.getState().lastReleaseReason).toBe("save-failed");
  expect(atShow).toEqual([false]);
  expect(useProseStagingStore.getState().pending).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("引渡し後の保存列が失敗しても次の通常保存で再試行できる", async () => {
  const { edit, hold, stage, write } = mount();
  const first = hold();
  edit();
  const saving = direct();
  await advance();
  const { showProvidedText } = stage("append", true);
  await act(async () => {
    first.fail(new Error("disk"));
    await expect(saving).rejects.toThrow("disk");
  });
  await advance();
  expect(useProseStagingStore.getState().lastReleaseReason).toBe("save-failed");
  expect(write).toHaveBeenCalledOnce();
  expect(showProvidedText).not.toHaveBeenCalled();
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(2);
  expect(showProvidedText).toHaveBeenCalledOnce();
});

it("T10 文書排他中は待ち直さず解放時に一度だけ照合する", async () => {
  const { stage, write } = mount();
  const lease = acquireExclusiveDocumentMutationLease(key);
  const { showProvidedText } = stage();
  await advance();
  expect(showProvidedText).not.toHaveBeenCalled();
  lease.release();
  await advance();
  expect(write).not.toHaveBeenCalled();
  expect(showProvidedText).toHaveBeenCalledTimes(1);
});

it("T10 前倒し失敗の決着通知で提案側から再試行しない", async () => {
  const { save, edit, hold, stage, write } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  const { showProvidedText } = stage();
  first.fail(new Error("disk"));
  expect(await prepared).toBe("failed");
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(1);
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
});

it("T10 帯中も自動保存の失敗を直接保存の成功と取り違えない", async () => {
  const { save, edit, stage, write } = mount();
  edit();
  write.mockRejectedValueOnce(new Error("disk"));
  await advance(delay);
  conflict();
  save.pause();
  await direct();
  const { showProvidedText } = stage();
  await advance();
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
  expect(write).toHaveBeenCalledTimes(2);
});

// 提案の経路は前倒し（prepare）で保存する。保持の予約は書かず、提案も出さない（計画の要件）。
it("T10 保持の予約は提案の経路でも前倒しで書かず、提案を出さない", async () => {
  const { save, edit, stage, write } = mount();
  edit();
  save.schedule("keep");
  const { showProvidedText } = stage();
  await advance();
  expect(write).not.toHaveBeenCalled();
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
});

// 既存の呼び手（改名の波及の前・分割の AI 開始）は基点の schedule と flush で保存する。
// 提案の経路の前倒し（prepare）とは別の意味で、飛行中の追加入力まで保存し切る。
it("改名の波及の前の保存は、自分の保存の飛行中の追加入力まで保存し切る", async () => {
  const { edit, hold, row, write } = mount();
  const first = hold();
  edit("甲");
  await advance(delay);
  expect(write).toHaveBeenCalledTimes(1);
  edit("乙");
  const renamed = saveDocument(key, () => true);
  first.release();
  await renamed;
  expect(row.text).toBe("乙");
  expect(write).toHaveBeenCalledTimes(2);
  expect(pending()).toBe(false);
});

it("改名の波及の前の保存は、保持の予約があっても本文を保存する", async () => {
  const { save, edit, row, write } = mount();
  edit();
  save.schedule("keep");
  await saveDocument(key, () => true);
  expect(row.text).toBe("甲");
  expect(write).toHaveBeenCalledTimes(1);
  expect(pending()).toBe(false);
});

it("分割の AI 開始の保存は、直接保存の列の後に最新稿を保存してから返る", async () => {
  const { edit, hold, row } = mount();
  const first = hold();
  edit();
  const a = direct();
  await advance();
  const started = saveDocument(key, () => true);
  first.release();
  await a;
  await started;
  expect(row.text).toBe("甲");
  expect(pending()).toBe(false);
});

// 依頼が名指しした保持・直接保存の列・破壊的な lease・unmount の分岐を、
// 単一条件の変異で落ちる形で固定する。
it("保持の予約は前倒しせず、本文を書かずに予約を残す", async () => {
  const { save, edit, write } = mount();
  edit();
  save.schedule("keep");
  expect(await save.prepareSave()).toBe("deferred");
  await advance();
  expect(write).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
});

it("直接保存が列にある間は前倒しを合流させず、同期で延期する", async () => {
  const { save, edit, hold, write } = mount();
  const first = hold();
  edit();
  const a = direct();
  await advance();
  expect(save.prepareSave()).toBe("deferred");
  first.release();
  await a;
  await advance();
  expect(write).toHaveBeenCalledTimes(1);
});

it("破壊的な静止 lease の間は、前倒しせず書込みもしない", async () => {
  const { save, edit, write } = mount();
  edit();
  const lease = acquireQuiescenceLease("data-delete");
  expect(await save.prepareSave()).toBe("deferred");
  await advance();
  expect(write).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
  lease.release();
});

it("前倒しの保存が保留中に unmount しても、書込みは 1 回に保つ", async () => {
  const { save, edit, hold, close, row, write } = mount();
  const first = hold();
  edit();
  const prepared = save.prepareSave();
  await advance();
  close();
  first.release();
  expect(await prepared).toBe("deferred");
  await flushAllAutoSaves();
  await advance();
  expect(row.text).toBe("甲");
  expect(write).toHaveBeenCalledTimes(1);
});

describe("帯の保持の途中に届く 2 件目（場面）", () => {
  afterEach(() => {
    setUnseenWriteDelivery(null);
    sceneVersion.read = async () => 1;
  });
  const keep = async (save: ReturnType<typeof mount>["save"]) => {
    const view = render(
      <ExternalEditConflictBanner
        nodeId={key.id}
        documentKey={key}
        onKeepMine={save.handleKeepExternalEdit}
      />,
    );
    await act(async () => {
      fireEvent.click(view.getByTestId("external-edit-keep"));
    });
  };

  it.each(["先", "後"])(
    "版の読みの間に書かれたら保持を取りやめ、書かない（通知が%s）",
    async (order) => {
      const { save, edit, row } = mount();
      edit();
      conflict();
      const kept = useExternalWriteStore.getState().conflicts;
      let versionRead = false;
      sceneVersion.read = async () => {
        Object.assign(row, { version: 2, text: "2 件目" });
        if (order === "先") conflict();
        versionRead = true;
        return row.version;
      };
      setUnseenWriteDelivery(() => async () => {
        if (order === "後" && versionRead) conflict();
      });
      await keep(save);
      await advance(delay * 2);
      await act(async () => {
        await direct().catch(() => {});
      });
      await advance(delay * 2);
      expect(row.text).toBe("2 件目");
      expect(useExternalWriteStore.getState().conflicts).toBe(kept);
    },
  );

  it("2 件目が無ければ 1 回の保持で書き、帯を消す", async () => {
    const { save, edit, row } = mount();
    edit();
    conflict();
    row.version = 1;
    setUnseenWriteDelivery(() => async () => {});
    await keep(save);
    await advance(delay * 2);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(row).toEqual({ version: 2, text: "甲" });
  });
});

describe("登録した面の前倒し保存", () => {
  it("U1 読込中の中央は面なしの保存不要にせず、対象だけを止める", async () => {
    const { write, close } = mount({ loading: true });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "missing-surface",
    });
    await expect(
      saveDocumentAcrossSurfaces({ ...key, id: "other" }),
    ).resolves.toEqual({
      kind: "unneeded",
    });
    close();
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unneeded",
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("U4 読込済みで未編集の中央は保存不要", async () => {
    const { write } = mount();
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unneeded",
    });
    expect(write).not.toHaveBeenCalled();
  });

  function split() {
    const store = mockStore();
    const a = mount({ store });
    const b = mount({ store });
    // 同じ本文を写し合った未保存の二面。相手の保存時は本文を変えず版を引き継ぐ。
    a.lineage.load("tree");
    a.lineage.edited();
    b.lineage.load("tree");
    b.lineage.adopt(a.lineage.current());
    a.edit();
    b.edit();
    return { a, b, ...store };
  }

  it.each([false, true])(
    "U2 A が v1、B が v2 を確定し、A が v2 を引き継ぐ（同じ版で再読込: %s）",
    async (reloaded) => {
      const { a, b, write } = split();
      if (reloaded) {
        const adopt = a.gate.advancePeerSave;
        vi.spyOn(a.gate, "advancePeerSave").mockImplementationOnce(
          (binding) => {
            const adopted = adopt(binding);
            a.gate.commitLoad({ ...binding });
            return adopted;
          },
        );
      }
      const result = await saveDocumentAcrossSurfaces(key);
      expect(
        write.mock.calls.map(([, , options]) => options.baseVersion),
      ).toEqual([0, 1]);
      expect(a.gate.captureSave()?.binding.loadedVersion).toBe(2);
      expect(b.gate.captureSave()?.binding.loadedVersion).toBe(2);
      expect(result).toEqual(
        reloaded
          ? { kind: "unsettled", reason: "surface-changed" }
          : { kind: "all-persisted" },
      );
    },
  );

  it.each([false, true])(
    "U2/U3 B の保存中に A で追加入力: %s",
    async (edited) => {
      const { a, hold, row, write } = split();
      hold().release();
      const second = hold();
      const saving = saveDocumentAcrossSurfaces(key);
      await advance();
      expect(row.version).toBe(1);
      expect(write).toHaveBeenCalledTimes(2);
      expect(a.pane.isDirtyRef.current).toBe(false);
      if (edited) a.edit("乙");
      second.release();
      await expect(saving).resolves.toEqual(
        edited
          ? { kind: "unsettled", reason: "surface-changed" }
          : { kind: "all-persisted" },
      );
      expect(row.version).toBe(2);
      expect(a.pane.isDirtyRef.current).toBe(edited);
    },
  );

  it("P1 prepare の枝から確定版を settled として報告し、全件成立になる", async () => {
    const { edit, write } = mount();
    const options = { prepare: true, report: vi.fn() };
    edit();
    await saveDocument(key, () => true, options);
    expect(options.report).toHaveBeenCalledExactlyOnceWith({
      kind: "settled",
      version: 1,
    });
    edit("乙");
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "all-persisted",
    });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("P2 prepare なしでは従来どおり一度書いて void を返し、報告は次の prepare だけ", async () => {
    const { edit, write } = mount();
    const report = vi.fn();
    edit();
    await expect(saveDocument(key, () => true)).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    const normal = { prepare: false, report };
    await saveDocument(key, () => true, normal);
    expect(report).not.toHaveBeenCalled();
    const ahead = { prepare: true, report };
    await saveDocument(key, () => true, ahead);
    expect(report).toHaveBeenCalledExactlyOnceWith({ kind: "unneeded" });
    expect(write).toHaveBeenCalledOnce();
  });

  it("P3 failed の時は例外になり、失敗を一度だけ報告する", async () => {
    const { edit, write } = mount();
    const options = { prepare: true, report: vi.fn() };
    write.mockRejectedValueOnce(new Error("disk"));
    edit();
    await expect(saveDocument(key, () => true, options)).rejects.toThrow(
      AlreadyNotifiedSaveError,
    );
    expect(options.report).toHaveBeenCalledExactlyOnceWith({
      kind: "unsettled",
      reason: "failed",
    });
    await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
      kind: "unsettled",
      reason: "failed",
    });
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "clean の面にも相手の保存版が反映された時だけ成立する（反映: %s）",
    async (adopted) => {
      const { gate, write } = mount();
      const peer = createEditorInstanceId();
      registerSaveHandler(key, peer, async (_, options) => {
        if (adopted) {
          gate.advancePeerSave({
            ...gate.captureSave()!.binding,
            loadedVersion: 1,
          });
        }
        options?.report?.({ kind: "settled", version: 1 });
      });
      try {
        await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual(
          adopted
            ? { kind: "all-persisted" }
            : { kind: "unsettled", reason: "surface-changed" },
        );
        expect(write).not.toHaveBeenCalled();
      } finally {
        unregisterSaveHandler(key, peer);
      }
    },
  );

  it("別の面の完了までに投影が替われば、先に完了した面も成立と扱わない", async () => {
    const { projection, write } = mount();
    const peer = createEditorInstanceId();
    registerSaveHandler(key, peer, async (_, options) => {
      await Promise.resolve();
      projection.current = "next";
      options?.report?.({ kind: "unneeded" });
    });
    try {
      await expect(saveDocumentAcrossSurfaces(key)).resolves.toEqual({
        kind: "unsettled",
        reason: "surface-changed",
      });
      expect(write).not.toHaveBeenCalled();
    } finally {
      unregisterSaveHandler(key, peer);
    }
  });

  it("前倒しで世代が確定しなければ、書込み後も成立と扱わない", async () => {
    const { edit, hold, gate, write } = mount();
    const first = hold();
    edit();
    const saving = saveDocumentAcrossSurfaces(key);
    await advance();
    gate.markEdited();
    first.release();
    await expect(saving).resolves.toEqual({
      kind: "unsettled",
      reason: "surface-changed",
    });
    expect(write).toHaveBeenCalledOnce();
  });
});

it("書くものがない面は「不要」を同期で返す", () => {
  const { save, write } = mount();
  const report = vi.fn();
  expect(save.prepareSave(undefined, report)).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({ kind: "unneeded" });
  expect(write).not.toHaveBeenCalled();
});

it("未保存でない面は、呼び手の判定が通らなければ「不要」ではなく未発行を返す", () => {
  const { save, write } = mount();
  const report = vi.fn();
  expect(save.prepareSave(() => false, report)).toBe("deferred");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "not-issued",
  });
  expect(write).not.toHaveBeenCalled();
});

it("前倒しで現稿が確定したら版を付けて返す", async () => {
  const { save, edit, write } = mount();
  const report = vi.fn();
  edit();
  expect(await save.prepareSave(undefined, report)).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "settled",
    version: 1,
  });
  expect(write).toHaveBeenCalledOnce();
});

it("決着の判定中に編集の世代が進めば、書込み済みでも確定にしない", async () => {
  const { save, edit, gate, row, write } = mount();
  const report = vi.fn();
  const commit = gate.commitSave;
  let armed = false;
  vi.spyOn(gate, "commitSave").mockImplementationOnce((snapshot, binding) => {
    const committed = commit(snapshot, binding);
    armed = committed;
    return committed;
  });
  edit();
  const generation = gate.captureSave()?.editGeneration;
  // 書込みの確定後、決着の判定（result）で最初に呼ばれる canSave から世代を進める。
  const canSave = () => {
    if (armed) {
      armed = false;
      queueMicrotask(() => gate.markEdited());
    }
    return true;
  };
  expect(await save.prepareSave(canSave, report)).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "changed",
  });
  expect(gate.captureSave()?.editGeneration).toBe(generation! + 1);
  expect(row).toEqual({ version: 1, text: "甲" });
  expect(write).toHaveBeenCalledOnce();
});

it("保存中に入力した試行は、追従の保存の後も結果を変えない", async () => {
  const { save, edit, gate, hold, row, write } = mount();
  const report = vi.fn();
  const first = hold();
  edit();
  const prepared = save.prepareSave(undefined, report);
  await advance();
  gate.markEdited();
  edit("乙");
  first.release();
  expect(await prepared).toBe("deferred");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "changed",
  });
  await advance(delay - 1);
  expect(write).toHaveBeenCalledOnce();
  await advance(1);
  expect(row).toEqual({ version: 2, text: "乙" });
  expect(pending()).toBe(false);
  expect(report).toHaveBeenCalledOnce();
});

it("走っている保存に合流した試行を区別する", async () => {
  const { save, edit, hold, write } = mount();
  const report = vi.fn();
  const first = hold();
  edit();
  await advance(delay);
  const joined = save.prepareSave(undefined, report);
  await advance();
  expect(report).not.toHaveBeenCalled();
  first.release();
  expect(await joined).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "other-save",
  });
  expect(write).toHaveBeenCalledOnce();
});

it("直接の保存が確定した予約を外した試行を区別する", async () => {
  const { save, edit, write } = mount();
  const report = vi.fn();
  edit();
  await direct();
  expect(save.prepareSave(undefined, report)).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "other-save",
  });
  expect(pending()).toBe(false);
  expect(write).toHaveBeenCalledOnce();
});

it("世代が確定しなかった保存は、未保存の印がなくても確定にしない", async () => {
  const { save, edit, gate, pane } = mount();
  const report = vi.fn();
  const commit = gate.commitSave;
  vi.spyOn(gate, "commitSave").mockImplementationOnce((snapshot, binding) => {
    commit(snapshot, binding);
    pane.setDirtyRef.current(false);
    return false;
  });
  edit();
  expect(await save.prepareSave(undefined, report)).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "changed",
  });
});

it("面の版が保存の版と違えば確定にしない", async () => {
  const { save, edit, gate } = mount();
  const report = vi.fn();
  const commit = gate.commitSave;
  vi.spyOn(gate, "commitSave").mockImplementationOnce((snapshot, binding) => {
    commit(snapshot, binding);
    gate.advancePeerSave({
      ...binding,
      loadedVersion: binding.loadedVersion + 1,
    });
    return true;
  });
  edit();
  expect(await save.prepareSave(undefined, report)).toBe("done");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "changed",
  });
});

it("後ろに直接の保存が並んだ試行は確定にしない", async () => {
  const { save, edit, hold, write } = mount();
  const report = vi.fn();
  const first = hold();
  const second = hold();
  edit();
  const prepared = save.prepareSave(undefined, report);
  await advance();
  const later = direct();
  first.release();
  try {
    expect(await prepared).toBe("deferred");
    expect(write).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledExactlyOnceWith({
      kind: "unsettled",
      reason: "changed",
    });
  } finally {
    second.release();
    await later;
  }
});

it("列の先頭で判定が外れた試行は、書かずに返す", async () => {
  const { save, edit, write } = mount();
  const report = vi.fn();
  edit();
  const prepared = save.prepareSave(undefined, report);
  await Promise.resolve();
  expect(hasPendingCoordinatedDocumentMutation(key)).toBe(true);
  conflict();
  save.pause();
  expect(await prepared).toBe("deferred");
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "not-issued",
  });
  expect(write).not.toHaveBeenCalled();
  expect(pending()).toBe(true);
});

it("入場を拒まれた試行の結果は、後の通常の保存で変わらない", async () => {
  const { save, edit, write } = mount();
  const report = vi.fn();
  edit();
  const prepared = save.prepareSave(undefined, report);
  const lease = acquireExclusiveDocumentMutationLease(key);
  expect(await prepared).toBe("deferred");
  lease.release();
  expect(write).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "not-issued",
  });
  await advance(delay);
  expect(write).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledOnce();
});

it.each(["競合", "静止の lease", "保持の予約", "呼び手の判定", "未読込"])(
  "開始時に拒まれた試行は同期で返す：%s",
  (reason) => {
    const { save, edit, gate, write } = mount();
    const report = vi.fn();
    edit();
    if (reason === "競合") conflict();
    if (reason === "保持の予約") save.schedule("keep");
    if (reason === "未読込") gate.beginLoad();
    const lease =
      reason === "静止の lease" && acquireQuiescenceLease("data-delete");
    const prepared = save.prepareSave(() => reason !== "呼び手の判定", report);
    if (lease) lease.release();
    expect(prepared).toBe("deferred");
    expect(report).toHaveBeenCalledExactlyOnceWith({
      kind: "unsettled",
      reason: "not-issued",
    });
    expect(write).not.toHaveBeenCalled();
  },
);

it.each(["自分の保存", "以前の保存"])(
  "失敗は失敗として返す：%s",
  async (when) => {
    const { save, edit, write } = mount();
    const report = vi.fn();
    write.mockRejectedValueOnce(new Error("disk"));
    edit();
    if (when === "以前の保存") await advance(delay);
    expect(await save.prepareSave(undefined, report)).toBe("failed");
    expect(report).toHaveBeenCalledExactlyOnceWith({
      kind: "unsettled",
      reason: "failed",
    });
    await advance(delay);
    expect(write).toHaveBeenCalledOnce();
  },
);

it("保存中に面が外れた試行は確定にしない", async () => {
  const { save, edit, hold, close, write } = mount();
  const report = vi.fn();
  const first = hold();
  edit();
  const prepared = save.prepareSave(undefined, report);
  await advance();
  close();
  first.release();
  expect(await prepared).toBe("deferred");
  await advance();
  expect(report).toHaveBeenCalledExactlyOnceWith({
    kind: "unsettled",
    reason: "changed",
  });
  expect(write).toHaveBeenCalledOnce();
});

it.each(["clean", "未保存", "合流", "直接の保存の後"])(
  "受取口の有無で返り値と書込みが変わらない：%s",
  async (state) => {
    async function run(withReport: boolean) {
      const { save, edit, hold, write, row, close } = mount();
      const first = state === "合流" ? hold() : undefined;
      if (state !== "clean") edit();
      if (first) await advance(delay);
      if (state === "直接の保存の後") await direct();
      const prepared = withReport
        ? save.prepareSave(undefined, vi.fn())
        : save.prepareSave();
      first?.release();
      const result = {
        value: await prepared,
        sync: typeof prepared === "string",
        writes: write.mock.calls.map(([, doc]) => doc.textContent),
        version: row.version,
        pending: pending(),
      };
      close();
      await advance();
      write.mockRestore();
      return result;
    }
    const normal = await run(false);
    expect(await run(true)).toEqual(normal);
  },
);

it("走っている保存があっても、開始時に拒まれた試行は合流に数えない", async () => {
  const { save, edit, hold, write } = mount();
  const report = vi.fn();
  const first = hold();
  edit();
  await advance(delay);
  try {
    expect(save.prepareSave(() => false, report)).toBe("deferred");
    expect(report).toHaveBeenCalledExactlyOnceWith({
      kind: "unsettled",
      reason: "not-issued",
    });
  } finally {
    first.release();
    await advance();
  }
  expect(report).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
});
