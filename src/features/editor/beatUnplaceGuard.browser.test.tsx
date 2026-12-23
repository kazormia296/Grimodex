import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorPane } from "./EditorPane";
import { findBeatById } from "./beat/insertBeatStream";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { defaultEditorDocumentServices } from "./document/saveEditorDocument";
import { useEditorStore } from "./editorStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { resetPendingGuardThrottle } from "./inlineAi/pendingGuard";
import { flush, installSceneStorage } from "./sceneBodyDateSave.testSupport";
import { useTabStore } from "./tabStore";
import { useBeatDragDrop } from "./useBeatDragDrop";

vi.mock("./useBeatDragDrop", { spy: true });

const scene = makeNodeData({ id: "scene-beat", projectId: "project-beat" });
const beatId = "placed";
const beats = () => useUnplacedBeatsStore.getState().getBeats(scene.id);

afterEach(() => {
  useTabStore.setState(useTabStore.getInitialState());
  publishCurrentProjectId(null);
  resetPendingGuardThrottle();
  vi.restoreAllMocks();
  vi.mocked(useBeatDragDrop).mockClear();
});

async function openScene(beatText = "節") {
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(scene.projectId);
  setCurrentWorkspaceIdentity({ path: "/beat.gdx", openRevision: 1 });
  seedWritableProject();
  const storage = installSceneStorage(scene, "[]");
  storage.row.content = JSON.stringify({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "本文" }] },
      {
        type: "sceneBeat",
        attrs: { id: beatId, beatType: "free" },
        content: beatText ? [{ type: "text", text: beatText }] : [],
      },
      { type: "paragraph" },
    ],
  });
  vi.stubGlobal("grimodex", {
    ...storage.bridge,
    invoke: async (...args: Parameters<typeof storage.bridge.invoke>) =>
      args[0] === "get_global_settings"
        ? { ok: true, value: {} }
        : storage.bridge.invoke(...args),
  });
  useTreeStore.setState({
    projectId: scene.projectId,
    nodes: [scene],
    scenes: [scene],
    activeSceneId: scene.id,
  });
  useTabStore.getState().openPinned(scene.id);
  render(
    <EditorPane
      nodeId={scene.id}
      contentType="scene"
      groupIndex={0}
      inputProjectionAuthority="standalone"
      onFocus={() => {}}
    />,
  );
  await screen.findByTestId("beat-menu-btn");
  await waitFor(() =>
    expect(useEditorStore.getState().editor?.state.doc.textContent).toBe(
      `本文${beatText}`,
    ),
  );
  const editor = useEditorStore.getState().editor!;
  expect(findBeatById(editor, beatId)).not.toBeNull();
  expect(beats()).toEqual([]);
  return { editor, storage };
}

async function unplace(via: string) {
  if (via === "メニュー") {
    fireEvent.click(screen.getByTestId("beat-menu-btn"));
    const button = await screen.findByTestId("beat-menu-unplace");
    expect(button).toBeEnabled();
    fireEvent.click(button);
    return;
  }
  // EditorPane が DndContext に渡した実際のハンドラーに、未配置欄へのドロップを渡す。
  const drag = vi.mocked(useBeatDragDrop).mock.results.at(-1)!;
  if (drag.type !== "return") throw new Error("ドラッグの準備ができていない");
  const start = {
    activatorEvent: new PointerEvent("pointerdown"),
    active: {
      id: "placed-drag",
      data: { current: { placedBeatId: beatId } },
      rect: { current: { initial: null, translated: null } },
    },
  };
  act(() => {
    drag.value.onDragStart(start);
    drag.value.onDragEnd({
      ...start,
      collisions: null,
      delta: { x: 0, y: 0 },
      over: {
        id: "unplaced-drop-zone",
        data: { current: undefined },
        disabled: false,
        rect: new DOMRect(),
      },
    });
  });
}

