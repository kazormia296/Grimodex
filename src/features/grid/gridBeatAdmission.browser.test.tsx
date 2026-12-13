import { DndContext } from "@dnd-kit/core";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import initSqlJs from "sql.js";
import wasm from "sql.js/dist/sql-wasm.wasm?url";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery as recovery,
  discardQuiescenceParticipants,
  flushQuiescenceParticipants as flush,
} from "@/application/lifecycle/quiescenceParticipants";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import {
  _resetGridBeatMutationQueueForTests,
  isGridBeatMutationRunning,
  runGridBeatMutation,
} from "@/features/editor/beat/gridBeatMutationQueue";
import { UnplacedBeatItem } from "@/features/editor/UnplacedBeatItem";
import { LinearSceneBlock } from "@/features/editor/LinearSceneBlock";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import {
  createEditorInstanceId,
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import {
  registerSaveHandler,
  unregisterSaveHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useInlineAiDiff } from "@/features/editor/inlineAi/useInlineAiDiff";
import { useAgentProseStaging } from "@/features/editor/inlineAi/useAgentProseStaging";
import { useInlineAiStore as ai } from "@/features/editor/inlineAi/inlineAiStore";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { generateInlineAi } from "@/features/editor/inlineAi/inlineAiApi";
import { GridSceneCard } from "./GridSceneCard";

vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  loadSceneFull: vi.fn(),
  saveSceneBeatsOnly: vi.fn(),
}));
vi.mock("@/features/editor/inlineAi/inlineAiApi", async (original) => ({
  ...(await original<
    typeof import("@/features/editor/inlineAi/inlineAiApi")
  >()),
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));
vi.mock("@/features/editor/inlineAi/inlineAiContext", async (original) => ({
  ...(await original<
    typeof import("@/features/editor/inlineAi/inlineAiContext")
  >()),
  buildInlineAiContextForSend: async () => context,
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: async () => null,
}));
vi.mock("@/features/attribution/api", async (original) => ({
  ...(await original<typeof import("@/features/attribution/api")>()),
  loadAuthorshipSpans: async () => [],
}));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));

const SQL = await initSqlJs({ locateFile: () => wasm });
const db = new SQL.Database();
db.run("CREATE TABLE scene (version INTEGER, unplacedBeatsDoc TEXT)");
const scene = makeNodeData({ id: "s" });
const key = documentKeyForEditor("scene", scene.id);
const beat = {
  id: "b",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "old" }],
};
const command = {
  id: "continue",
  label: "test",
  description: "",
  mode: "insert",
  needsSelection: false,
} as const;
const context = {
  projectTitle: "",
  sceneTitle: "",
  sceneText: "abc",
  codexSummaries: "",
};
const display = {
  showSynopsis: false,
  showBeats: true,
  showCodex: false,
  showStatusLabel: false,
  showLabelBar: false,
  showForeshadow: false,
  compactCards: false,
};
const card = (id = scene.id) => (
  <GridSceneCard scene={{ ...scene, id }} display={display} />
);
const row = () => {
  const [version, unplacedBeatsDoc] = db.exec("SELECT * FROM scene")[0]
    .values[0] as [number, string];
  return {
    version,
    unplacedBeatsDoc,
    projectId: getCurrentProjectId(),
    content: "{}",
  };
};
const writes = vi.mocked(saveSceneBeatsOnly);
const reads = vi.mocked(loadSceneFull);
const stored = () => useUnplacedBeatsStore.getState().getBeats(scene.id);
const disposers: Array<() => void> = [];
const starts = vi.fn();
function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
const persist: typeof saveSceneBeatsOnly = async (_, payload) => {
  db.run(
    "UPDATE scene SET version=version+1, unplacedBeatsDoc=? WHERE version=?",
    [payload.unplacedBeatsDoc, payload.baseVersion],
  );
  expect(db.getRowsModified()).toBe(1);
  return {
    contentVersion: row().version,
    unplacedBeatPreview: JSON.stringify(stored().map((b) => b.content[0].text)),
    contentUpdatedAt: "test",
  };
};
function holdWrite(fail: boolean) {
  const gate = latch();
  writes.mockImplementationOnce(async (...args) => {
    await gate.wait;
    if (fail) throw new Error("write failed");
    return persist(...args);
  });
  return () => act(async () => gate.release());
}

