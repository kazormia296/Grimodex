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
import {
  getCurrentProjectId,
  getLoadedProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
import { beginBeatStream } from "@/features/editor/beat/insertBeatStream";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import {
  _resetGridBeatMutationQueueForTests,
  isGridBeatMutationRunning,
  isGridBeatPending,
  runGridBeatMutation,
} from "@/features/editor/beat/gridBeatMutationQueue";
import { UnplacedBeatItem } from "@/features/editor/UnplacedBeatItem";
import { LinearSceneBlock } from "@/features/editor/LinearSceneBlock";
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
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: async () => null,
  loadAllProposedProse: async () => [{ sceneId: "s", stagingId: "p" }],
}));
vi.mock("@/features/agent-writes/proseDeferral", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/proseDeferral")>()),
  isProseDeferred: async () => false,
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
  const { container } = render(
    <LinearSceneBlock
      sceneId="s"
      isMounted
      isActive
      placeholderHeight={300}
      onHeightChange={() => {}}
      onFocus={() => {}}
    />,
  );
  const body = () =>
    container.querySelector<HTMLElement>(
      '[data-editor-loaded-document-id="s"] .ProseMirror[contenteditable="true"]',
    );
  await waitFor(() => expect(body()).toBeVisible());
  return async () => {
    body()!.dispatchEvent(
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
describe.each([true, false])("Grid 先着 (追加=%s)", (add) => {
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

for (const confirm of ["Enter", "blur", "静止"]) {
  it.each(["再試行", "破棄"])(
    `読込が重なる再編集: 無入力の${confirm}確定が失敗したら%sまで解放しない`,
    async (resolve) => {
      const view = grid(false);
      const first = await view.edit("new");
      const saving = latch();
      const reopening = latch();
      for (const gate of [saving, reopening]) {
        reads.mockImplementationOnce(async () => {
          await gate.wait;
          return row();
        });
      }
      const fail = holdWrite(true);
      reads.mockClear();
      press(first, "Enter");
      await waitFor(() => expect(reads).toHaveBeenCalledOnce());
      press(first, "Escape");
      view.open();
      expect(reads).toHaveBeenCalledTimes(2);
      await act(async () => saving.release());
      expect(writes).toHaveBeenCalledOnce();
      await act(async () => reopening.release());
      const next = view.field()!;
      expect(next.value).toBe("new");
      if (confirm === "Enter") press(next, "Enter");
      if (confirm === "blur") fireEvent.blur(next);
      const pending =
        confirm === "静止" ? expect(flush()).rejects.toThrow() : null;
      await fail();
      await pending;
      expect(isGridBeatMutationRunning(scene.id)).toBe(false);
      expect(recovery()).toMatchObject([{ text: "new" }]);
      expect(next.value).toBe("new");
      await checkAi(true);
      await act(async () => {
        press(next, resolve === "再試行" ? "Enter" : "Escape");
      });
      expect(recovery()).toEqual([]);
      expect(view.field()).toBeNull();
      expect(writes).toHaveBeenCalledTimes(resolve === "再試行" ? 2 : 1);
      expect(JSON.parse(row().unplacedBeatsDoc)[0].content[0].text).toBe(
        resolve === "再試行" ? "new" : "old",
      );
      await checkAi(false);
    },
  );
}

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

it.each(["変換終了", "離脱"])(
  "旧取消の成功で再編集中の変換を解かず、%sで解放",
  async (end) => {
    const view = grid(false);
    const first = await view.edit("first");
    const resolve = holdWrite(false);
    press(first, "Enter");
    await waitFor(() => expect(writes).toHaveBeenCalledOnce());
    press(first, "Escape");
    const next = await view.edit();
    fireEvent.compositionStart(next);
    await resolve();
    expect(isGridBeatMutationRunning("s")).toBe(false);
    expect(next.isConnected).toBe(true);
    await checkAi(true);
    if (end === "離脱") view.unmount();
    else fireEvent.compositionEnd(next);
    await checkAi(false);
  },
);

for (const split of [false, true]) {
  it.each(["insert", "replace"] as const)(
    `専用提案 %s: ${split ? "分割準備" : "即時表示"}は Grid 中に開始せず置換は再読込で表示`,
    async (mode) => {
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
      const input = await grid(true).edit("new");
      const proposal = {
        sceneId: "s",
        stagingId: "p",
        mode,
        text: "x",
        replaceFrom: 1,
        replaceTo: 2,
      };
      useProseStagingStore.getState().enqueue(proposal);
      renderHook(() => useAgentProseStaging(editor, "s", diff, 0));
      await act(async () => {});
      expect(starts).not.toHaveBeenCalled();
      expect(editor.getText()).toBe("abc");
      await act(async () => {
        press(input, "Escape");
      });
      if (mode === "replace") {
        expect(starts).not.toHaveBeenCalled();
        expect(editor.getText()).toBe("abc");
        await act(async () =>
          useProseStagingStore.getState().enqueue(proposal),
        );
      }
      expect(ai.getState().status).toBe("diffShown");
      expect(ai.getState().stagingId).toBe("p");
      expect(editor.getText()).toBe(mode === "insert" ? "xabc" : "axbc");
      expect(useProseStagingStore.getState().pending).toBeNull();
      expect(toast.info).not.toHaveBeenCalled();
      expect(starts).toHaveBeenCalledOnce();
      expect(generateInlineAi).not.toHaveBeenCalled();
    },
  );
}

function holdPreSave() {
  const instance = createEditorInstanceId();
  const gate = latch();
  const save = vi.fn(async () => {
    await gate.wait;
    useEditorSessionStore.getState().setDocumentDirty(key, false, instance);
  });
  registerSaveHandler(key, instance, save);
  disposers.push(() => unregisterSaveHandler(key, instance, save));
  act(() =>
    useEditorSessionStore.getState().setDocumentDirty(key, true, instance),
  );
  return { save, release: () => act(async () => gate.release()) };
}

function stage(split: boolean, mode: "insert" | "replace", plain = false) {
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
  const ports = {
    isCurrentEditor: () => true,
    captureSave: vi.fn(
      () => ({ binding: { ...key, nodeType: "scene" } }) as never,
    ),
    persist: vi.fn(),
    reload: vi.fn(),
  };
  const pending = {
    sceneId: "s",
    stagingId: "p",
    mode,
    text: "x",
    replaceFrom: 1,
    replaceTo: 2,
  };
  useProseStagingStore.getState().enqueue(pending);
  const hook = renderHook(() =>
    useAgentProseStaging(editor, "s", diff, 0, plain ? undefined : ports),
  );
  return { editor, pending, hook, ports };
}

it.each(["insert", "replace", "先頭入力", "別場面 AI で再入"] as const)(
  "分割準備中に Grid 先着: %s",
  async (order) => {
    const input = await grid(true).edit();
    const { save, release } = holdPreSave();
    const { editor } = stage(
      true,
      order === "insert" ? order : "replace",
      true,
    );
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: "new" } });
    expect(input.isConnected).toBe(true);
    expect(isGridBeatPending("s")).toBe(true);
    expect(editor.getText()).toBe("abc");
    expect(starts).not.toHaveBeenCalled();
    if (order === "別場面 AI で再入") {
      const other = pane(documentKeyForEditor("scene", "other"));
      await act(() => other.diff.generate(command, context));
      expect(ai.getState().activeEditor).toBe(other.editor);
      act(() => ai.getState().reset());
      expect(starts).toHaveBeenCalledOnce();
      starts.mockClear();
    }
    await release();
    expect(isGridBeatPending("s")).toBe(true);
    expect(starts).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("abc");
    if (order === "先頭入力")
      act(() => {
        editor.commands.insertContentAt(1, "z");
      });
    await act(async () => {
      press(input, "Escape");
    });
    expect(starts).toHaveBeenCalledTimes(order === "insert" ? 1 : 0);
    expect(editor.getText()).toBe(
      order === "先頭入力" ? "zabc" : order === "insert" ? "xabc" : "abc",
    );
    expect(useProseStagingStore.getState().pending).toBeNull();
  },
);

it.each(["即時", "見送り中", "解消後"])(
  "置換: %s に別場面の AI で effect を張り直しても先頭入力後は失効",
  async (order) => {
    const input = await grid(true).edit("new");
    const { editor, ports } = stage(false, "replace", order === "即時");
    expect(starts).not.toHaveBeenCalled();
    if (order === "解消後") {
      const gate = holdPreSave();
      await act(async () => {
        press(input, "Escape");
      });
      expect(gate.save).not.toHaveBeenCalled();
      await gate.release();
    }
    const other = pane(documentKeyForEditor("scene", "other"));
    await act(() => other.diff.generate(command, context));
    expect(ai.getState().activeEditor).toBe(other.editor);
    starts.mockClear();
    act(() => {
      editor.commands.insertContentAt(1, "z");
    });
    act(() => ai.getState().reset());
    if (order !== "解消後")
      await act(async () => {
        press(input, "Escape");
      });
    expect(starts).not.toHaveBeenCalled();
    expect(ports.captureSave).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("zabc");
    expect(useProseStagingStore.getState().pending).toBeNull();
  },
);

it("別場面 AI 実行中に受け取った置換も Grid の先着なら手放す", async () => {
  const input = await grid(true).edit("new");
  const other = pane(documentKeyForEditor("scene", "other"));
  await act(() => other.diff.generate(command, context));
  expect(ai.getState().activeEditor).toBe(other.editor);
  starts.mockClear();
  const { editor } = stage(false, "replace");
  expect(editor.getText()).toBe("abc");
  act(() => {
    editor.commands.insertContentAt(1, "z");
  });
  press(input, "Escape");
  await act(async () => ai.getState().reset());
  expect(starts).not.toHaveBeenCalled();
  expect(editor.getText()).toBe("zabc");
  expect(useProseStagingStore.getState().pending).toBeNull();
});

it.each(["Beat 単独", "Grid が先", "Beat 延期後に Grid 入力"])(
  "置換は Beat 単独なら再試行し Grid なら手放す: %s",
  async (order) => {
    const withGrid = order === "Grid が先";
    const input = await grid(true).edit(withGrid ? "new" : undefined);
    const gate = holdPreSave();
    const { editor } = stage(false, "replace");
    if (withGrid) {
      expect(gate.save).not.toHaveBeenCalled();
      press(input, "Escape");
    } else await waitFor(() => expect(gate.save).toHaveBeenCalledOnce());
    const end = beginBeatStream(editor);
    await gate.release();
    expect(starts).not.toHaveBeenCalled();
    act(() => {
      editor.commands.insertContentAt(1, "z");
    });
    const afterBeat = order === "Beat 延期後に Grid 入力";
    if (afterBeat) fireEvent.change(input, { target: { value: "new" } });
    await act(async () => end());
    if (afterBeat) {
      expect(starts).not.toHaveBeenCalled();
      expect(editor.getText()).toBe("zabc");
      await act(async () => {
        press(input, "Escape");
      });
    }
    expect(starts).toHaveBeenCalledTimes(withGrid || afterBeat ? 0 : 1);
    expect(editor.getText()).toBe(withGrid || afterBeat ? "zabc" : "zxabc");
    expect(useProseStagingStore.getState().pending).toBeNull();
  },
);

it.each(["insert", "replace", "後着"] as const)(
  "解消後の事前保存中に project 交替: %s",
  async (mode) => {
    const input = await grid(true).edit("new");
    const { editor, pending } = stage(
      false,
      mode === "replace" ? mode : "insert",
    );
    expect(starts).not.toHaveBeenCalled();
    const { save, release } = holdPreSave();
    await act(async () => {
      press(input, "Escape");
    });
    if (mode === "replace") expect(save).not.toHaveBeenCalled();
    else await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const previous = getLoadedProjectId();
    disposers.push(() => publishCurrentProjectId(previous));
    publishCurrentProjectId("other-project");
    seedWritableProject();
    const next = { ...pending, sceneId: "other" };
    if (mode === "後着")
      act(() => useProseStagingStore.getState().enqueue(next));
    await release();
    expect(starts).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("abc");
    expect(useProseStagingStore.getState().pending).toBe(
      mode === "後着" ? next : null,
    );
  },
);

const firstWorkspace = { path: "dummy", openRevision: 1 };
const nextWorkspace = { ...firstWorkspace, openRevision: 2 };

it("旧世代の保存列は新世代の同じ場面の AI を止めない", async () => {
  setCurrentWorkspaceIdentity(firstWorkspace);
  const gate = latch();
  const queued = runGridBeatMutation("s", () => gate.wait);
  try {
    await checkAi(true);
    setCurrentWorkspaceIdentity(nextWorkspace);
    expect(isGridBeatMutationRunning("s")).toBe(true);
    await checkAi(false);
  } finally {
    gate.release();
    await queued;
  }
});

it.each([true, false])(
  "欄の印は受理世代だけを止め、残った欄の次の入力は新世代を止める (追加=%s)",
  async (add) => {
    setCurrentWorkspaceIdentity(firstWorkspace);
    const view = grid(add);
    const input = await view.edit("new");
    setCurrentWorkspaceIdentity(nextWorkspace);
    await checkAi(false);
    press(input, "Escape");
    setCurrentWorkspaceIdentity(firstWorkspace);
    await checkAi(false);
    setCurrentWorkspaceIdentity(nextWorkspace);
    const next = await view.edit();
    fireEvent.compositionStart(next);
    await checkAi(true);
    fireEvent.compositionEnd(next);
    fireEvent.change(next, { target: { value: "again" } });
    await checkAi(true);
    press(next, "Escape");
    await checkAi(false);

    const retained = await view.edit();
    setCurrentWorkspaceIdentity({ ...nextWorkspace, openRevision: 3 });
    fireEvent.change(retained, { target: { value: "retained" } });
    expect(retained.isConnected).toBe(true);
    await checkAi(true);
    press(retained, "Escape");
    await checkAi(false);
  },
);