function observeSave(editor: Editor) {
  const places = () =>
    Number(!!findBeatById(editor, beatId)) +
    beats().filter((beat) => beat.id === beatId).length;
  const observed: number[] = [];
  const record = () => {
    observed.push(places());
  };
  editor.on("beforeTransaction", record);
  editor.on("transaction", record);
  editor.on("update", record);
  const unsubscribe = useUnplacedBeatsStore
    .getState()
    .subscribe(scene.id, record);
  const read = defaultEditorDocumentServices.readUnplacedBeatsDoc;
  const reads = vi
    .spyOn(defaultEditorDocumentServices, "readUnplacedBeatsDoc")
    .mockImplementation((id) => {
      record();
      return read(id);
    });
  const saves = vi.spyOn(defaultEditorDocumentServices, "persistSceneBody");
  onTestFinished(() => {
    unsubscribe();
    editor.off("beforeTransaction", record);
    editor.off("transaction", record);
    editor.off("update", record);
  });
  return async () => {
    expect(observed.length).toBeGreaterThan(0);
    await flush();
    expect(reads).toHaveBeenCalledWith(scene.id);
    expect(saves).toHaveBeenCalled();
    for (const [id, doc, options] of saves.mock.calls) {
      expect(id).toBe(scene.id);
      expect(doc.textContent).toBe("本文");
      expect(JSON.parse(options.unplacedBeatsDoc)).toEqual([
        expect.objectContaining({ id: beatId }),
      ]);
    }
    expect(new Set(observed)).toEqual(new Set([1]));
  };
}

it.each(["メニュー", "ドラッグ"])(
  "%sで未配置へ移す時、本文と置き場を通じて常に一件だけ保存する",
  async (via) => {
    const { editor, storage } = await openScene();
    const verifySave = observeSave(editor);
    await unplace(via);
    expect(findBeatById(editor, beatId)).toBeNull();
    expect(beats().map((beat) => beat.id)).toEqual([beatId]);
    await verifySave();
    expect(storage.bodyWrites()).toHaveLength(1);
  },
);

it.each(["メニュー", "ドラッグ"])(
  "差分表示中は%sで未配置へ移さず、保留中と知らせる",
  async (via) => {
    const { editor } = await openScene();
    act(() =>
      useInlineAiStore.setState({ status: "diffShown", activeEditor: editor }),
    );
    const before = editor.state.doc;
    const info = vi.spyOn(toast, "info");
    resetPendingGuardThrottle();
    await unplace(via);
    expect.soft(editor.state.doc).toBe(before);
    expect.soft(beats()).toEqual([]);
    expect(info).toHaveBeenCalledWith(i18next.t("inlineAi.pendingBlocked"));
  },
);

it.each(["メニュー", "ドラッグ"])(
  "%sで空の Beat を外すと、置き場に content が null の行を保存し、ドラッグ時に Beat と表示する",
  async (via) => {
    const { editor, storage } = await openScene("");
    await unplace(via);
    expect(findBeatById(editor, beatId)).toBeNull();
    const expected = [
      {
        id: beatId,
        beatType: "free",
        pov: null,
        collapsed: false,
        content: null,
      },
    ];
    expect(beats()).toStrictEqual(expected);
    await flush();
    expect(JSON.parse(storage.row.unplacedBeatsDoc)).toStrictEqual(expected);
    await checkDragPreview();
  },
);

async function checkDragPreview() {
  // 直接の onDragStart では dnd-kit のドラッグが始まらず表示が描かれないので、掴み口をポインターで操作する。
  const handle = screen.getByRole("button", {
    name: i18next.t("editor.beat.unplacedDragHandle"),
  });
  fireEvent.pointerDown(handle, {
    button: 0,
    isPrimary: true,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
  });
  fireEvent.pointerMove(document, {
    button: 0,
    isPrimary: true,
    pointerId: 1,
    clientX: 40,
    clientY: 40,
  });
  // 文の無い行のドラッグ表示は「Beat」。content が null でも表示が描かれる。
  expect(await screen.findByText("Beat")).toBeInTheDocument();
}
