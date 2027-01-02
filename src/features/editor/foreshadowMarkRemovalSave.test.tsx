// @vitest-environment happy-dom
// 行の位置から付けた伏線の印は、次に保存するまで保存済みの本文に無い。作者がその印を
// 消したことを、保存が native へ伝える。画面・読込み・印付け・保存は実物、置き場だけ偽物。
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useForeshadowStore } from "@/features/foreshadow/foreshadowStore";
import type { MarkApplication } from "@/features/foreshadow/saveAnchors";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { hasRetiringSave } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { EditorPane } from "./EditorPane";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { useEditorStore } from "./editorStore";
import {
  clearRetainedEditorRecoveryDraftsForScopeChange,
  collectEditorRecoveryDrafts,
  draftScope,
  retainedDraftFor,
  saveScene,
} from "./editorSaveRegistry";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { addShownForeshadowSetup } from "./document/shownForeshadowMarks";
import { proseRevertWatch } from "./inlineAi/proseRevertWatch";
import { handOffSceneVersion } from "./sceneVersionHandoff";
import {
  append,
  docText,
  editorIn,
  flush,
  holdWriteResponse,
  ID,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";

const scene = makeNodeData({ id: ID, status: "draft" });
const { projectId } = scene;
const path = "/marks.gdx";
const noop = () => {};
const NONE = { setupIds: [], foreshadowIds: [] };

// 本文は「old body」。設置は old、回収は body に付く。
const setupRow: MarkApplication = {
  from: 1,
  to: 4,
  markName: "foreshadowSetup",
  attrs: { setupId: "row-setup", foreshadowId: "f1", baseVersion: 1 },
};
const payoffRow: MarkApplication = {
  from: 5,
  to: 9,
  markName: "foreshadowPayoff",
  attrs: { foreshadowId: "f2", baseVersion: 1 },
};

let db: ReturnType<typeof installSceneStorage>;
let anchors: MarkApplication[];

beforeEach(() => {
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: path,
    activeWorkspacePath: path,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({ projectId, nodes: [scene] });
  useExternalWriteStore.getState().clear();
  db = installSceneStorage(scene, "[]");
  anchors = [setupRow, payoffRow];
  const { invoke } = db.bridge;
  db.bridge.invoke = async (command, args) =>
    command === "foreshadow_load_anchors_for_scene"
      ? { ok: true, value: anchors as never }
      : invoke(command, args);
});

const sent = () =>
  db.bodyWrites().map(({ removedForeshadowMarks }) => removedForeshadowMarks);

function marksIn(editor: Editor) {
  const ids = new Set<string>();
  editor.state.doc.descendants((node) => {
    for (const { type, attrs } of node.marks)
      if (type.name.startsWith("foreshadow"))
        ids.add(attrs.setupId ?? attrs.foreshadowId);
  });
  return [...ids];
}

async function ready(container: HTMLElement, text = "old body") {
  await waitFor(() => {
    const editor = editorIn(container);
    expect(editor.isEditable).toBe(true);
    expect(editor.state.doc.textContent).toBe(text);
  });
  return editorIn(container);
}

const pane = (groupIndex: 0 | 1 = 0) => (
  <EditorPane
    nodeId={ID}
    groupIndex={groupIndex}
    contentType="scene"
    onFocus={noop}
  />
);

async function openPane(group: 0 | 1 = 0) {
  const { container } = render(pane(group));
  return ready(container);
}

const linear = (
  <LinearSceneBlock
    sceneId={ID}
    scene={scene}
    isMounted
    isActive
    placeholderHeight={100}
    onHeightChange={noop}
    onFocus={noop}
  />
);

function remove(editor: Editor, from: number, to: number) {
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    editor.commands.deleteRange({ from, to });
  });
}

/** 相手の画面の写しは、次の描画の時に当たる。 */
const mirrored = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

it("行から付けた印を消して保存すると、その印だけを伝え、次の保存では伝えない", async () => {
  const editor = await openPane();
  expect(marksIn(editor)).toEqual(["row-setup", "f2"]);

  remove(editor, 1, 4);
  await flush();
  remove(editor, 2, 6);
  await flush();
  append(editor, "next");
  await flush();

  expect(sent()).toEqual([
    { setupIds: ["row-setup"], foreshadowIds: [] },
    { setupIds: [], foreshadowIds: ["f2"] },
    NONE,
  ]);
});

