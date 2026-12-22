// @vitest-environment happy-dom
import { useLayoutEffect, useRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { useProjectStore } from "@/features/project/projectStore";
import { useAutoSave } from "@/hooks/useAutoSave";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import {
  _resetDocumentSaveCoordinatorForTests,
  awaitCoordinatedDocumentMutationsForDocuments,
  DocumentQuiescenceLimitError,
  hasPendingCoordinatedDocumentMutation,
  runCoordinatedDocumentSave,
} from "../document/documentSaveCoordinator";
import { saveDocument, saveScene } from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { InlineAIToolbar } from "./InlineAIToolbar";
import { useInlineAiStore } from "./inlineAiStore";
import { useAgentProseStaging } from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";

const { load, accept, discard, defer, apply } = vi.hoisted(() => ({
  load: vi.fn<
    typeof import("@/features/agent-writes/prose").loadLatestProposedProse
  >(async () => null),
  accept: vi.fn(),
  discard: vi.fn(),
  defer: vi.fn(),
  apply: vi.fn(),
}));
vi.mock("@/features/agent-writes/prose", () => ({
  loadLatestProposedProse: load,
  agentAcceptProseStage: accept,
  agentDiscardProseStage: discard,
}));
vi.mock("@/features/agent-writes/proseDeferral", () => ({
  isProseDeferred: async () => false,
  markProseDeferred: defer,
}));
// 保存列は実物のまま、文書を指定した待ちの回数だけを数える。
vi.mock("../document/documentSaveCoordinator", async (original) => {
  const actual =
    await original<typeof import("../document/documentSaveCoordinator")>();
  return {
    ...actual,
    awaitCoordinatedDocumentMutationsForDocuments: vi.fn(
      actual.awaitCoordinatedDocumentMutationsForDocuments,
    ),
  };
});
vi.mock("../editorSaveRegistry", async (original) => ({
  ...(await original<typeof import("../editorSaveRegistry")>()),
  saveScene: vi.fn(async () => {}),
  saveDocument: vi.fn(async () => {}),
}));
vi.mock("./applyStagedProse", async (original) => ({
  ...(await original<typeof import("./applyStagedProse")>()),
  captureStagedProse: (
    editor: Editor,
    proposal: unknown,
    sessionId: string,
  ) => ({
    editor,
    proposal,
    sessionId,
  }),
  applyStagedProse: apply,
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}));

const ai = useInlineAiStore.getState;
const staging = useProseStagingStore.getState;
const ports = {
  captureSave: () => null,
  isCurrentEditor: () => true,
  persist: vi.fn(async () => {}),
  reload: vi.fn(),
};
let sceneId: string;
let stagingId: string;
let editor: Editor;
const proposal = () => ({
  sceneId,
  stagingId,
  text: "提案",
  mode: "insert" as const,
});

function gate() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  sceneId = crypto.randomUUID();
  stagingId = crypto.randomUUID();
  seedWritableProject();
  editor = new Editor({
    extensions: [StarterKit, AuthorshipMark],
    content: "<p>本文</p>",
  });
});

afterEach(() => {
  cleanup();
  editor.destroy();
  staging().reproposalHold?.release("workspace-reset");
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  ai().reset();
  useEditorSessionStore.getState().resetForProject();
  useProjectStore.setState(useProjectStore.getInitialState());
  _resetDocumentSaveCoordinatorForTests();
  vi.resetAllMocks();
  vi.useRealTimers();
});

