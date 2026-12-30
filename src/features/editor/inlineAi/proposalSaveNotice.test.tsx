// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  isAutoAcceptEnabled,
  setAutoApplyUnapplied,
} from "@/features/agent-writes/autoAcceptGate";
import {
  loadLatestProposedProse,
  loadProposedProseById,
} from "@/features/agent-writes/prose";
import { markProseDeferred } from "@/features/agent-writes/proseDeferral";
import {
  useProseStagingStore as staging,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import * as autoSave from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import * as coordinator from "../document/documentSaveCoordinator";
import * as registry from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { useInlineAiStore } from "./inlineAiStore";
import { useAgentProseStaging } from "./useAgentProseStaging";

vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: vi.fn(),
  loadProposedProseById: vi.fn(),
}));
vi.mock("@/features/agent-writes/proseDeferral", () => ({
  markProseDeferred: vi.fn(async () => {}),
  isProseDeferred: vi.fn(async () => false),
}));
vi.mock("../editorSaveRegistry", async (original) => ({
  ...(await original<typeof import("../editorSaveRegistry")>()),
  saveDocument: vi.fn(),
}));
vi.mock("@/features/agent-writes/autoAcceptGate", async (original) => ({
  ...(await original<
    typeof import("@/features/agent-writes/autoAcceptGate")
  >()),
  isAutoAcceptEnabled: vi.fn(async () => false),
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const load = vi.mocked(loadLatestProposedProse);
const save = vi.mocked(registry.saveDocument);
const showProvidedText = vi.fn(() => true);
const state = staging.getState;
let proposal: PendingProseProposal;
let serial = 0;
const key = () => documentKeyForEditor("scene", proposal.sceneId);
const dirty = (value: boolean) =>
  useEditorSessionStore.getState().setDocumentDirty(key(), value);

function gate() {
  let release!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    release = yes;
    reject = no;
  });
  return { promise, release, reject };
}

beforeEach(async () => {
  await i18next.changeLanguage("ja");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  publishCurrentProjectId("project");
  setCurrentWorkspaceIdentity({ path: "/notice.gdx", openRevision: 1 });
  serial++;
  proposal = {
    sceneId: `scene-${serial}`,
    stagingId: `proposal-${serial}`,
    mode: "insert",
    text: "提案",
  };
  load.mockImplementation(async (id) =>
    id === proposal.sceneId ? proposal : null,
  );
  vi.mocked(loadProposedProseById).mockImplementation(async (id, scope) =>
    id === proposal.stagingId &&
    scope.sceneId === proposal.sceneId &&
    scope.projectId === "project"
      ? proposal
      : null,
  );
  vi.mocked(isAutoAcceptEnabled).mockResolvedValue(false);
});

afterEach(() => {
  cleanup();
  state().reproposalHold?.release("left-scene");
  setAutoApplyUnapplied(proposal.stagingId, false);
  staging.setState(staging.getInitialState(), true);
  useInlineAiStore.getState().reset();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  coordinator._resetDocumentSaveCoordinatorForTests();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  load.mockReset();
  save.mockReset();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function start(mode: PendingProseProposal["mode"] = "insert", enqueue = true) {
  proposal = {
    ...proposal,
    mode,
    ...(mode === "replace" && { replaceFrom: 1, replaceTo: 3 }),
  };
  const saving = gate();
  save.mockReturnValue(saving.promise);
  dirty(true);
  if (enqueue) state().enqueue(proposal);
  else load.mockResolvedValueOnce(null); // pending があると初読は行わない。
  const doc = { content: { size: 10 }, eq: (other: unknown) => other === doc };
  const editor = {
    state: { doc },
    view: { dom: document.createElement("div"), composing: false },
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as Editor;
  const api = {
    showProvidedText,
    accept: vi.fn(),
    rejectOrAbort: () => useInlineAiStore.getState().reset(),
    getActiveStagingId: () => useInlineAiStore.getState().stagingId,
  };
  const ports = {
    captureSave: () => null,
    isCurrentEditor: () => true,
    persist: vi.fn(async () => {}),
    reload: vi.fn(),
  };
  const hook = renderHook(
    ({ scene, current }: { scene: string; current: Editor | null }) =>
      useAgentProseStaging(current, scene, api, 0, ports),
    {
      initialProps: {
        scene: proposal.sceneId,
        current: editor as Editor | null,
      },
    },
  );
  async function defer(stagingId: string) {
    act(() =>
      useInlineAiStore.setState({
        status: "diffShown",
        activeEditor: editor,
        sessionId: "preview",
        stagingId,
      }),
    );
    await act(() => hook.result.current.deferWithStaging());
    expect(markProseDeferred).toHaveBeenCalledWith(stagingId);
  }
  return {
    ...hook,
    saving,
    defer,
    switchScene: (scene: string) => hook.rerender({ scene, current: editor }),
  };
}

function advanceToDeadline() {
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
}

function expire(message = i18next.t("inlineAi.proposalSaveNotConfirmed")) {
  advanceToDeadline();
  expect(state().pending).toBeNull();
  expect(toast.error).toHaveBeenLastCalledWith(message);
}

async function settle() {
  await act(async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function expired(mode: PendingProseProposal["mode"] = "insert") {
  const hook = start(mode);
  expire();
  await settle();
  return hook;
}

async function confirm() {
  dirty(false);
  await settle();
}

function expectConfirmed() {
  expect(toast.info).toHaveBeenCalledExactlyOnceWith(
    i18next.t("inlineAi.proposalSaveConfirmed"),
  );
}

const orders = [
  ["insert", "保存確認が先"],
  ["insert", "読みが先"],
  ["append", "保存確認が先"],
  ["append", "読みが先"],
] as const;

function delayRead() {
  const reading = gate();
  const byId = vi.mocked(loadProposedProseById);
  const read = byId.getMockImplementation()!;
  byId.mockImplementationOnce(async (...args) => {
    await reading.promise;
    return read(...args);
  });
  return reading;
}

function expectShownWithoutNotice() {
  expect(showProvidedText).toHaveBeenCalledExactlyOnceWith(
    proposal.text,
    expect.objectContaining({ stagingId: proposal.stagingId }),
  );
  expect(toast.info).not.toHaveBeenCalled();
}

it.each(orders)(
  "期限前に保存と提案の読みが終われば一度だけ表示し、知らせない（%s、%s）",
  async (mode, order) => {
    const { saving } = start(mode, false);
    const saved = coordinator.runCoordinatedDocumentSave(key(), async () => {
      await saving.promise;
      dirty(false);
    });
    const reading = delayRead();
    act(() => state().enqueueArrival(proposal));
    expect(loadProposedProseById).toHaveBeenCalledOnce();
    if (order === "保存確認が先") saving.release();
    else reading.release();
    await settle();
    expect(state().pending).toBe(order === "保存確認が先" ? null : proposal);
    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    expect(showProvidedText).not.toHaveBeenCalled();
    saving.release();
    reading.release();
    await saved;
    await settle();
    advanceToDeadline();
    expect(toast.error).not.toHaveBeenCalled();
    expectShownWithoutNotice();
  },
);

it.each(orders)(
  "初回の期限後は保存確認と再表示の読みの順によらず一度だけ表示し、知らせない（%s、%s）",
  async (mode, order) => {
    const { saving } = await expired(mode);
    const reading = delayRead();
    // 未保存の印を下ろして両方の照合を始め、通知側の最新行は保存の応答と一緒に返す。
    load.mockImplementationOnce(async () => {
      await saving.promise;
      return proposal;
    });
    await confirm();
    expect(load).toHaveBeenCalledExactlyOnceWith(proposal.sceneId);
    expect(loadProposedProseById).toHaveBeenCalledExactlyOnceWith(
      proposal.stagingId,
      { projectId: "project", sceneId: proposal.sceneId },
    );
    if (order === "保存確認が先") {
      saving.release();
      await settle();
      expect(showProvidedText).not.toHaveBeenCalled();
      expect(toast.info).not.toHaveBeenCalled();
      reading.release();
    } else {
      reading.release();
      await settle();
      expectShownWithoutNotice();
      saving.release();
    }
    await settle();
    expectShownWithoutNotice();
    dirty(true);
    await confirm();
    expectShownWithoutNotice();
    expect(save).toHaveBeenCalledOnce();
    expect(state().pending).toBeNull();
  },
);

it("保存確認の読みの間に表示が停止したら、読み終えてから一度だけ知らせる", async () => {
  await expired();
  const reading = delayRead();
  const checking = gate();
  load.mockImplementationOnce(async () => {
    await checking.promise;
    return proposal;
  });
  await confirm();
  expect(load).toHaveBeenCalledOnce();
  expect(toast.info).not.toHaveBeenCalled();
  act(() => state().failStreak(proposal.sceneId));
  expect(state().gate[proposal.sceneId].paused).toBe(true);
  checking.release();
  reading.release();
  await settle();
  expectConfirmed();
  expect(showProvidedText).not.toHaveBeenCalled();
});

it("置換は期限の後に保存を確認できたら一度だけ知らせる", async () => {
  const { saving } = await expired("replace");
  expect(toast.info).not.toHaveBeenCalled();
  saving.release();
  await confirm();
  expectConfirmed();
  dirty(true);
  await confirm();
  expectConfirmed();
  expect(showProvidedText).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledOnce();
  expect(state().pending).toBeNull();
});

it("未保存の印が下りても保存列が残る間は知らせず、決着の後に一度だけ知らせる", async () => {
  await expired("replace");
  const tail = gate();
  const saving = coordinator.runCoordinatedDocumentSave(key(), async () => {
    dirty(false);
    await tail.promise;
  });
  await settle();
  expect(coordinator.hasPendingCoordinatedDocumentMutation(key())).toBe(true);
  expect(toast.info).not.toHaveBeenCalled();
  tail.release();
  await saving;
  await settle();
  expectConfirmed();
});

it("文書の排他の間は知らせず、解除の後に一度だけ知らせる", async () => {
  await expired("replace");
  const lease = coordinator.acquireExclusiveDocumentMutationLease(key());
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
  lease.release();
  await settle();
  expectConfirmed();
});

it("提案を読み直す間に追加入力があれば、その保存を確認するまで知らせない", async () => {
  await expired("replace");
  const reading = gate();
  load.mockClear().mockImplementationOnce(async () => {
    await reading.promise;
    return proposal;
  });
  await confirm();
  dirty(true);
  await settle();
  expect(load).toHaveBeenCalledOnce();
  reading.release();
  await settle();
  expect(toast.info).not.toHaveBeenCalled();
  await confirm();
  expectConfirmed();
});

it("別の生成の間は知らせず、終わった後に一度だけ知らせる", async () => {
  await expired("replace");
  act(() => useInlineAiStore.setState({ status: "generating" }));
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
  act(() => useInlineAiStore.getState().reset());
  await settle();
  expectConfirmed();
});

it.each([
  "反映済み",
  "破棄済み",
  "最新が別の提案",
  "自動適用が受け持つ",
  "外部の版の再読込み",
  "作品の切替",
  "作業場の切替",
  "提案の読みの失敗",
])("%s なら知らせない", async (reason) => {
  await expired(reason === "自動適用が受け持つ" ? "append" : "replace");
  switch (reason) {
    case "反映済み":
    case "破棄済み":
      load.mockResolvedValueOnce(null);
      break;
    case "最新が別の提案":
      load.mockResolvedValueOnce({ ...proposal, stagingId: "other" });
      break;
    case "自動適用が受け持つ":
      vi.mocked(isAutoAcceptEnabled).mockResolvedValueOnce(true);
      act(() => state().failStreak(proposal.sceneId));
      break;
    case "外部の版の再読込み":
      useExternalWriteStore.getState().bumpReloadNonce(key());
      break;
    case "作品の切替":
      publishCurrentProjectId("other");
      break;
    case "作業場の切替":
      setCurrentWorkspaceIdentity({ path: "/notice.gdx", openRevision: 2 });
      break;
    case "提案の読みの失敗":
      load.mockRejectedValueOnce(new Error("read rejected"));
  }
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
  publishCurrentProjectId("project");
  setCurrentWorkspaceIdentity({ path: "/notice.gdx", openRevision: 1 });
  dirty(true);
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
});

it("自動適用がオフなら追記提案の保存確認を知らせる", async () => {
  await expired("append");
  act(() => state().failStreak(proposal.sceneId));
  vi.mocked(isAutoAcceptEnabled).mockResolvedValueOnce(false);
  await confirm();
  expectConfirmed();
});

it("場面で「あとで」にした提案は知らせない", async () => {
  const { defer } = await expired("replace");
  await defer(proposal.stagingId);
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
});

it("同じ提案を受け直したら知らせず、既存の表示に任せる", async () => {
  const { saving } = await expired();
  load.mockClear();
  act(() => state().enqueue({ ...proposal }));
  dirty(false);
  saving.release();
  await settle();
  expect(showProvidedText).toHaveBeenCalledOnce();
  expect(load).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
});

it.each(["insert", "append", "replace"] as const)(
  "受け直した後にもう一度期限が切れても、確認の知らせは一度だけ（%s）",
  async (mode) => {
    await expired(mode);
    act(() => state().enqueue({ ...proposal }));
    expire(i18next.t("inlineAi.proposalSavePaused"));
    expect(state().gate[proposal.sceneId].paused).toBe(true);
    await confirm();
    expect(toast.error).toHaveBeenCalledTimes(2);
    expectConfirmed();
    expect(showProvidedText).not.toHaveBeenCalled();
  },
);

it("優先の期限が先に切れた時は見張らない", async () => {
  acquireReproposalPriority(
    {
      sceneId: proposal.sceneId,
      documentKey: encodeDocumentKey(key()),
      projectionKey: null,
      groupIndex: 0,
    },
    proposal.stagingId,
  );
  vi.advanceTimersByTime(100);
  start();
  advanceToDeadline();
  expect(state().lastReleaseReason).toBe("expired");
  await confirm();
  expect(toast.error).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
});

it.each([
  "読込み前の場面の切替",
  "読込み前のunmount",
  "読込み後の場面の切替",
  "読込み後のunmount",
])("%s で購読を解く", async (exit) => {
  const hook = start("replace");
  const dirtySubscribe = useEditorSessionStore.subscribe;
  const autoSubscribe = autoSave.subscribeAutoSaveUnsavedState;
  const leaseSubscribe = coordinator.subscribeExclusiveDocumentLease;
  const dirtySpy = vi
    .spyOn(useEditorSessionStore, "subscribe")
    .mockImplementation((listener) => vi.fn(dirtySubscribe(listener)));
  const autoSpy = vi
    .spyOn(autoSave, "subscribeAutoSaveUnsavedState")
    .mockImplementation((listener) => vi.fn(autoSubscribe(listener)));
  const leaseSpy = vi
    .spyOn(coordinator, "subscribeExclusiveDocumentLease")
    .mockImplementation((document, listener) =>
      vi.fn(leaseSubscribe(document, listener)),
    );
  expire();
  const loaded = exit.startsWith("読込み後");
  if (loaded) await settle();
  if (exit.endsWith("unmount")) hook.unmount();
  else hook.switchScene("another");
  await confirm();
  expect(
    load.mock.calls.filter(([scene]) => scene === proposal.sceneId),
  ).toHaveLength(0);
  expect(loadProposedProseById).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
  for (const spy of [dirtySpy, autoSpy, leaseSpy]) {
    expect(spy).toHaveBeenCalledTimes(loaded ? 1 : 0);
    if (loaded) expect(spy.mock.results[0].value).toHaveBeenCalledOnce();
  }
});

it("場面を切り替えて戻すと提案を読み直して表示する", async () => {
  const { switchScene } = await expired();
  switchScene("another");
  await confirm();
  switchScene(proposal.sceneId);
  await settle();
  expect(loadProposedProseById).toHaveBeenCalledExactlyOnceWith(
    proposal.stagingId,
    { projectId: "project", sceneId: proposal.sceneId },
  );
  expect(showProvidedText).toHaveBeenCalledExactlyOnceWith(
    proposal.text,
    expect.objectContaining({ stagingId: proposal.stagingId }),
  );
  expect(toast.info).not.toHaveBeenCalled();
});

it("知らせの文を日本語と英語で固定する", () => {
  expect(ja.inlineAi).toMatchObject({
    proposalSaveConfirmed:
      "本文の保存を確認できました。止めていた提案は、場面を開き直すと表示されます。本文が変わって位置が合わない提案は表示されません。",
    proposalSaveConfirmedUnavailable:
      "本文の保存を確認できました。本文が変わったため、残っていた提案は表示できません。",
  });
  expect(en.inlineAi).toMatchObject({
    proposalSaveConfirmed:
      "The text is saved. Paused proposals will appear when you reopen the scene. Proposals whose position no longer fits because the text changed will not appear.",
    proposalSaveConfirmedUnavailable:
      "The text is saved. The remaining proposal can no longer be shown because the text changed.",
  });
});

it.each([
  "全部の破棄",
  "文書の破棄",
  "組 0 の破棄",
  "組 1 の破棄",
  "読込み前の全部の破棄",
  "保存待ちの間の全部の破棄",
])("%s の後は知らせない", async (when) => {
  start("replace");
  const waiting = when.startsWith("保存待ち");
  if (!waiting) expire();
  if (!when.startsWith("読込み前")) await settle();
  if (when === "文書の破棄") registry.discardRegisteredDocumentDrafts(key());
  else if (when.startsWith("組"))
    registry.discardDocumentInGroup(
      proposal.sceneId,
      when.includes("0") ? 0 : 1,
    );
  else registry.discardAllRegisteredEditorDrafts();
  if (waiting) expire();
  await confirm();
  dirty(true);
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledOnce();
});

it("「あとで」にした新しい提案が先に出る時は知らせない", async () => {
  const { defer } = start("replace", false);
  const newer = { ...proposal, stagingId: `new-${serial}` };
  await defer(newer.stagingId);
  load.mockImplementation(async (_, exclude) =>
    exclude?.includes(newer.stagingId) ? proposal : newer,
  );
  await act(async () => state().requestResurface(proposal.sceneId));
  expect(state().pending?.stagingId).toBe(proposal.stagingId);
  expire();
  load.mockClear();
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledExactlyOnceWith(proposal.sceneId);
});

it.each(["保存の成功", "保存の reject", "unmount", "知らせた後"])(
  "期限以外で待ちが終わると破棄の登録を外す（%s）",
  async (exit) => {
    const register = vi.spyOn(registry, "registerDiscardHandler");
    const unregister = vi.spyOn(registry, "unregisterDiscardHandler");
    const { saving, unmount } = start(
      exit === "知らせた後" ? "replace" : "insert",
    );
    expect(register).toHaveBeenCalledTimes(2);
    const calls = register.mock.calls;
    expect(calls.map(([, , , group]) => group)).toEqual([0, 1]);
    expect(calls[0][1]).not.toBe(calls[1][1]);
    if (exit === "unmount") unmount();
    else if (exit === "保存の reject")
      saving.reject(new Error("save rejected"));
    else {
      if (exit === "知らせた後") expire();
      dirty(false);
      saving.release();
    }
    await settle();
    if (exit === "知らせた後") expectConfirmed();
    expect(unregister).toHaveBeenCalledTimes(2);
    for (const [, id, handler] of calls)
      expect(unregister).toHaveBeenCalledWith(key(), id, handler);
  },
);

it("置換の提案で editor が無い時は、どちらの文も出さない", async () => {
  const { rerender } = await expired("replace");
  rerender({ scene: proposal.sceneId, current: null });
  load.mockClear();
  await confirm();
  expect(load).toHaveBeenCalledOnce();
  expect(toast.info).not.toHaveBeenCalled();
});