it("消した印を伝えない保存が先に済んでも、次の通常の保存で伝える", async () => {
  const { invoke } = db.bridge;
  db.bridge.invoke = async (command, args) =>
    command === "agent_revert_prose_stage"
      ? { ok: false, error: "staging entry is not in accepted status" }
      : invoke(command, args);
  const editor = await openPane();
  remove(editor, 1, 4);
  // この本文の保存は、AI の採用の取り消しとして送られる。
  proseRevertWatch.arm({
    sceneId: ID,
    stagingId: "stage",
    preContentJson: JSON.stringify(editor.state.doc.toJSON()),
  });
  await flush();
  append(editor, "next");
  await flush();

  expect(sent()).toEqual([
    undefined,
    { setupIds: ["row-setup"], foreshadowIds: [] },
  ]);
});

it("消した印を保存の前に取り消すと、伝えない", async () => {
  const editor = await openPane();
  remove(editor, 1, 4);
  act(() => {
    editor.commands.undo();
  });
  append(editor, "!");
  await flush();
  expect(marksIn(editor)).toEqual(["row-setup", "f2"]);
  expect(sent()).toEqual([NONE]);
});

it("保存の後に取り消すと、印の戻った本文を保存する", async () => {
  const editor = await openPane();
  remove(editor, 1, 4);
  await flush();
  act(() => {
    editor.commands.undo();
  });
  await flush();
  expect(sent().at(-1)).toEqual(NONE);
  expect(db.bodyWrites().at(-1)!.foreshadowSetups).toEqual([
    expect.objectContaining({ id: "row-setup", fromPos: 1, toPos: 4 }),
  ]);
});

it("保存に失敗した時は、次の保存でも同じ印を伝える", async () => {
  const editor = await openPane();
  remove(editor, 1, 4);
  db.beforeBodySave.mockReturnValueOnce("save failed");
  await expect(flush()).rejects.toThrow();
  append(editor, "!");
  await flush();
  const removed = { setupIds: ["row-setup"], foreshadowIds: [] };
  expect(sent()).toEqual([removed, removed]);
});

it.each(["通常表示", "linear"])(
  "%s：保存を待つ間に消した印も、足して消した印も、次の保存で伝える",
  async (view) => {
    const { container } = render(view === "linear" ? linear : pane());
    const editor = await ready(container);
    if (view === "linear") handOff(body(bothMarks));
    append(editor, "!");
    const { pending, release } = await holdWriteResponse(
      db,
      "save_scene_body_bundle",
      flush,
    );
    remove(editor, 1, 4);
    // 再アンカーは、行を書いてから印を付ける。
    addShownForeshadowSetup(editor, "b");
    release();
    await act(() => pending);
    await flush();
    expect(sent()).toEqual([
      NONE,
      { setupIds: ["row-setup", "b"], foreshadowIds: [] },
    ]);
  },
);

it("2 つの画面：消した側が伝え、写しを受けた側の次の保存は伝えない", async () => {
  const left = await openPane(0);
  const right = await openPane(1);
  remove(left, 1, 4);
  await mirrored();
  expect(marksIn(right)).toEqual(["f2"]);
  await flush();
  append(right, "!");
  await flush();
  expect(sent()).toEqual([
    { setupIds: ["row-setup"], foreshadowIds: [] },
    NONE,
  ]);
});

it("2 つの画面：印の無い相手の写しで印が消えても、作者が消したとは伝えない", async () => {
  anchors = [];
  const left = await openPane(0);
  // 左を開いた後に、本文へ印の無い行ができた。
  anchors = [setupRow];
  const right = await openPane(1);
  expect(marksIn(right)).toEqual(["row-setup"]);

  append(left, "L");
  await mirrored();
  expect(marksIn(right)).toEqual([]);
  append(right, "R");
  await flush();
  append(right, "R");
  await flush();
  expect(new Set(sent().map((ids) => JSON.stringify(ids)))).toEqual(
    new Set([JSON.stringify(NONE)]),
  );
});