beforeEach(() => {
  vi.clearAllMocks();
  seedWritableProject();
  useTreeStore.setState({
    nodes: [scene, makeNodeData({ id: "other" })],
    activeSceneId: "other",
    nodePreviews: { s: { unplaced: '["old"]', placed: null } },
  });
  db.run("DELETE FROM scene").run("INSERT INTO scene VALUES(1,?)", [
    JSON.stringify([beat]),
  ]);
  reads.mockReset().mockImplementation(async () => row());
  writes.mockReset().mockImplementation(persist);
  disposers.push(
    ai.subscribe((current, prev) => {
      if (current.status === "generating" && prev.status === "idle") starts();
    }),
  );
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  ai.getState().reset();
  useProseStagingStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  useUnplacedBeatsStore.getState().resetForProject();
  _resetGridBeatMutationQueueForTests();
  _resetQuiescenceParticipantsForTests();
  setCurrentWorkspaceIdentity(null);
});

function pane(doc = key, split = false) {
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>abc</p>",
  });
  const projection = {
    keyRef: { current: "projection" },
    readyRef: { current: true },
    documentKeyRef: { current: doc },
  };
  disposers.push(
    () => editor.destroy(),
    registerEditorDocument(
      editor,
      () => encodeDocumentKey(doc),
      () => split,
    ),
  );
  const { result } = renderHook(() =>
    useInlineAiDiff(editor, 0, projection, doc),
  );
  return { editor, diff: result.current };
}
async function linear() {
  render(
    <LinearSceneBlock
      sceneId="s"
      isMounted
      isActive
      placeholderHeight={300}
      onHeightChange={() => {}}
      onFocus={() => {}}
    />,
  );
  await waitFor(() =>
    expect(useLinearEditorStore.getState().editorsById.s).toBeTruthy(),
  );
  const editor = useLinearEditorStore.getState().editorsById.s;
  return async () => {
    editor.view.dom.dispatchEvent(
      new CustomEvent("inlineai:slash-command", { detail: { command } }),
    );
  };
}
async function checkAi(
  blocked: boolean,
  doc = key,
  runLinear?: () => Promise<void>,
) {
  const { diff } = pane(doc);
  const run = async (action: () => Promise<unknown>, sends: number) => {
    vi.mocked(toast.info).mockClear();
    vi.mocked(generateInlineAi).mockClear();
    starts.mockClear();
    await act(async () => {
      await action();
    });
    expect.soft(starts).toHaveBeenCalledTimes(blocked ? 0 : 1);
    expect.soft(generateInlineAi).toHaveBeenCalledTimes(blocked ? 0 : sends);
    if (blocked)
      expect
        .soft(toast.info)
        .toHaveBeenCalledWith(i18next.t("inlineAi.gridBeatPending"));
    else expect(ai.getState().status).toBe("diffShown");
    act(() => ai.getState().reset());
  };
  await run(() => diff.generate(command, context), 1);
  await run(async () => diff.showProvidedText("x", { mode: "insert" }), 0);
  if (runLinear) await run(runLinear, 1);
}

function grid(add: boolean) {
  const view = render(card());
  const open = () =>
    add
      ? fireEvent.click(view.container.querySelector("ol + div button")!)
      : fireEvent.doubleClick(
          view.container.querySelector("li span:last-child")!,
        );
  const field = () => view.container.querySelector("textarea");
  const edit = async (value?: string) => {
    open();
    await waitFor(() => expect(field()).toBeVisible());
    const input = field()!;
    if (value != null) fireEvent.change(input, { target: { value } });
    return input;
  };
  return { ...view, open, edit, field };
}
const fill = (input: HTMLElement, text: string) =>
  act(() => userEvent.fill(input, text));
const press = (input: HTMLElement, key: string) =>
  fireEvent.keyDown(input, { key });
const owner = (status: "generating" | "diffShown" | "error", doc = key) =>
  ai.setState({ status, activeDocumentKey: encodeDocumentKey(doc) });

