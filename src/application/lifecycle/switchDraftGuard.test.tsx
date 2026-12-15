// @vitest-environment happy-dom
import { cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import * as close from "@/application/bootstrap/closeUnload";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { invalidateWorkspaceProjectLoads } from "@/application/project/workspaceProjectCommands";
import {
  collectEditorRecoveryDrafts,
  registerRecoveryDraftProvider,
  unregisterRecoveryDraftProvider,
} from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { useGridBeatDraft } from "@/features/editor/beat/gridBeatMutationQueue";
import { createLatestValueDraftController } from "./latestValueDraftController";
import {
  finishBeatDraft,
  getBeatDraft,
  markBeatDraft,
} from "@/features/matrix/beatDraft";
import { BeatPopover } from "@/features/matrix/menu/BeatPopover";
import { runProjectLoadWithFailureToast } from "@/features/project/projectLoadFailure";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  hasUnresolvedEditorChanges,
  setUnresolvedEditorChanges,
} from "@/lib/editorQuiescence";
import { saveTextFile } from "@/lib/exportFile";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { registerQuiescenceParticipant } from "./quiescenceParticipants";
import { switchRefusedError } from "./quiescenceCoordinator";
import { _resetSwitchBlockedNoticeForTests } from "./switchBlockedNotice";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }));
vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));
vi.mock(import("@/lib/tauri"), async (original) => ({
  ...(await original()),
  invoke: vi.fn(),
}));

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const notices = vi.mocked(toast.error);
const dismissNotice = vi.mocked(toast.dismiss);
const noticeIdPattern = /^switch-blocked-by-unsaved:\d+$/;
const save = vi.mocked(saveTextFile);
const field = "matrix";
const instance = createEditorInstanceId();
const editMatrix = (text = "ビート") => markBeatDraft(field, text, vi.fn());
const cancel = () => finishBeatDraft(field, getBeatDraft(field)!);
function popover() {
  const view = render(
    <BeatPopover
      field={field}
      initialText=""
      anchorX={0}
      anchorY={0}
      onClose={vi.fn()}
      onConfirm={async () => {
        throw Error();
      }}
    />,
  );
  return { input: view.getByRole("textbox"), leave: view.unmount };
}
function action() {
  const item = notices.mock.lastCall?.[1]?.action;
  if (
    !item ||
    typeof item !== "object" ||
    !("onClick" in item) ||
    typeof item.onClick !== "function"
  )
    throw Error("操作なし");
  const click = item.onClick;
  return () => Reflect.apply(click, item, []);
}