it("競合で断られて読み直した後は、読み直した本文から数え直す", async () => {
  const editor = await openPane();
  // 別の画面が row-setup を外し、別の印を付けて保存した。
  const other = { ...setupRow.attrs, setupId: "other-setup" };
  db.outsideWrite({
    content: JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "new",
              marks: [{ type: "foreshadowSetup", attrs: other }],
            },
            { type: "text", text: " body" },
          ],
        },
      ],
    }),
  });
  anchors = [{ ...setupRow, attrs: other }];
  remove(editor, 1, 4);
  await expect(flush()).rejects.toThrow();
  expect(sent()).toEqual([{ setupIds: ["row-setup"], foreshadowIds: [] }]);

  act(() =>
    useExternalWriteStore.getState().bumpReloadNonce(treeDocumentKey(ID)),
  );
  await waitFor(() => expect(editor.state.doc.textContent).toBe("new body"));
  await waitFor(() => expect(editor.isEditable).toBe(true));
  append(editor, "!");
  await flush();
  expect(sent().at(-1)).toEqual(NONE);
  expect(docText(db.row.content)).toBe("new body!");

  remove(editor, 1, 4);
  await flush();
  expect(sent().at(-1)).toEqual({
    setupIds: ["other-setup"],
    foreshadowIds: [],
  });
});

it("本文の変わらない書込みで版だけが進んだ時は、送り直しても同じ印を伝える", async () => {
  const editor = await openPane();
  db.outsideWrite({});
  remove(editor, 1, 4);
  await flush();
  const removed = { setupIds: ["row-setup"], foreshadowIds: [] };
  expect(sent()).toEqual([removed, removed]);
  expect(docText(db.row.content)).toBe(" body");
});

it.each(["通常表示", "linear"])(
  "%s：再アンカーした印を保存の前に取り消すと、伝える",
  async (view) => {
    anchors = [];
    const { container } = render(view === "linear" ? linear : pane());
    const editor = await ready(container);
    const { invoke } = db.bridge;
    db.bridge.invoke = async (command, args) =>
      command === "foreshadow_resolve_orphan"
        ? {
            ok: true,
            value: {
              setupId: "orphan",
              foreshadow: { id: "f1", version: 2 },
            } as never,
          }
        : invoke(command, args);
    useForeshadowStore.setState({
      items: [{ id: "f1", version: 1 } as never],
      setupsByForeshadowId: {
        f1: [{ id: "orphan", foreshadowId: "f1", isOrphan: true } as never],
      },
    });
    useTreeStore.setState({ activeSceneId: ID });
    useEditorStore.setState({ editor });
    act(() => {
      editor.view.dom.dispatchEvent(new FocusEvent("focus"));
      editor.commands.setTextSelection({ from: 1, to: 4 });
    });
    await act(() =>
      useForeshadowStore.getState().reanchorSetup("orphan", "f1"),
    );
    expect(marksIn(editor)).toEqual(["orphan"]);

    act(() => {
      editor.commands.undo();
    });
    expect(marksIn(editor)).toEqual([]);
    append(editor, "!");
    await flush();
    append(editor, "!");
    await flush();
    expect(sent()).toEqual([{ setupIds: ["orphan"], foreshadowIds: [] }, NONE]);
  },
);

it("linear：中央の画面の写しで入った未保存の印を消すと、伝える", async () => {
  const central = await openPane();
  const { container } = render(linear);
  const editor = await ready(container);
  expect(marksIn(editor)).toEqual([]);
  append(central, "!");
  await mirrored();
  expect(marksIn(editor)).toEqual(["row-setup", "f2"]);

  // 両方が未保存なので、後の保存は競合で断られる。
  remove(editor, 1, 4);
  await flush().catch(noop);
  expect(sent()).toContainEqual({ setupIds: ["row-setup"], foreshadowIds: [] });
});

/** 画面の外で書いた本文を、開いている画面へ渡す。 */
function handOff(body: object) {
  const from = db.row.version;
  const content = JSON.stringify(body);
  db.outsideWrite({ content });
  act(() =>
    handOffSceneVersion(ID, {
      from,
      to: db.row.version,
      contentJson: content,
      unplacedBeatsDoc: "[]",
    }),
  );
}

const line = (...content: object[]) => ({ type: "paragraph", content });
const body = (...content: object[]) => ({ type: "doc", content });
const plain = (text: string) => ({ type: "text", text });
const marked = (text: string, { markName, attrs }: MarkApplication) => ({
  ...plain(text),
  marks: [{ type: markName, attrs }],
});
const bothMarks = line(
  marked("old", setupRow),
  plain(" "),
  marked("body", payoffRow),
);
const setupB = {
  ...setupRow,
  attrs: { setupId: "b", foreshadowId: "f3", baseVersion: 1 },
};