describe.each([true, false])("Grid 先着 (追加=%s)", (add) => {
  it.each(["generating", "diffShown", "error"] as const)(
    "AI 先 %s: 開く前・読込中・未変更の欄で拒否、終了後に再開",
    async (status) => {
      const { open, edit, field } = grid(add);
      owner(status);
      open();
      expect(reads).not.toHaveBeenCalled();
      expect(toast.info).toHaveBeenCalledWith(
        i18next.t("inlineAi.gridBeatLocked"),
      );
      ai.getState().reset();
      const gate = latch();
      reads.mockImplementationOnce(async () => {
        await gate.wait;
        return row();
      });
      open();
      owner(status);
      await act(async () => gate.release());
      expect(field()).toBeNull();
      expect(toast.info).toHaveBeenCalledTimes(2);
      ai.getState().reset();
      const input = await edit();
      await checkAi(false);
      owner(status);
      await fill(input, "blocked");
      expect(input.value).toBe(add ? "" : "old");
      expect(toast.info).toHaveBeenCalledWith(
        i18next.t("inlineAi.gridBeatLocked"),
      );
      expect(writes).not.toHaveBeenCalled();
      owner(status, documentKeyForEditor("scene", "other"));
      await fill(input, "ok");
      expect(input.value).toBe("ok");
      press(input, "Escape");
    },
  );

  it("読込中に場面が交替したら旧欄を開かない", async () => {
    const view = grid(add);
    const gate = latch();
    reads.mockImplementationOnce(async () => {
      await gate.wait;
      return row();
    });
    view.open();
    useTreeStore
      .getState()
      .setNodePreview("other", { unplaced: '["other beat"]' });
    view.rerender(card("other"));
    await act(async () => gate.release());
    expect(view.field()).toBeNull();
  });

  it("入力・変換・blur 確定・未取消失敗では中央/Linear/提供文を開始せず、clean・成功で解放", async () => {
    const run = await linear();
    const view = grid(add);
    const input = await view.edit();
    fireEvent.compositionStart(input);
    await checkAi(true, key, run);
    fireEvent.compositionEnd(input);
    await checkAi(false, key, run);
    await fill(input, "new");
    await checkAi(true, key, run);
    await checkAi(false, documentKeyForEditor("scene", "other"));
    act(() =>
      useCodexStore.setState({
        completionTargets: [
          {
            id: "s",
            name: "test",
            type: "character",
            aliases: null,
            excludedAliases: null,
            contextMode: "always",
          },
        ],
      }),
    );
    await checkAi(false, documentKeyForEditor("codex", "s"));
    act(() => useCodexStore.setState({ completionTargets: [] }));
    act(() =>
      useTreeStore.setState({
        nodes: [makeNodeData({ id: "s", nodeType: "note" })],
      }),
    );
    await checkAi(false);
    act(() => useTreeStore.setState({ nodes: [scene] }));
    await fill(input, add ? "" : "old");
    await checkAi(false, key, run);
    await fill(input, "new");
    const reject = holdWrite(true);
    fireEvent.blur(input);
    await checkAi(true, key, run);
    await reject();
    expect(input.value).toBe("new");
    await checkAi(true, key, run);
    await act(async () => {
      press(input, "Enter");
    });
    expect(row().version).toBe(2);
    expect(view.field()).toBeNull();
    await checkAi(false, key, run);
  });

  it("読込だけでは AI を抑止せず、読込中に所有した AI が終了しても旧要求は開かない", async () => {
    const view = grid(add);
    const gate = latch();
    reads.mockImplementationOnce(async () => {
      await gate.wait;
      return row();
    });
    view.open();
    await checkAi(false);
    await act(async () => gate.release());
    expect(view.field()).toBeNull();
  });

  it("Linear の生成で所有中なら開けない", async () => {
    const run = await linear();
    const view = grid(add);
    await act(run);
    expect(ai.getState().status).toBe("diffShown");
    await act(async () => {
      view.open();
    });
    expect(view.field()).toBeNull();
    expect(toast.info).toHaveBeenCalledWith(
      i18next.t("inlineAi.gridBeatLocked"),
    );
  });

  for (const leave of [false, true]) {
    it.each(["先行失敗", "戻し成功", "戻し失敗"])(
      `Enter・blur・Escape→%s (離脱=${leave}) は実決着だけで解放`,
      async (outcome) => {
        const view = grid(add);
        const input = await view.edit("new");
        const first = holdWrite(outcome === "先行失敗");
        const second = holdWrite(outcome === "戻し失敗");
        press(input, "Enter");
        fireEvent.blur(input);
        await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
        press(input, "Escape");
        expect(view.field()).toBeNull();
        expect(recovery()).toEqual([]);
        if (add) {
          const before = reads.mock.calls.length;
          view.open();
          expect(reads).toHaveBeenCalledTimes(before);
        }
        if (leave) view.unmount();
        await checkAi(true);
        await first();
        if (outcome !== "先行失敗") {
          expect(writes).toHaveBeenCalledTimes(2);
          expect(row().version).toBe(2);
          await checkAi(true);
          await second();
        }
        await flush();
        expect(writes).toHaveBeenCalledTimes(outcome === "先行失敗" ? 1 : 2);
        expect(row().version).toBe(
          outcome === "先行失敗" ? 1 : outcome === "戻し成功" ? 3 : 2,
        );
        expect(JSON.parse(row().unplacedBeatsDoc)).toEqual(stored());
        expect(stored().map((b) => b.content[0].text)).toEqual(
          outcome === "戻し失敗" ? (add ? ["old", "new"] : ["new"]) : ["old"],
        );
        expect(isGridBeatMutationRunning("s")).toBe(false);
        if (!leave && add && outcome !== "戻し成功") {
          const before = reads.mock.calls.length;
          view.open();
          expect(reads).toHaveBeenCalledTimes(before);
        }
        await checkAi(false);
      },
    );
  }

  it.each([true, false])("静止と離脱失敗の再試行 (失敗=%s)", async (fail) => {
    const view = grid(add);
    const input = await view.edit("new");
    const end = holdWrite(fail);
    if (fail) view.unmount();
    const lease = acquireQuiescenceLease("audit-export");
    try {
      const result = flush().catch((error: AggregateError) => error);
      await end();
      const error = await result;
      if (fail) {
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors[0].message).toBe(
          "write failed",
        );
        expect(recovery()).toMatchObject([{ text: "new" }]);
        await checkAi(true);
        await act(async () => flush());
      } else expect(error).toBeUndefined();
    } finally {
      lease.release();
    }
    expect(input.isConnected).toBe(false);
    expect(recovery()).toEqual([]);
    expect(row().version).toBe(2);
    expect(writes).toHaveBeenCalledTimes(fail ? 2 : 1);
    await checkAi(false);
  });

  it("離脱後の未取消失敗を明示破棄すると解放", async () => {
    const view = grid(add);
    await view.edit("new");
    const end = holdWrite(true);
    view.unmount();
    await end();
    await checkAi(true);
    discardQuiescenceParticipants();
    await flush();
    expect(writes).toHaveBeenCalledTimes(1);
    await checkAi(false);
  });
});