describe.each(["作品", "作業場"])("%s切替の稿の保護", (route) => {
  const project = route === "作品";
  const message = () =>
    i18next.t(project ? "project.switchFailed" : "autoSave.unresolvedChanges");
  const load = vi.fn(useProjectStore.getState().loadProject);
  const open = vi.fn(useWorkspaceStore.getState().openWorkspace);
  const attempt = project ? load : open;
  const start = (target = "B") =>
    project ? runProjectLoadWithFailureToast(() => load(target)) : open(target);
  const discard = vi.fn();
  const recovery = vi.fn<() => unknown>();
  let unregister: () => void;
  let text: string;
  let generation: number;
  let release: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSwitchBlockedNoticeForTests();
    vi.spyOn(close, "discardCloseDrafts");
    useWorkspaceStore.setState({
      view: "editor",
      activeWorkspacePath: "/A",
      workspaceOpenRevision: 1,
      workspaceHydrated: true,
      openWorkspace: open,
    });
    setCurrentWorkspaceIdentity({ path: "/A", openRevision: 1 });
    useProjectStore.setState({ currentProjectId: "A" });
    text = "元の稿";
    generation = 1;
    recovery.mockReset().mockReturnValue(null);
    unregister = registerQuiescenceParticipant({
      id: "other",
      flush: async () => {
        throw Error("保存失敗");
      },
      discard,
      recovery,
    });
    registerRecoveryDraftProvider(
      "scene",
      instance,
      () => (text ? { plainText: text, prosemirror: {} } : null),
      () => generation,
    );
    const dialog = new Promise<void>((resolve) => {
      release = resolve;
    });
    save.mockReset().mockImplementation(async () => {
      await dialog;
      return "saved.json";
    });
  });
  afterEach(async () => {
    release();
    await tick();
    cleanup();
    if (getBeatDraft(field)) await cancel();
    unregister();
    unregisterRecoveryDraftProvider("scene", instance);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
    useProjectStore.setState(useProjectStore.getInitialState());
    setCurrentWorkspaceIdentity(null);
    vi.restoreAllMocks();
  });
  async function preserved(attempts = 1, errors = 1) {
    release();
    await tick();
    expect(close.discardCloseDrafts).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(attempts);
    expect(notices).toHaveBeenCalledTimes(errors);
  }
  function checkFile() {
    expect(save).toHaveBeenCalledOnce();
    expect(JSON.parse(save.mock.calls[0][2])).toEqual({
      format: "grimodex-recovery-v1",
      createdAt: expect.any(String),
      failures: expect.any(Array),
      documents: collectEditorRecoveryDrafts(),
      participants: [],
      providers: [],
    });
  }

  it.each(["単独", "混在", "離脱後の失敗", "保存中", "変換中"])(
    "Matrix %s は操作なし",
    async (when) => {
      if (when === "単独") {
        unregister();
        text = "";
      }
      const { input, leave } = popover();
      if (when === "変換中") fireEvent.compositionStart(input);
      else fireEvent.change(input, { target: { value: "ビート" } });
      if (when === "離脱後の失敗") {
        fireEvent.keyDown(input, { key: "Enter" });
        leave();
        await tick();
      }
      const draft = getBeatDraft(field)!;
      let finish!: () => void;
      const saving =
        when === "保存中"
          ? finishBeatDraft(
              field,
              draft,
              () =>
                new Promise<void>((_, reject) => {
                  finish = () => reject(Error());
                }),
            )
          : null;
      try {
        await start();
        await preserved();
      } finally {
        finish?.();
        await saving;
      }
      if (when === "単独") {
        expect(notices).toHaveBeenCalledExactlyOnceWith(message());
      } else {
        // ほかに書き出せる稿が残るので、操作を外して常駐させる（次の試みで消える）。
        expect(notices).toHaveBeenCalledExactlyOnceWith(message(), {
          id: expect.stringMatching(noticeIdPattern),
          duration: Infinity,
        });
        expect(notices.mock.lastCall?.[1]).not.toHaveProperty("action");
      }
      expect(getBeatDraft(field)).toBe(draft);
      expect(draft.text).toBe(when === "変換中" ? "" : "ビート");
      expect(hasUnresolvedEditorChanges()).toBe(true);
      expect(save).not.toHaveBeenCalled();
    },
  );

  it.each(["通知後", "入力", "再編集", "取消", "離脱と再表示"])(
    "Matrix の%sで古い操作を無効にする",
    async (when) => {
      await start();
      const click = action();
      if (when !== "通知後") click();
      const { input, leave } = popover();
      fireEvent.change(input, { target: { value: "追記" } });
      if (when === "通知後") click();
      if (when === "再編集")
        fireEvent.change(input, { target: { value: "再編集" } });
      if (when === "取消") fireEvent.keyDown(input, { key: "Escape" });
      if (when === "離脱と再表示") {
        leave();
        expect(popover().input).toHaveValue("追記");
      }
      await preserved();
      if (when === "通知後") expect(save).not.toHaveBeenCalled();
      else checkFile();
      expect(hasUnresolvedEditorChanges()).toBe(when !== "取消");
      expect(getBeatDraft(field)?.text).toBe(
        when === "取消" ? undefined : when === "再編集" ? "再編集" : "追記",
      );
    },
  );

  describe.each(["通知後", "書出中"])("%s", (when) => {
    it.each([
      "本文",
      "同値",
      "解消",
      "束縛",
      "作品往復",
      "読込世代",
      "新しい試み",
      "読取失敗",
    ])("%sなら破棄も再試行もしない", async (what) => {
      await start();
      const click = action();
      const before = collectEditorRecoveryDrafts();
      if (when === "書出中") click();
      if (what === "本文") text = "新しい文";
      if (what === "同値") generation += 2;
      if (what === "解消") text = "";
      if (what === "束縛")
        setCurrentWorkspaceIdentity({ path: "/A", openRevision: 2 });
      if (what === "作品往復") {
        publishCurrentProjectId("別");
        publishCurrentProjectId("A");
      }
      if (what === "読込世代") invalidateWorkspaceProjectLoads();
      if (what === "新しい試み") await start("C");
      if (what === "読取失敗")
        recovery.mockImplementation(() => {
          throw Error();
        });
      if (when === "通知後") click();
      const count = what === "新しい試み" ? 2 : 1;
      await preserved(count, count);
      if (when === "通知後") expect(save).not.toHaveBeenCalled();
      else expect(JSON.parse(save.mock.calls[0][2]).documents).toEqual(before);
      if (what === "本文")
        expect(collectEditorRecoveryDrafts()).toMatchObject([
          { plainText: "新しい文" },
        ]);
    });
  });

  it.each(["Grid", "本文", "作業場", "パス検証"])(
    "%s が登録や切替に至らず戻っても古い操作を無効にする",
    async (what) => {
      await start();
      const click = action();
      if (what === "Grid") {
        const draft = createLatestValueDraftController(
          "field",
          "",
          async () => {},
        );
        const { result } = renderHook(() =>
          useGridBeatDraft("scene", draft, true),
        );
        for (const value of ["編集", ""]) {
          draft.markDirty(value);
          result.current.update();
        }
      } else if (what === "本文") {
        setUnresolvedEditorChanges(true);
        setUnresolvedEditorChanges(false);
      } else if (what === "作業場") {
        setCurrentWorkspaceIdentity(null);
        setCurrentWorkspaceIdentity({ path: "/A", openRevision: 1 });
      } else {
        await useWorkspaceStore.getState().openRecentWorkspace("/missing");
      }
      click();
      await preserved();
      expect(save).not.toHaveBeenCalled();
    },
  );

  it("書き出した後の同じ参加者の回復値が変われば破棄しない", async () => {
    const draft = { text: "初稿" };
    recovery.mockReturnValue(draft);
    await start();
    action()();
    draft.text = "改稿";
    await preserved();
    expect(JSON.parse(save.mock.calls[0][2]).participants).toEqual([
      { text: "初稿" },
    ]);
  });

  it("通知の写しが読めなければ例外を出さず文だけを知らせる", async () => {
    recovery.mockImplementation(() => {
      throw Error();
    });
    await start();
    expect(notices).toHaveBeenCalledExactlyOnceWith(message());
    await preserved();
  });

  it("押下の照合中に Matrix ができたら書き出しにも進まない", async () => {
    await start();
    recovery.mockImplementationOnce(() => {
      editMatrix();
      return null;
    });
    action()();
    await preserved();
    expect(save).not.toHaveBeenCalled();
  });

  it("完了時の読み直し中に Matrix を開いて取り消しても破棄しない", async () => {
    await start();
    action()();
    recovery.mockImplementationOnce(() => {
      editMatrix();
      void cancel();
      return null;
    });
    await preserved();
    checkFile();
  });

  it("書き出すエラー名を読む間にできた Matrix も保存直前に拒む", async () => {
    const failure = new Error();
    Object.defineProperty(failure, "name", {
      get: () => {
        editMatrix();
        return "Error";
      },
    });
    const unregisterWriter = registerQuiescenceProvider({
      id: createQuiescenceProviderId("failed-writer"),
      stage: "autosave",
      flush: async () => {
        throw failure;
      },
    });
    try {
      await start();
      expect(getBeatDraft(field)).toBeUndefined();
      action()();
      await preserved();
      expect(getBeatDraft(field)?.text).toBe("ビート");
      expect(save).not.toHaveBeenCalled();
    } finally {
      unregisterWriter();
    }
  });

  it.each(["取消", "失敗"])("書き出しの%s", async (result) => {
    if (result === "取消") save.mockResolvedValueOnce(null);
    else save.mockRejectedValueOnce(Error());
    await start();
    action()();
    await preserved(1, result === "取消" ? 1 : 2);
    checkFile();
    if (result === "失敗")
      expect(notices).toHaveBeenLastCalledWith(
        i18next.t("closeSaveFailure.exportFailed"),
      );
  });

  it("Matrix 解消後の新しい操作だけを一度受ける", async () => {
    editMatrix();
    await start();
    await cancel();
    await start("C");
    const click = action();
    click();
    click();
    checkFile();
    release();
    await tick();
    expect(close.discardCloseDrafts).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledOnce();
    expect(attempt.mock.calls.map(([target]) => target)).toEqual([
      "B",
      "C",
      "C",
    ]);
  });

  it("Matrix と書き出せる稿が混在する知らせは、次の試みで消す", async () => {
    editMatrix();
    await start();
    const id = notices.mock.lastCall?.[1]?.id;
    expect(id).toEqual(expect.stringMatching(noticeIdPattern));
    expect(dismissNotice).not.toHaveBeenCalledWith(id);
    await start("C");
    expect(dismissNotice).toHaveBeenCalledWith(id);
  });

  it("Matrix があって写しが読めなくても、例外を出さず操作なしの文だけを知らせる", async () => {
    editMatrix();
    recovery.mockImplementation(() => {
      throw Error();
    });
    await start();
    expect(notices).toHaveBeenCalledExactlyOnceWith(message());
    await preserved();
  });

  it("保存の dialog を待つ間に新しい試みが始まり書き出しが失敗しても、失敗の知らせを出す", async () => {
    await start();
    const click = action();
    let fail!: (error: Error) => void;
    save.mockImplementationOnce(
      () =>
        new Promise<string | null>((_, reject) => {
          fail = reject;
        }),
    );
    click();
    await start("C");
    fail(Error("書き出し失敗"));
    await vi.waitFor(() =>
      expect(notices).toHaveBeenLastCalledWith(
        i18next.t("closeSaveFailure.exportFailed"),
      ),
    );
    expect(notices).toHaveBeenCalledTimes(3);
    expect(close.discardCloseDrafts).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});

it("新しい作品切替の後で届いた古い拒否に操作を付けない", async () => {
  const unregister = registerQuiescenceParticipant({
    id: "old",
    flush: async () => {},
    recovery: () => ({ text: "稿" }),
  });
  try {
    let reject!: (error: Error) => void;
    const first = runProjectLoadWithFailureToast(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    );
    await runProjectLoadWithFailureToast(async () => {});
    notices.mockClear();
    reject(switchRefusedError());
    await first;
    expect(notices.mock.lastCall?.[1]?.action).toBeUndefined();
  } finally {
    unregister();
  }
});