function openPane(dedicated = false, toolbar = false) {
  const response = gate();
  for (const send of [accept, discard, defer, apply])
    send.mockReturnValue(response.promise);
  const projection = {
    keyRef: { current: sceneId },
    readyRef: { current: true },
  };
  const accepted = vi.fn();
  const closed = vi.fn();
  let current!: ReturnType<typeof useInlineAiDiff> &
    ReturnType<typeof useAgentProseStaging>;
  function Harness({ scene }: { scene: string }) {
    const anchorRef = useRef<HTMLDivElement>(null);
    const diff = useInlineAiDiff(editor, null, projection);
    const actions = useAgentProseStaging(
      editor,
      scene,
      {
        ...diff,
        accept: accepted.mockImplementation(diff.accept),
        rejectOrAbort: closed.mockImplementation(diff.rejectOrAbort),
      },
      undefined,
      dedicated ? ports : undefined,
      projection,
    );
    useLayoutEffect(() => {
      current = { ...diff, ...actions };
    });
    if (!toolbar) return null;
    return (
      <>
        <div ref={anchorRef} />
        <InlineAIToolbar
          editor={editor}
          anchorRef={anchorRef}
          isOwner
          applying={actions.isApplyingStagedProse}
          onAccept={actions.acceptWithStaging}
          onReject={actions.rejectWithStaging}
          onDefer={actions.deferWithStaging}
          onRetry={diff.retry}
        />
      </>
    );
  }
  staging().enqueue(proposal());
  const view = render(<Harness scene={sceneId} />);
  expect(ai().status).toBe("diffShown");
  expect(ai().stagingId).toBe(stagingId);
  load.mockClear();
  function replaceSession() {
    const previous = ai().sessionId;
    const next = crypto.randomUUID();
    act(() => {
      expect(current.rollback(previous)).toBe(true);
      expect(
        current.showProvidedText("別案", { mode: "insert", stagingId: next }),
      ).toBe(true);
    });
    expect(ai().sessionId).not.toBe(previous);
    return next;
  }
  return {
    get actions() {
      return current;
    },
    accepted,
    closed,
    response,
    replaceSession,
    projection,
    unmount: view.unmount,
    switchScene: () => view.rerender(<Harness scene={crypto.randomUUID()} />),
  };
}

function expectSilent() {
  expect(toast.info).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
}