function undo(editor: Editor) {
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    editor.commands.undo();
  });
}

/** 続けて届くと、直前の編集と同じ undo にまとまる。 */
const closeUndoStep = (editor: Editor) =>
  editor.view.dispatch(closeHistory(editor.state.tr));

it("linear：書き足しと一緒に届いた印は、書き足しを取り消しても残る", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  handOff(body(line(plain("added")), bothMarks));
  expect(editor.state.doc.textContent).toBe("addedold body");

  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body");
  expect(marksIn(editor)).toEqual(["row-setup", "f2"]);
  await flush();
  expect(sent()).toEqual([NONE]);
});

it.each(["通常表示", "linear"])(
  "%s：書き足しの後に届いた印も、書き足しを取り消した時に残る",
  async (view) => {
    anchors = [];
    const { container } = render(view === "linear" ? linear : pane());
    const editor = await ready(container);
    handOff(body(line(plain("old body")), line(plain("added"))));
    closeUndoStep(editor);
    handOff(body(bothMarks, line(plain("added"))));

    undo(editor);
    expect(editor.state.doc.textContent).toBe("old body");
    expect(marksIn(editor)).toEqual(["row-setup", "f2"]);
    await flush();
    expect(sent()).toEqual([NONE]);
  },
);

it("linear：外された印は、その前の書き足しを取り消しても戻らない", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  handOff(body(bothMarks, line(plain("added"))));
  closeUndoStep(editor);
  handOff(body(line(plain("old body")), line(plain("added"))));

  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body");
  expect(marksIn(editor)).toEqual([]);
});

it("linear：同じ行が並ぶ本文でも、書き足しの取り消しは元からある印を残す", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  const rows = [line(marked("same", setupRow)), line(marked("same", setupB))];
  handOff(body(line(plain("first")), ...rows));
  closeUndoStep(editor);
  handOff(body(line(plain("first")), line(plain("same")), ...rows));
  expect(marksIn(editor)).toEqual(["row-setup", "b"]);

  undo(editor);
  expect(editor.getJSON().content).toHaveLength(3);
  expect(marksIn(editor)).toEqual(["row-setup", "b"]);
});

const same = line(plain("same"));
/** 2 行の same に 1 行足し、後ろの 2 行に印が付いた本文。足された 1 行は 3 行のどれとも読める。 */
const undecidable = body(
  same,
  line(marked("same", setupRow)),
  line(marked("same", setupB)),
);

it("linear：届いた印がどの行の物か決められない時は、取り消しの記録だけを空にする", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  handOff(body(same, same));
  handOff(undecidable);
  undo(editor);
  expect(editor.getJSON().content).toHaveLength(3);
  expect(marksIn(editor)).toEqual(["row-setup", "b"]);

  // この後の入力は、今までどおり取り消せる。
  append(editor, "!");
  expect(editor.state.doc.textContent).toBe("samesamesame!");
  undo(editor);
  expect(editor.state.doc.textContent).toBe("samesamesame");
  expect(marksIn(editor)).toEqual(["row-setup", "b"]);
});

it("linear：未保存の入力がある時は、届いた本文を当てず、入力も取り消しの記録も残す", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  handOff(body(same, same));
  closeUndoStep(editor);
  append(editor, "!");
  handOff(undecidable);
  expect(editor.state.doc.textContent).toBe("samesame!");

  undo(editor);
  expect(editor.state.doc.textContent).toBe("samesame");
  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body");
});

it("linear：印の付いた文が足された時は、それより前の入力も取り消せる", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  append(editor, "。");
  await flush();
  closeUndoStep(editor);
  // 「。」の後ろに「。」で終わる文を足すので、前と後ろの一致が重なる。
  handOff(body(line(plain("old body。"), marked("new。", setupRow))));

  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body。");
  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body");
});

it("linear：印の範囲の途中に文が足された時は、取り消しで印を消さない", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  handOff(body(line(marked("old new body", setupRow))));
  undo(editor);
  expect(marksIn(editor)).toEqual(["row-setup"]);
});

