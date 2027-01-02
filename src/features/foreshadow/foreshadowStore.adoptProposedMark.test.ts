// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createSetup,
  deleteSetup,
  listSetups,
  saveSceneContent,
  loadSceneFull,
} = vi.hoisted(() => ({
  createSetup: vi.fn(),
  deleteSetup: vi.fn(),
  listSetups: vi.fn(),
  saveSceneContent: vi.fn(),
  loadSceneFull: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  createForeshadowSetup: createSetup,
  deleteSetup,
  listForeshadows: vi.fn().mockResolvedValue([]),
  listSetups,
}));
vi.mock("@/features/tree/api", () => ({
  saveSceneContent,
  loadSceneFull,
  loadSceneContent: vi.fn().mockResolvedValue(null),
  loadSceneContents: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/db/client", () => ({ db: {} }));

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import { useSceneStore } from "@/features/tree/store";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { createBodyTestEditor } from "./foreshadowBody.testSupport";
import { useForeshadowStore } from "./foreshadowStore";
import type { ForeshadowWithLabel } from "./types";

const foreshadow = (version: number) =>
  ({
    id: "f-1",
    projectId: "p-1",
    title: "銀の鍵",
    payoffSceneId: null,
    version,
    label: "planned",
    setupCount: 0,
  }) as ForeshadowWithLabel;

const candidate = (fromPosHint: number) => ({
  sceneId: "s-1",
  kind: "designated_existing" as const,
  existingExcerpt: "銀の鍵",
  fromPosHint,
  toPosHint: fromPosHint + 3,
  rationale: "後で扉を開ける",
  predictedStrength: "subtle" as const,
});

let editor: Editor;
let version: number;
let unsubscribe: () => void;

/** 開いている本文にある設置の印の範囲。 */
const marks = () =>
  deriveSceneBodySnapshot(editor.state.doc, []).foreshadowSetups.map(
    ({ fromPos, toPos }) => [fromPos, toPos],
  );

async function adopt(body: string | object, hint: number) {
  editor.commands.setContent(body);
  useForeshadowStore.setState({
    items: [foreshadow(0)],
    proposeResults: { "f-1": [candidate(hint)] },
    setupsByForeshadowId: {},
  });
  await useForeshadowStore.getState().adoptProposedSetup("f-1", 0);
  const row = createSetup.mock.calls.at(-1)?.[0];
  return [row?.fromPos, row?.toPos];
}

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId("p-1");
  editor = createBodyTestEditor();
  version = 0;
  createSetup.mockImplementation(async (setup: object) => ({
    setup,
    foreshadow: foreshadow(1),
  }));
  deleteSetup.mockResolvedValue(foreshadow(2));
  listSetups.mockResolvedValue([]);
  saveSceneContent.mockImplementation(async () => ({
    contentVersion: version + 1,
  }));
  loadSceneFull.mockImplementation(async () => ({
    projectId: "p-1",
    version,
    content: JSON.stringify(editor.getJSON()),
    unplacedBeatsDoc: "[]",
  }));
  unsubscribe = onSceneVersionHandoff(
    "s-1",
    ({ to, contentJson }) => {
      version = to;
      if (contentJson) editor.commands.setContent(JSON.parse(contentJson));
    },
    () => ({ editor, version, dirty: false }),
  );
  useGlobalHistoryStore.getState().clear();
});

afterEach(() => {
  unsubscribe();
  editor.destroy();
});

describe("adopting a proposed setup in an open scene", () => {
  it("marks the excerpt where it stands, not at the approximate position", async () => {
    expect(await adopt("<p>机の上に銀の鍵があった。</p>", 1)).toEqual([5, 8]);
    expect(marks()).toEqual([[5, 8]]);
    expect(saveSceneContent.mock.calls[0]?.[1].content).toContain(
      "foreshadowSetup",
    );
  });

  it.each([
    { hint: 1, at: [1, 4] },
    { hint: 9, at: [8, 11] },
  ])("picks the excerpt nearest to $hint", async ({ hint, at }) => {
    expect(await adopt("<p>銀の鍵。あれは銀の鍵だ。</p>", hint)).toEqual(at);
    expect(marks()).toEqual([at]);
  });

  it("keeps the approximate position, without a mark, when the excerpt is absent", async () => {
    expect(await adopt("<p>机の上に何もなかった。</p>", 3)).toEqual([3, 6]);
    expect(marks()).toEqual([]);
    expect(saveSceneContent).not.toHaveBeenCalled();
  });

  it("keeps the mark on its text when words are typed before it", async () => {
    await adopt("<p>机の上に銀の鍵があった。</p>", 1);
    editor.commands.insertContentAt(1, "古い");
    expect(marks()).toEqual([[7, 10]]);
  });

  it("takes the mark off again on undo, and keeps what was typed since", async () => {
    await adopt("<p>机の上に銀の鍵があった。</p>", 1);
    editor.commands.insertContentAt(1, "古い");
    expect(marks()).toEqual([[7, 10]]);
    await useGlobalHistoryStore.getState().undo();
    expect(deleteSetup).toHaveBeenCalledTimes(1);
    expect(marks()).toEqual([]);
    expect(editor.getText()).toBe("古い机の上に銀の鍵があった。");
  });

  it("marks the excerpt again on redo, as a request of its own", async () => {
    await adopt("<p>机の上に銀の鍵があった。</p>", 1);
    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().redo();
    expect(marks()).toEqual([[5, 8]]);
    expect(createSetup).toHaveBeenCalledTimes(2);
    const [first, second] = createSetup.mock.calls.map(
      ([, , requestId]) => requestId,
    );
    expect(second).not.toBe(first);
  });

  it("keeps the count and the label with the list on adopt, undo and redo", async () => {
    const shown = () => {
      const { items, setupsByForeshadowId } = useForeshadowStore.getState();
      const { setupCount, label } = items[0]!;
      return [setupsByForeshadowId["f-1"]?.length, setupCount, label];
    };
    listSetups.mockImplementation(async () =>
      createSetup.mock.calls.length > deleteSetup.mock.calls.length
        ? [{ foreshadowId: "f-1", strength: "moderate" }]
        : [],
    );
    await adopt("<p>机の上に銀の鍵があった。</p>", 1);
    expect(shown()).toEqual([1, 1, "seeded"]);
    await useGlobalHistoryStore.getState().undo();
    expect(shown()).toEqual([0, 0, "planned"]);
    await useGlobalHistoryStore.getState().redo();
    expect(shown()).toEqual([1, 1, "seeded"]);
  });

  it.each([
    { name: "all", from: 5, to: 8 },
    { name: "part", from: 7, to: 10 },
  ])(
    "leaves another setup's mark on $name of the excerpt",
    async ({ from, to }) => {
      const mark = editor.schema.marks.foreshadowSetup!.create({
        setupId: "other",
        foreshadowId: "f-2",
        baseVersion: 0,
      });
      editor.commands.setContent("<p>机の上に銀の鍵があった。</p>");
      editor.view.dispatch(editor.state.tr.addMark(from, to, mark));
      const before = editor.getJSON();

      expect(await adopt(before, 1)).toEqual([5, 8]);
      expect(editor.getJSON()).toEqual(before);
      await useGlobalHistoryStore.getState().undo();
      expect(editor.getJSON()).toEqual(before);
      expect(saveSceneContent).not.toHaveBeenCalled();
    },
  );

  it("is adopted even when the mark cannot be written", async () => {
    saveSceneContent.mockRejectedValueOnce(new Error("disk full"));
    expect(await adopt("<p>机の上に銀の鍵があった。</p>", 1)).toEqual([5, 8]);
    expect(marks()).toEqual([]);
    expect(useForeshadowStore.getState().proposeResults["f-1"]).toEqual([]);
    expect(useGlobalHistoryStore.getState().canUndo).toBe(true);
  });
});

describe("adopting a proposed setup in a closed scene", () => {
  let stored: string;

  const savedDoc = () => editor.schema.nodeFromJSON(JSON.parse(stored));
  const savedMarks = () =>
    deriveSceneBodySnapshot(savedDoc(), []).foreshadowSetups.map(
      ({ fromPos, toPos }) => [fromPos, toPos],
    );

  async function adoptClosed(sourceUri: string | null = null) {
    unsubscribe();
    editor.commands.setContent("<p>机の上に銀の鍵があった。</p>");
    stored = JSON.stringify(editor.getJSON());
    loadSceneFull.mockImplementation(async () => ({
      projectId: "p-1",
      version,
      content: stored,
      unplacedBeatsDoc: "[]",
    }));
    saveSceneContent.mockImplementation(async (_id, { content }) => {
      stored = content;
      return { contentVersion: ++version };
    });
    useSceneStore.setState({
      nodes: [{ id: "s-1", nodeType: "scene", sourceUri } as TreeNodeData],
    });
    useForeshadowStore.setState({
      items: [foreshadow(0)],
      proposeResults: { "f-1": [candidate(1)] },
      setupsByForeshadowId: {},
    });
    await useForeshadowStore.getState().adoptProposedSetup("f-1", 0);
    const row = createSetup.mock.calls.at(-1)?.[0];
    return [row?.fromPos, row?.toPos];
  }

  it("marks the excerpt in the stored body, and takes it off on undo", async () => {
    expect(await adoptClosed()).toEqual([5, 8]);
    expect(savedMarks()).toEqual([[5, 8]]);

    await useGlobalHistoryStore.getState().undo();
    expect(savedMarks()).toEqual([]);
    expect(savedDoc().textContent).toBe("机の上に銀の鍵があった。");
  });

  it("leaves the body of an external file alone", async () => {
    expect(await adoptClosed("file:///novel/one.md")).toEqual([1, 4]);
    expect(saveSceneContent).not.toHaveBeenCalled();
  });
});