it("計画217: 未配置欄が追従した後の Escape・先行失敗で AI を解放", async () => {
  const view = grid(false);
  const input = await view.edit("new");
  function Field() {
    const beat = useUnplacedBeatsStore((s) => s.sceneBeats.s[0]);
    return (
      <DndContext>
        <UnplacedBeatItem
          sceneId="s"
          beat={beat}
          mainEditor={null}
          setMentionPopup={() => {}}
        />
      </DndContext>
    );
  }
  const field = render(<Field />);
  const text = () => field.container.querySelector(".ProseMirror")?.textContent;
  const fail = holdWrite(true);
  press(input, "Enter");
  await waitFor(() => expect(text()).toBe("new"));
  press(input, "Escape");
  await fail();
  expect({
    store: stored(),
    field: text(),
    db: row().unplacedBeatsDoc,
  }).toEqual({ store: [beat], field: "new", db: JSON.stringify([beat]) });
  await checkAi(false);
  field.unmount();
  const reopened = render(<Field />);
  await waitFor(() =>
    expect(reopened.container.querySelector(".ProseMirror")?.textContent).toBe(
      "old",
    ),
  );
});

it("未変更の変換中に離脱しても静止を拒否せず、印を外す", async () => {
  const view = grid(true);
  const input = await view.edit();
  fireEvent.compositionStart(input);
  await checkAi(true);
  view.unmount();
  await flush();
  expect(writes).not.toHaveBeenCalled();
  await checkAi(false);
});

it("分割準備中に Grid の入力が先着したら生成も表示も止める", async () => {
  const { diff } = pane(key, true);
  pane(key, true);
  const view = grid(true);
  for (const start of [
    () => diff.generate(command, context),
    () => diff.showProvidedText("x", { mode: "insert" }),
  ]) {
    const input = await view.edit();
    const pending = start();
    fireEvent.change(input, { target: { value: "new" } });
    await pending;
    expect(starts).not.toHaveBeenCalled();
    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith(
      i18next.t("inlineAi.gridBeatPending"),
    );
    expect(toast.error).not.toHaveBeenCalled();
    press(input, "Escape");
  }
});

it("同じ場面 ID でも別の workspace 世代は止めない", async () => {
  const workspace = { path: "dummy", openRevision: 1 };
  setCurrentWorkspaceIdentity(workspace);
  const input = await grid(true).edit("new");
  setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
  await checkAi(false);
  setCurrentWorkspaceIdentity(workspace);
  await checkAi(true);
  press(input, "Escape");
});