describe("採否", () => {
  it.each(["stagedProse なし", "stagedProse あり"])(
    "破棄の応答待ちに破棄・反映・あとでを重ねても発行は一回（%s）",
    async (mode) => {
      const dedicated = mode === "stagedProse あり";
      const pane = openPane(dedicated);
      const { rejectWithStaging, acceptWithStaging, deferWithStaging } =
        pane.actions;
      await act(async () => {
        const tasks = [
          rejectWithStaging(),
          rejectWithStaging(),
          acceptWithStaging(),
          deferWithStaging(),
        ];
        expect.soft(discard).toHaveBeenCalledExactlyOnceWith(stagingId);
        expect.soft(accept).not.toHaveBeenCalled();
        expect.soft(apply).not.toHaveBeenCalled();
        expect.soft(defer).not.toHaveBeenCalled();
        pane.response.resolve();
        await Promise.all(tasks);
      });
      expect(pane.closed).toHaveBeenCalledOnce();
      expect(pane.accepted).not.toHaveBeenCalled();
      expect(ai().status).toBe("idle");
      expect(dedicated ? saveDocument : saveScene).toHaveBeenCalledOnce();
      expect(dedicated ? saveScene : saveDocument).not.toHaveBeenCalled();
      expect(load).toHaveBeenCalledOnce();
    },
  );

  it("plain の反映の応答待ちに反映・破棄・あとでを重ねても発行は一回", async () => {
    const pane = openPane();
    let saved: unknown;
    vi.mocked(saveScene).mockImplementationOnce(async () => {
      saved = editor.getJSON();
    });
    const { acceptWithStaging, rejectWithStaging, deferWithStaging } =
      pane.actions;
    await act(async () => {
      const tasks = [
        acceptWithStaging(),
        acceptWithStaging(),
        rejectWithStaging(),
        deferWithStaging(),
      ];
      expect.soft(accept).toHaveBeenCalledExactlyOnceWith(stagingId);
      expect.soft(discard).not.toHaveBeenCalled();
      expect.soft(defer).not.toHaveBeenCalled();
      pane.response.resolve();
      await Promise.all(tasks);
    });
    expect(pane.accepted).toHaveBeenCalledOnce();
    expect(pane.closed).not.toHaveBeenCalled();
    expect(ai().status).toBe("idle");
    expect(saveScene).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    // 帰属の印は、差分を閉じた後の確定で付く。
    expect(editor.getText()).toBe("提案本文");
    expect(saved).toEqual(editor.getJSON());
    expect(saved).toMatchObject({
      content: [
        {
          type: "paragraph",
          content: [
            {
              text: "提案",
              marks: [{ type: "authorship", attrs: { source: "ai" } }],
            },
            { text: "本文" },
          ],
        },
      ],
    });
  });

  it.each(["破棄", "plain の反映"])(
    "応答待ちの間だけ帯のボタンを止める（%s）",
    async (decision) => {
      const pane = openPane(false, true);
      const buttons = screen.getAllByRole("button");
      expect(buttons).toHaveLength(4);
      fireEvent.click(buttons[decision === "破棄" ? 1 : 0]);
      expect(decision === "破棄" ? discard : accept).toHaveBeenCalledOnce();
      for (const button of buttons) expect.soft(button).toBeDisabled();
      await act(async () => {
        if (decision === "破棄") pane.response.resolve();
        else pane.response.reject(new Error("busy"));
      });
      expect(pane.actions.isApplyingStagedProse).toBe(false);
      if (decision === "破棄") {
        expect(ai().status).toBe("idle");
        expect(screen.queryByRole("button")).toBeNull();
      } else {
        expect(ai().status).toBe("diffShown");
        expect(load).not.toHaveBeenCalled();
        for (const button of screen.getAllByRole("button"))
          expect(button).toBeEnabled();
        accept.mockResolvedValueOnce(undefined);
        await act(async () => {
          fireEvent.click(buttons[0]);
        });
        expect(accept).toHaveBeenCalledTimes(2);
        expect(pane.accepted).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    ["破棄の成功", false, null],
    ["破棄の失敗", false, "busy"],
    ["反映の成功", true, null],
    ["既に処理済み", true, "staging entry is not in proposed status"],
    ["反映のその他の失敗", true, "busy"],
    ["stagedProse ありの破棄の成功", false, null],
  ] as const)(
    "別の session に替わった後の応答では差分も連鎖も動かさない（%s）",
    async (label, accepting, error) => {
      const pane = openPane(label.startsWith("stagedProse"));
      act(() => {
        void (accepting
          ? pane.actions.acceptWithStaging()
          : pane.actions.rejectWithStaging());
      });
      expect(accepting ? accept : discard).toHaveBeenCalledOnce();
      const next = pane.replaceSession();
      const sessionId = ai().sessionId;
      const doc = editor.state.doc;
      await act(async () => {
        if (error) pane.response.reject(new Error(error));
        else pane.response.resolve();
      });
      expect.soft(ai().sessionId).toBe(sessionId);
      expect.soft(ai().stagingId).toBe(next);
      expect.soft(ai().status).toBe("diffShown");
      expect.soft(editor.state.doc.eq(doc)).toBe(true);
      expect.soft(pane.accepted).not.toHaveBeenCalled();
      expect.soft(pane.closed).not.toHaveBeenCalled();
      expect.soft(load).not.toHaveBeenCalled();
      expectSilent();
    },
  );

  describe.each(["破棄", "plain の反映"])("%s", (decision) => {
    it.each(["場面の切替", "unmount", "投影の変更", "作品の切替"])(
      "%s なら応答後に閉じず連鎖しない",
      async (exit) => {
        const pane = openPane();
        act(() => {
          void (decision === "破棄"
            ? pane.actions.rejectWithStaging()
            : pane.actions.acceptWithStaging());
        });
        expect(decision === "破棄" ? discard : accept).toHaveBeenCalledOnce();
        if (exit === "場面の切替") pane.switchScene();
        if (exit === "unmount") pane.unmount();
        if (exit === "投影の変更") pane.projection.keyRef.current = "other";
        if (exit === "作品の切替")
          useProjectStore.setState({ currentProjectId: "other" });
        const reads = () =>
          load.mock.calls.filter(([id]) => id === sceneId).length;
        const before = reads();
        expect(pane.actions.isApplyingStagedProse).toBe(true);
        await act(async () => pane.response.resolve());
        expect.soft(pane.accepted).not.toHaveBeenCalled();
        expect.soft(pane.closed).not.toHaveBeenCalled();
        expect(reads()).toBe(before);
        expectSilent();
        // unmount の後は描画が無く、最後の値のまま変わらない。
        if (exit !== "unmount")
          expect(pane.actions.isApplyingStagedProse).toBe(false);
      },
    );
  });

  it.each(["破棄", "plain の反映", "専用の反映", "延期"] as const)(
    "前の session の応答待ちは新しい session の決定を塞がず、解除もしない（%s）",
    async (first) => {
      const pane = openPane(first === "専用の反映");
      act(() => {
        if (first === "破棄") void pane.actions.rejectWithStaging();
        else if (first === "延期") void pane.actions.deferWithStaging();
        else void pane.actions.acceptWithStaging();
      });
      const sent = {
        破棄: discard,
        "plain の反映": accept,
        専用の反映: apply,
        延期: defer,
      };
      expect(sent[first]).toHaveBeenCalledOnce();
      const next = pane.replaceSession();
      const second = gate();
      discard.mockClear().mockReturnValue(second.promise);
      act(() => {
        void pane.actions.rejectWithStaging();
      });
      expect.soft(discard).toHaveBeenCalledExactlyOnceWith(next);
      expect.soft(pane.actions.isApplyingStagedProse).toBe(true);
      await act(async () => pane.response.resolve());
      expect.soft(ai().stagingId).toBe(next);
      expect.soft(pane.actions.isApplyingStagedProse).toBe(true);
      act(() => {
        void pane.actions.rejectWithStaging();
      });
      expect.soft(discard).toHaveBeenCalledExactlyOnceWith(next);
      await act(async () => second.resolve());
      expect(pane.closed).toHaveBeenCalledOnce();
      expect(ai().status).toBe("idle");
      expect(pane.actions.isApplyingStagedProse).toBe(false);
    },
  );

  // 前の差分を片付け、hook の表示の経路で次の提案を出す（専用の反映は、その時に控えた値を使う）。
  function offer(pane: ReturnType<typeof openPane>, next: string) {
    const previous = ai().sessionId;
    act(() => {
      expect(pane.actions.rollback(previous)).toBe(true);
      staging().enqueue({ ...proposal(), stagingId: next, text: "別案" });
    });
    expect(ai().status).toBe("diffShown");
    expect(ai().stagingId).toBe(next);
    expect(ai().sessionId).not.toBe(previous);
  }

  it.each([
    ["破棄", "plain の反映"],
    ["plain の反映", "plain の反映"],
    ["延期", "plain の反映"],
    ["破棄", "専用の反映"],
    ["専用の反映", "専用の反映"],
    ["延期", "専用の反映"],
    ["破棄", "延期"],
    ["plain の反映", "延期"],
    ["専用の反映", "延期"],
    ["延期", "延期"],
  ] as const)(
    "前の session の応答待ち（%s）でも、新しい session の決定（%s）は一回通る",
    async (first, second) => {
      const pane = openPane([first, second].includes("専用の反映"));
      const decide = (decision: typeof first | typeof second) =>
        act(() => {
          if (decision === "破棄") void pane.actions.rejectWithStaging();
          else if (decision === "延期") void pane.actions.deferWithStaging();
          else void pane.actions.acceptWithStaging();
        });
      const sent = {
        破棄: discard,
        "plain の反映": accept,
        専用の反映: apply,
        延期: defer,
      };
      decide(first);
      expect(sent[first]).toHaveBeenCalledOnce();
      const next = crypto.randomUUID();
      offer(pane, next);
      const response = gate();
      const send = sent[second].mockClear().mockReturnValue(response.promise);
      const ids = () =>
        send.mock.calls.map(([target]) =>
          second === "専用の反映" ? target.proposal.stagingId : target,
        );
      decide(second);
      expect.soft(ids()).toEqual([next]);
      expect.soft(pane.actions.isApplyingStagedProse).toBe(true);
      await act(async () => pane.response.resolve());
      expect.soft(ai().stagingId).toBe(next);
      expect.soft(pane.actions.isApplyingStagedProse).toBe(true);
      decide(second);
      expect.soft(ids()).toEqual([next]);
      await act(async () => response.resolve());
      expect(pane.actions.isApplyingStagedProse).toBe(false);
    },
  );

  it("同じ提案を別の session で出し直した後の応答では、新しい差分を閉じない", async () => {
    const pane = openPane();
    act(() => {
      void pane.actions.rejectWithStaging();
    });
    expect(discard).toHaveBeenCalledExactlyOnceWith(stagingId);
    offer(pane, stagingId);
    const { sessionId } = ai();
    const doc = editor.state.doc;
    await act(async () => pane.response.resolve());
    expect.soft(ai().sessionId).toBe(sessionId);
    expect.soft(ai().status).toBe("diffShown");
    expect.soft(editor.state.doc.eq(doc)).toBe(true);
    expect.soft(pane.closed).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expectSilent();
  });

  it("同じ場面で遅れた延期は記録だけ残し、新しい差分を閉じない", async () => {
    const pane = openPane();
    act(() => {
      void pane.actions.deferWithStaging();
    });
    expect(defer).toHaveBeenCalledExactlyOnceWith(stagingId);
    const next = pane.replaceSession();
    await act(async () => pane.response.resolve());
    expect(ai().stagingId).toBe(next);
    expect(pane.closed).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expectSilent();
    staging().requestResurface(sceneId);
    expect(load).toHaveBeenCalledExactlyOnceWith(sceneId, [stagingId]);
  });

  it("ID のない却下と中止は同期で一回だけ", () => {
    const pane = openPane();
    act(() => {
      pane.actions.rollback();
      expect(pane.actions.showProvidedText("案", { mode: "insert" })).toBe(
        true,
      );
      void pane.actions.rejectWithStaging();
      expect(ai().status).toBe("idle");
      expect(pane.closed).toHaveBeenCalledOnce();
      const abortController = new AbortController();
      ai().startGeneration({
        commandId: "test",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 1,
        abortController,
        activeEditor: editor,
        projectionKey: sceneId,
      });
      void pane.actions.rejectWithStaging();
      expect(abortController.signal.aborted).toBe(true);
      expect(ai().status).toBe("diffShown");
      expect(pane.closed).toHaveBeenCalledTimes(2);
      void pane.actions.acceptWithStaging();
      expect(pane.accepted).toHaveBeenCalledOnce();
    });
    expect(pane.actions.isApplyingStagedProse).toBe(false);
    expect(discard).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(saveScene).not.toHaveBeenCalled();
  });

  it("破棄の失敗でも同じ session なら閉じて次を出す", async () => {
    const pane = openPane();
    const next = {
      ...proposal(),
      stagingId: crypto.randomUUID(),
      text: "次案",
    };
    load.mockResolvedValue(next);
    await act(async () => {
      const task = pane.actions.rejectWithStaging();
      pane.response.reject(new Error("busy"));
      await task;
    });
    expect(pane.closed).toHaveBeenCalledOnce();
    expect(saveScene).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledTimes(2);
    expect(ai().stagingId).toBe(next.stagingId);
  });
});

describe("保存列の上限", () => {
  async function check(
    mode:
      | "引渡し前"
      | "引渡し後"
      | "先行の失敗"
      | "列が残る"
      | "未保存"
      | "通常の失敗"
      | "保持なし",
  ) {
    vi.useFakeTimers();
    const key = documentKeyForEditor("scene", sceneId);
    const scope = {
      sceneId,
      documentKey: encodeDocumentKey(key),
      projectionKey: null,
      groupIndex: null,
    };
    const failure = new Error("save failed");
    function queue() {
      const pending = gate();
      const saved = runCoordinatedDocumentSave(key, () => pending.promise);
      return async (fail = false) => {
        if (fail) {
          pending.reject(failure);
          await expect(saved).rejects.toBe(failure);
        } else {
          pending.resolve();
          await saved;
        }
      };
    }
    let finish = queue();
    if (mode !== "引渡し後") {
      staging().enqueue(proposal());
      if (mode !== "保持なし")
        expect(acquireReproposalPriority(scope, stagingId)).not.toBeNull();
    }
    const diff = {
      showProvidedText: vi.fn(() => true),
      accept: vi.fn(),
      rejectOrAbort: vi.fn(),
      getActiveStagingId: () => null,
    };
    renderHook(() =>
      useAgentProseStaging(editor, sceneId, diff, undefined, ports),
    );
    if (mode === "引渡し後") {
      act(() => {
        const hold = acquireReproposalPriority(scope, stagingId)!;
        expect(
          hold.handOff(proposal(), scope, staging().resurfaceNonce),
        ).toEqual({ ok: true });
      });
    }
    expect(diff.showProvidedText).not.toHaveBeenCalled();
    const drain = awaitCoordinatedDocumentMutationsForDocuments([key]);
    const limit = mode !== "通常の失敗";
    if (limit) {
      for (let round = 1; round < 50; round++) {
        const next = queue();
        await finish(mode === "先行の失敗" && round === 2);
        finish = next;
      }
    }
    if (mode === "未保存")
      useEditorSessionStore.getState().setDocumentDirty(key, true);
    const remaining = mode === "列が残る" ? queue() : undefined;
    try {
      await act(async () => {
        await finish(!limit);
        await expect(drain).rejects.toMatchObject({
          message: limit
            ? "Scoped document mutations did not reach quiescence"
            : "One or more scoped document mutations failed",
          errors: !limit || mode === "先行の失敗" ? [failure] : [],
        });
      });
      expect(hasPendingCoordinatedDocumentMutation(key)).toBe(!!remaining);
      const show = limit && !remaining && mode !== "未保存";
      expect.soft(diff.showProvidedText).toHaveBeenCalledTimes(show ? 1 : 0);
      expect
        .soft(staging().lastReleaseReason)
        .toBe(mode === "保持なし" ? null : show ? "shown" : "save-failed");
      expect(staging().reproposalHold).toBeNull();
      expect(staging().pending).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(diff.showProvidedText).toHaveBeenCalledTimes(show ? 1 : 0);
      expect(saveDocument).not.toHaveBeenCalled();
    } finally {
      await remaining?.();
    }
  }

  it("上限でも列が空で保存済みなら、引渡し前の提案を一度だけ表示する", () =>
    check("引渡し前"));
  it("上限でも列が空で保存済みなら、引渡し後の提案を一度だけ表示し shown で解く", () =>
    check("引渡し後"));
  it("先行の失敗があっても、上限で条件が揃えば一度だけ表示する", () =>
    check("先行の失敗"));
  it.each(["列が残る", "未保存"] as const)(
    "上限で%sなら表示せず保持を解く",
    check,
  );
  it("上限でない保存の失敗では、引渡し前の提案を表示しない", () =>
    check("通常の失敗"));
  it("保持が無い上限でも一度だけ表示する", () => check("保持なし"));
});

describe.each(["成功", "上限"] as const)(
  "保存列が%sで決着した時",
  (outcome) => {
    const wait = vi.mocked(awaitCoordinatedDocumentMutationsForDocuments);
    const key = () => documentKeyForEditor("scene", sceneId);

    function queue() {
      const pending = gate();
      const saved = runCoordinatedDocumentSave(key(), () => pending.promise);
      return async () => {
        pending.resolve();
        await saved;
      };
    }

    // 同じ列の待ちを hook より先に始め、決着の時に first を hook の継続の直前に呼ぶ。
    async function openWaiting(first: () => void, held = true) {
      vi.useFakeTimers();
      let finish = queue();
      staging().enqueue({
        ...proposal(),
        mode: "replace",
        replaceFrom: 1,
        replaceTo: 3,
      });
      const hold = held
        ? acquireReproposalPriority(
            {
              sceneId,
              documentKey: encodeDocumentKey(key()),
              projectionKey: null,
              groupIndex: null,
            },
            stagingId,
          )
        : null;
      const drain = wait([key()]);
      const notified = drain.then(first, first);
      const autoSave = renderHook(() =>
        useAutoSave(async () => {}, 60_000, { documentKey: key }),
      );
      const diff = {
        showProvidedText: vi.fn(() => true),
        accept: vi.fn(),
        rejectOrAbort: vi.fn(),
        getActiveStagingId: () => null,
      };
      const { unmount } = renderHook(() =>
        useAgentProseStaging(editor, sceneId, diff, undefined, ports),
      );
      expect(wait).toHaveBeenCalledTimes(2);
      wait.mockClear();
      const rounds = outcome === "上限" ? 50 : 1;
      for (let round = 1; round < rounds; round++) {
        const next = queue();
        await finish();
        finish = next;
      }
      return {
        hold,
        unmount,
        autoSave: autoSave.result.current,
        showProvidedText: diff.showProvidedText,
        async settle() {
          await act(async () => {
            await finish();
            await notified;
          });
          if (outcome === "成功") await drain;
          else
            await expect(drain).rejects.toBeInstanceOf(
              DocumentQuiescenceLimitError,
            );
        },
      };
    }

    // 自動保存の知らせは、はじめから再照合つきで積まれる（ほかの口との対照）。
    it.each([
      "列が残る",
      "未保存",
      "本文が変わった置換",
      "自動保存の予約",
    ] as const)(
      "先に積まれた再試行があっても、表示も保存も次の待ちも始めない（%s）",
      async (state) => {
        let remaining: ReturnType<typeof queue> | undefined;
        const pane = await openWaiting(() => {
          if (state === "列が残る") {
            remaining ??= queue();
            editor.view.dispatch(editor.state.tr);
          } else if (state === "未保存") {
            useEditorSessionStore.getState().setDocumentDirty(key(), true);
          } else if (state === "本文が変わった置換") {
            editor.view.dispatch(editor.state.tr.insertText("序", 1));
          } else {
            pane.autoSave.schedule();
          }
        });
        if (state === "列が残る" && outcome === "上限") remaining = queue();
        await pane.settle();
        const expectNothingStarted = () => {
          expect.soft(pane.showProvidedText).not.toHaveBeenCalled();
          expect.soft(saveDocument).not.toHaveBeenCalled();
          expect.soft(wait).not.toHaveBeenCalled();
        };
        expectNothingStarted();
        expect
          .soft(staging().lastReleaseReason)
          .toBe(state === "本文が変わった置換" ? "show-failed" : "save-failed");
        expect.soft(staging().reproposalHold).toBeNull();
        expect.soft(staging().pending).toBeNull();
        await act(async () => remaining?.());
        expectNothingStarted();
        pane.autoSave.cancel();
      },
    );

    it("先に積まれた再試行があっても、条件が揃えば一度だけ表示する", async () => {
      const pane = await openWaiting(() =>
        editor.view.dispatch(editor.state.tr),
      );
      await pane.settle();
      expect(pane.showProvidedText).toHaveBeenCalledExactlyOnceWith(
        "提案",
        expect.objectContaining({
          mode: "replace",
          originalRange: { from: 1, to: 3 },
        }),
      );
      expect(saveDocument).not.toHaveBeenCalled();
      expect(wait).not.toHaveBeenCalled();
      expect(staging().lastReleaseReason).toBe("shown");
      expect(staging().pending).toBeNull();
    });

    it.each([
      "unmount",
      "保持なしの unmount",
      "優先権の失効",
      "作品の切替",
    ] as const)(
      "決着の後、再照合の前に離れたら表示しない（%s）",
      async (exit) => {
        // 積まれた再試行と同じ位置（hook の継続の後、再照合の前）で離れる。
        const pane = await openWaiting(
          () =>
            queueMicrotask(() => {
              if (exit === "優先権の失効") pane.hold!.release("expired");
              else if (exit === "作品の切替")
                useProjectStore.setState({ currentProjectId: "other" });
              else pane.unmount();
            }),
          exit !== "保持なしの unmount",
        );
        await pane.settle();
        expect(pane.showProvidedText).not.toHaveBeenCalled();
        expect(saveDocument).not.toHaveBeenCalled();
        expect(wait).not.toHaveBeenCalled();
        expect(staging().lastReleaseReason).toBe(
          {
            unmount: "left-scene",
            "保持なしの unmount": null,
            優先権の失効: "expired",
            作品の切替: "workspace-reset",
          }[exit],
        );
      },
    );

    it("作品が替わった時の決着では表示せず、元の作品での次の通知で一度だけ表示する", async () => {
      const { currentProjectId } = useProjectStore.getState();
      const pane = await openWaiting(
        () => useProjectStore.setState({ currentProjectId: "other" }),
        false,
      );
      await pane.settle();
      expect(pane.showProvidedText).not.toHaveBeenCalled();
      useProjectStore.setState({ currentProjectId });
      await act(async () => editor.view.dispatch(editor.state.tr));
      expect(pane.showProvidedText).toHaveBeenCalledOnce();
      expect(saveDocument).not.toHaveBeenCalled();
      expect(wait).not.toHaveBeenCalled();
    });
  },
);
