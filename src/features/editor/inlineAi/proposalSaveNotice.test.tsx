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
    // 挿入・追記は保存後すぐ再表示される。開き直しまで残る置換で通知を調べる。
    mode: "replace",
    replaceFrom: 1,
    replaceTo: 3,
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

function start(enqueue = true) {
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

async function expired() {
  const hook = start();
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

it("期限の後に保存を確認できたら一度だけ知らせる", async () => {
  const { saving } = await expired();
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
  await expired();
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
  await expired();
  const lease = coordinator.acquireExclusiveDocumentMutationLease(key());
  await confirm();
  expect(toast.info).not.toHaveBeenCalled();
  lease.release();
  await settle();
  expectConfirmed();
});

it("提案を読み直す間に追加入力があれば、その保存を確認するまで知らせない", async () => {
  await expired();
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
  await expired();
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
  if (reason === "自動適用が受け持つ") proposal.mode = "append";
  await expired();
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

it("場面で「あとで」にした提案は知らせない", async () => {
  const { defer } = await expired();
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

it("受け直した後にもう一度期限が切れても、確認の知らせは一度だけ", async () => {
  await expired();
  act(() => state().enqueue({ ...proposal }));
  expire(i18next.t("inlineAi.proposalSavePaused"));
  expect(state().gate[proposal.sceneId].paused).toBe(true);
  await confirm();
  expect(toast.error).toHaveBeenCalledTimes(2);
  expectConfirmed();
});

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
  const hook = start();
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
  start();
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
  const { defer } = start(false);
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
    const { saving, unmount } = start();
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
  const { rerender } = await expired();
  rerender({ scene: proposal.sceneId, current: null });
  load.mockClear();
  await confirm();
  expect(load).toHaveBeenCalledOnce();
  expect(toast.info).not.toHaveBeenCalled();
});