it("linear：2 か所が変わり、間の行に印が届いた時は、取り消しで印を消さない", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  const rows = ["a", "key", "b"].map((text) => line(plain(text)));
  handOff(body(...rows));
  closeUndoStep(editor);
  handOff(
    body(line(plain("A")), line(marked("key", setupRow)), line(plain("B"))),
  );
  undo(editor);
  expect(marksIn(editor)).toEqual(["row-setup"]);
});

it.each([
  {
    name: "印が別の行に届いた",
    rows: [same, same, line(marked("old", setupRow))],
  },
  {
    name: "後ろに行が足された",
    rows: [line(marked("same", setupRow)), same, line(plain("old")), same],
  },
])("linear：同じ行が並んでいても、$name 時は取り消せる", async ({ rows }) => {
  const { container } = render(linear);
  const editor = await ready(container);
  handOff(body(same, same, line(plain("old"))));
  closeUndoStep(editor);
  handOff(body(...(rows.length === 3 ? [same, ...rows] : rows)));

  undo(editor);
  expect(editor.state.doc.textContent).toBe("samesameold");
  expect(marksIn(editor)).toEqual(["row-setup"]);
  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body");
});

it("linear：印だけが届いた後の undo は、その前の編集を戻し、印は残す", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  append(editor, "!");
  await flush();
  closeUndoStep(editor);
  const { tr } = editor.state;
  for (const { from, to, markName, attrs } of anchors)
    tr.addMark(from, to, editor.schema.mark(markName, attrs));
  handOff(tr.doc.toJSON() as object);
  expect(marksIn(editor)).toEqual(["row-setup", "f2"]);

  undo(editor);
  expect(editor.state.doc.textContent).toBe("old body");
  expect(marksIn(editor)).toEqual(["row-setup", "f2"]);
});

it("linear は行から印を付けないので、消した印は無いと伝える", async () => {
  const { container } = render(linear);
  const editor = await ready(container);
  expect(marksIn(editor)).toEqual([]);
  append(editor, "!");
  await flush();
  expect(sent()).toEqual([NONE]);
});

const removedSetup = { setupIds: ["row-setup"], foreshadowIds: [] };

async function closeWithDraft(view: "中央" | "linear" | "印なしの linear") {
  anchors = [setupRow, { ...setupB, from: 5, to: 9 }];
  const first = render(view === "中央" ? pane() : linear);
  const editor = await ready(first.container);
  if (view === "linear")
    handOff(
      body(line(marked("old", setupRow), plain(" "), marked("body", setupB))),
    );
  expect(marksIn(editor)).toEqual(
    view === "印なしの linear" ? [] : ["row-setup", "b"],
  );
  remove(editor, 1, 4);
  db.beforeBodySave.mockReturnValueOnce("save failed");
  first.unmount();
  await waitFor(() => expect(hasRetiringSave(treeDocumentKey(ID))).toBe(false));
  expect(sent()).toEqual([view === "印なしの linear" ? NONE : removedSetup]);
}

async function reopenDraft(text = " body") {
  const { container } = render(pane());
  fireEvent.click(await screen.findByText(i18next.t("sceneLoad.restoreDraft")));
  return ready(container, text);
}

it.each(["中央", "linear", "印なしの linear"] as const)(
  "%s で閉じた下書きを中央で戻すと、消した設置だけを一度伝える",
  async (view) => {
    await closeWithDraft(view);
    const editor = await reopenDraft();
    await flush();
    append(editor, "!");
    await flush();
    expect(sent().slice(1)).toEqual([
      view === "印なしの linear" ? NONE : removedSetup,
      NONE,
    ]);
  },
);

it("下書きで消した回収も、戻した後に一度だけ伝える", async () => {
  const first = render(pane());
  remove(await ready(first.container), 5, 9);
  db.beforeBodySave.mockReturnValueOnce("save failed");
  first.unmount();
  await waitFor(() => expect(hasRetiringSave(treeDocumentKey(ID))).toBe(false));
  const editor = await reopenDraft("old ");
  await flush();
  append(editor, "!");
  await flush();
  const removed = { setupIds: [], foreshadowIds: ["f2"] };
  expect(sent()).toEqual([removed, removed, NONE]);
});

