// @vitest-environment happy-dom
import { Editor, getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySceneSidecars } from "@/features/editor/document/sceneSidecars";
import { getEditorExtensions } from "@/features/editor/extensions";
import { writePayoffBody } from "@/features/foreshadow/foreshadowSceneBody";
import { applyAnnotationsToEditor } from "@/features/post-effect/applyAnnotationsToEditor";
import type { PostEffectAnnotation } from "@/features/post-effect/types";

const h = vi.hoisted(() => ({ saveSceneContent: vi.fn() }));
vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/api")>()),
  saveSceneContent: h.saveSceneContent,
}));

const extensions = () => getEditorExtensions({ setMentionPopup: () => {} });
/** 本文の位置：𠮷 = 1〜3、野 = 3〜4、家 = 4〜5、😀 = 5〜7。 */
const body = {
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "𠮷野家😀" }] },
  ],
};
// 保存位置の端が字の途中にある形と、字を含む側へ広げた形。
const splitRanges = [
  ["終わりが字の途中", 1, 2, 1, 3],
  ["始まりが字の途中", 2, 4, 1, 4],
  ["両端が字の途中", 2, 6, 1, 7],
] as const;

const editors: Editor[] = [];
function openEditor() {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: extensions(),
    content: body,
  });
  editors.push(editor);
  return editor;
}
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  vi.clearAllMocks();
});

const PAYOFF = "foreshadowPayoff";
/** 組になっていないサロゲートは、JSON では \ud842 のような escape で出る。 */
const LONE = /\\ud[89a-f]/i;

function markedRange(doc: Editor["state"]["doc"], markName: string) {
  const at: number[] = [];
  doc.descendants((node, pos) => {
    if (node.marks.some((mark) => mark.type.name === markName))
      at.push(pos, pos + node.nodeSize);
  });
  return at.length > 0 ? [Math.min(...at), Math.max(...at)] : null;
}

describe("保存した位置から付ける印は、2 単位の字を割らない", () => {
  it.each(
    (["foreshadowSetup", "foreshadowPayoff"] as const).flatMap((markName) =>
      splitRanges.map((range) => [markName, ...range] as const),
    ),
  )(
    "場面を開く時の %s（%s）",
    (markName, _, from, to, expectedFrom, expectedTo) => {
      const editor = openEditor();
      applySceneSidecars(
        editor,
        "scene-1",
        {
          spans: [],
          foreshadowMarks: [
            {
              from,
              to,
              markName,
              attrs: {
                setupId: "setup-1",
                foreshadowId: "fs-1",
                baseVersion: 2,
              },
            },
          ],
          annotations: null,
          errors: [],
        },
        () => false,
      );

      expect(JSON.stringify(editor.getJSON())).not.toMatch(LONE);
      expect(markedRange(editor.state.doc, markName)).toEqual([
        expectedFrom,
        expectedTo,
      ]);
    },
  );

  /** 回収の取り消しが保存した本文。 */
  async function savedByUndo(from: number, to: number) {
    h.saveSceneContent.mockResolvedValue({ contentVersion: 2 });
    const schema = getSchema(extensions());
    const state = EditorState.create({ doc: schema.nodeFromJSON(body) });

    await writePayoffBody(
      {
        sceneId: "scene-1",
        version: 1,
        projectId: "project-1",
        unplacedBeatsDoc: "[]",
        isCurrent: () => true,
        state,
      } as unknown as Parameters<typeof writePayoffBody>[0],
      {
        id: "fs-1",
        version: 3,
        payoffSceneId: "scene-1",
        payoffFromPos: from,
        payoffToPos: to,
      } as unknown as Parameters<typeof writePayoffBody>[1],
    );

    expect(h.saveSceneContent).toHaveBeenCalledOnce();
    const json = h.saveSceneContent.mock.calls[0]![1].content as string;
    const doc = schema.nodeFromJSON(JSON.parse(json));
    return { json, text: doc.textContent, range: markedRange(doc, PAYOFF) };
  }

  it.each(splitRanges)(
    "伏線の回収の取り消しで付け直す印（%s）",
    async (_, from, to, expectedFrom, expectedTo) => {
      const saved = await savedByUndo(from, to);
      expect(saved.json).not.toMatch(LONE);
      expect(saved.range).toEqual([expectedFrom, expectedTo]);
    },
  );

  it.each([
    ["字の境目", 3, 4, [3, 4]],
    ["終わりが本文の外", 3, 99, [3, 7]],
    ["全部が本文の外", 90, 99, null],
    ["逆順", 4, 3, null],
    ["長さが無い", 3, 3, null],
  ] as const)(
    "伏線の回収の取り消しは、%sの位置でも本文をそのまま 1 回保存する",
    async (_, from, to, expected) => {
      const saved = await savedByUndo(from, to);
      expect(saved.text).toBe("𠮷野家😀");
      expect(saved.range).toEqual(expected);
    },
  );
});

describe("引用で場所を決める注釈の印は、2 単位の字を割らない", () => {
  const annotation = (over: Partial<PostEffectAnnotation>) =>
    ({
      id: "ann-1",
      sceneId: "scene-1",
      category: "typo",
      severity: "warning",
      status: "open",
      ...over,
    }) as PostEffectAnnotation;

  it.each([
    ["保存位置が字の途中で、引用は 1 か所", 2, 4, "𠮷野", [1, 4]],
    ["保存位置が字の途中で、引用が本文に無い", 2, 4, "吉野", null],
  ] as const)("%s", (_, rangeStart, rangeEnd, textSnapshot, expected) => {
    const editor = openEditor();
    applyAnnotationsToEditor(editor, [
      annotation({ rangeStart, rangeEnd, textSnapshot }),
    ]);

    expect(JSON.stringify(editor.getJSON())).not.toMatch(LONE);
    expect(markedRange(editor.state.doc, "peAnnotation")).toEqual(expected);
  });
});