it("再編集の読込中に前の取消が成功しても新しい欄の参加と印を保持", async () => {
  const view = grid(false);
  const old = await view.edit("first");
  const end = holdWrite(false);
  press(old, "Enter");
  await waitFor(() => expect(writes).toHaveBeenCalledOnce());
  press(old, "Escape");
  const read = latch();
  reads.mockImplementationOnce(async () => {
    await read.wait;
    return row();
  });
  view.open();
  await end();
  expect(writes).toHaveBeenCalledTimes(2);
  await act(async () => read.release());
  const next = view.field()!;
  fireEvent.change(next, { target: { value: "again" } });
  expect(recovery()).toMatchObject([{ text: "again" }]);
  await checkAi(true);
  press(next, "Escape");
  await checkAi(false);
});

it("旧取消の失敗で再編集分と別欄の印を外さない", async () => {
  const a = grid(false);
  const old = await a.edit("first");
  const end = holdWrite(true);
  press(old, "Enter");
  await waitFor(() => expect(writes).toHaveBeenCalledOnce());
  press(old, "Escape");
  const next = await a.edit("again");
  const b = grid(true);
  const other = await b.edit("second");
  await end();
  expect(next.value).toBe("again");
  await checkAi(true);
  press(other, "Escape");
  await checkAi(true);
  press(next, "Escape");
  await checkAi(false);
});

for (const mode of ["insert", "replace"] as const) {
  it.each(["印が最後", "列が最後", "事前保存中に先着", "分割準備中に先着"])(
    `専用提案 ${mode}: %s で同じ pending を一度だけ表示`,
    async (order) => {
      const split = order === "分割準備中に先着";
      const late = split || order === "事前保存中に先着";
      const { editor, diff } = pane(key, split);
      if (split) {
        pane(key, true);
        const tab = {
          nodeId: "s",
          isPreview: false,
          contentType: "scene",
        } as const;
        useTabStore.setState({
          tabs: [tab],
          secondaryTabs: [tab],
          activeTabId: "s",
          secondaryActiveTabId: "s",
          activeGroupIndex: 0,
          secondaryGroupOpen: true,
        });
      }
      const instance = createEditorInstanceId();
      const gate = latch();
      const save = vi.fn(async () => {
        await gate.wait;
        useEditorSessionStore.getState().setDocumentDirty(key, false, instance);
      });
      if (late) {
        registerSaveHandler(key, instance, save);
        disposers.push(() => unregisterSaveHandler(key, instance, save));
        act(() =>
          useEditorSessionStore
            .getState()
            .setDocumentDirty(key, true, instance),
        );
      }
      const ports = {
        isCurrentEditor: () => true,
        captureSave: vi.fn(
          () => ({ binding: { ...key, nodeType: "scene" } }) as never,
        ),
        persist: vi.fn(),
        reload: vi.fn(),
      };
      const gridView = grid(true);
      const input = await gridView.edit();
      const type = () => fireEvent.change(input, { target: { value: "new" } });
      if (!late) type();
      const pending = {
        sceneId: "s",
        stagingId: "p",
        mode,
        text: "x",
        replaceFrom: 1,
        replaceTo: 2,
      };
      useProseStagingStore.getState().enqueue(pending);
      const staging = renderHook(() =>
        useAgentProseStaging(editor, "s", diff, 0, ports),
      );
      if (late) {
        await waitFor(() => expect(save).toHaveBeenCalledOnce());
        type();
        await act(async () => gate.release());
      }
      const tail = latch();
      const queued = runGridBeatMutation("s", () => tail.wait);
      const clearMark = () =>
        act(async () => {
          press(input, "Escape");
        });
      const clearTail = () =>
        act(async () => {
          tail.release();
          await queued;
        });
      const markLast = order === "印が最後";
      await (markLast ? clearTail() : clearMark());
      expect(useProseStagingStore.getState().pending).toBe(pending);
      expect(starts).not.toHaveBeenCalled();
      expect(ports.captureSave).not.toHaveBeenCalled();
      await (markLast ? clearMark() : clearTail());
      await waitFor(() => expect(ai.getState().status).toBe("diffShown"));
      expect(starts).toHaveBeenCalledOnce();
      expect(ports.captureSave).toHaveBeenCalledOnce();
      expect(editor.getText()).toBe(mode === "insert" ? "xabc" : "axbc");
      expect(useProseStagingStore.getState().pending).toBeNull();
      staging.unmount();
      expect(save).toHaveBeenCalledTimes(split ? 2 : late ? 1 : 0);
    },
  );
}