it("linear：linear で閉じた下書きを linear で戻すと、消した設置を一度伝える", async () => {
  await closeWithDraft("linear");
  const { container } = render(linear);
  fireEvent.click(await screen.findByText(i18next.t("sceneLoad.restoreDraft")));
  const editor = await ready(container, " body");
  await flush();
  append(editor, "!");
  await flush();
  expect(sent().slice(1)).toEqual([removedSetup, NONE]);
});

it("下書きを戻した後に削除を取り消して印が戻ると伝えない", async () => {
  await closeWithDraft("中央");
  const editor = await reopenDraft();
  // 開き直すと履歴は空になるので、削除の逆操作で印ごと戻す。
  act(() => {
    editor.commands.insertContentAt(1, marked("old", setupRow));
  });
  expect(marksIn(editor)).toEqual(["row-setup", "b"]);
  await flush();
  expect(sent().slice(1)).toEqual([NONE]);
});

it("保存済みの本文を開くと、下書きで消した印を引き継がない", async () => {
  await closeWithDraft("中央");
  anchors = [];
  const { container } = render(pane());
  fireEvent.click(
    await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
  );
  append(await ready(container), "!");
  await act(() => saveScene(ID));
  expect(sent().slice(1)).toEqual([NONE]);
});

it("別の場面を開いてから下書きに戻っても、消した設置を伝える", async () => {
  await closeWithDraft("中央");
  const other = makeNodeData({ id: "another", projectId, status: "draft" });
  useTreeStore.setState({ nodes: [scene, other] });
  installSceneStorage(other, "[]");
  const second = render(
    <EditorPane
      nodeId={other.id}
      groupIndex={0}
      contentType="scene"
      onFocus={noop}
    />,
  );
  expect(marksIn(await ready(second.container))).toEqual([]);
  second.unmount();
  vi.stubGlobal("grimodex", db.bridge);
  await reopenDraft();
  await flush();
  expect(sent().slice(1)).toEqual([removedSetup]);
});

it("消した印は下書きの書き出しに含めず、作品の切替で下書きと一緒に捨てる", async () => {
  await closeWithDraft("中央");
  const scope = draftScope(projectId);
  const retained = () => retainedDraftFor(treeDocumentKey(ID), scope);
  expect(retained()?.base).toMatchObject({
    removedForeshadowMarks: removedSetup,
  });
  const exported = collectEditorRecoveryDrafts();
  expect(exported).toHaveLength(1);
  expect(exported[0]).not.toHaveProperty("base");
  expect(JSON.stringify(exported)).not.toContain("row-setup");
  clearRetainedEditorRecoveryDraftsForScopeChange();
  expect(retained()).toBeUndefined();
  expect(collectEditorRecoveryDrafts()).toEqual([]);
});

it.each([true, false])(
  "未通知のまま保存した後に本文が届くと、戻らなかった印だけを一度伝える（印の復帰：%s）",
  async (returned) => {
    const { invoke } = db.bridge;
    db.bridge.invoke = async (command, args) =>
      command === "agent_revert_prose_stage"
        ? { ok: false, error: "staging entry is not in accepted status" }
        : invoke(command, args);
    const editor = await openPane();
    remove(editor, 1, 4);
    proseRevertWatch.arm({
      sceneId: ID,
      stagingId: "stage",
      preContentJson: JSON.stringify(editor.state.doc.toJSON()),
    });
    await flush();
    // 届いた本文で外れた回収は、作者が消した印ではない。
    handOff(
      body(
        line(returned ? marked("new", setupRow) : plain("new"), plain(" body")),
      ),
    );
    expect(editor.state.doc.textContent).toBe("new body");
    append(editor, "!");
    await flush();
    append(editor, "!");
    await flush();
    expect(sent()).toEqual([undefined, returned ? NONE : removedSetup, NONE]);
  },
);

it("印の無い linear の下書きを中央で戻しても、作者が消したとは伝えない", async () => {
  const first = render(linear);
  append(await ready(first.container), " + draft");
  db.beforeBodySave.mockReturnValueOnce("save failed");
  first.unmount();
  await waitFor(() => expect(hasRetiringSave(treeDocumentKey(ID))).toBe(false));

  const { container } = render(pane());
  fireEvent.click(await screen.findByText(i18next.t("sceneLoad.restoreDraft")));
  await ready(container, "old body + draft");
  await flush();
  expect(docText(db.row.content)).toBe("old body + draft");
  expect(sent().at(-1)).toEqual(NONE);
});
