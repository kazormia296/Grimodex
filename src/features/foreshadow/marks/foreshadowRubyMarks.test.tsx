// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

vi.mock("@/db/client", () => ({ db: {} }));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));
vi.mock("../foreshadowStore", () => ({
  useForeshadowStore: { getState: () => ({ items: [] }) },
}));

import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { RubyNode } from "@/features/editor/RubyNode";
import { ForeshadowMarkHoverPopover } from "../ForeshadowMarkHoverPopover";
import {
  refreshForeshadowPayoffMarkVersions,
  unsetForeshadowPayoffMarksByForeshadowIds,
} from "../saveAnchors";
import type { ForeshadowRow } from "../types";
import { ForeshadowPayoffMark } from "./ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "./ForeshadowSetupMark";
import { stripForeshadowMarks } from "./foreshadowPasteRule";

const setup = (setupId: string, foreshadowId: string) => ({
  type: "foreshadowSetup",
  attrs: { setupId, foreshadowId, baseVersion: 0 },
});
const payoff = (foreshadowId: string) => ({
  type: "foreshadowPayoff",
  attrs: { foreshadowId, baseVersion: 0 },
});

type MarkJson = ReturnType<typeof setup> | ReturnType<typeof payoff>;

const editors: Editor[] = [];
beforeEach(() => {
  useCursorSettingsStore.setState({ showForeshadowMarks: true });
});
afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
});

/** 「古い＋ルビ＋の底」の 3 つに同じ印を付け、後ろに別の印の文を置く。 */
function open(mark: MarkJson, other: MarkJson) {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit,
      RubyNode,
      ForeshadowSetupMark,
      ForeshadowPayoffMark,
      AuthorshipMark,
    ],
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "古い", marks: [mark] },
            {
              type: "ruby",
              attrs: { base: "井戸", annotation: "いど" },
              marks: [mark],
            },
            { type: "text", text: "の底", marks: [mark] },
            { type: "text", text: "別の文", marks: [other] },
          ],
        },
      ],
    },
  });
  editors.push(editor);
  return editor;
}

/** 行の中の要素ごとの、伏線の印の「伏線の id:版」。 */
function marksOf(editor: Editor) {
  const result: string[] = [];
  editor.state.doc.descendants((node) => {
    if (!node.isInline) return;
    const names = node.marks
      .filter((mark) => mark.type.name.startsWith("foreshadow"))
      .map((mark) => `${mark.attrs.foreshadowId}:${mark.attrs.baseVersion}`);
    result.push(`${node.isText ? node.text : "ルビ"}=${names.join("+")}`);
  });
  return result;
}

const refresh = (editor: Editor, id: string, version: number) =>
  refreshForeshadowPayoffMarkVersions(
    (apply) => {
      const tr = editor.state.tr;
      apply(tr);
      editor.view.dispatch(tr);
    },
    [{ id, version } as ForeshadowRow],
  );

describe("ルビに付いた伏線の印", () => {
  it.each([
    ["設置", setup("s1", "f1"), setup("s2", "f2")],
    ["回収", payoff("f1"), payoff("f2")],
  ])("%sの版を、文字と同じ版に上げる", (_kind, mark, other) => {
    const editor = open(mark, other);

    refresh(editor, "f1", 3);

    expect(marksOf(editor)).toEqual([
      "古い=f1:3",
      "ルビ=f1:3",
      "の底=f1:3",
      "別の文=f2:0",
    ]);
  });

  it("取り消しで戻った印も、受け取り済みの版へ上げる", () => {
    const editor = open(setup("s1", "f1"), setup("s2", "f2"));
    editor.view.dispatch(editor.state.tr.delete(3, 4));
    refresh(editor, "f1", 3);

    editor.commands.undo();

    expect(marksOf(editor)).toEqual([
      "古い=f1:3",
      "ルビ=f1:3",
      "の底=f1:3",
      "別の文=f2:0",
    ]);
  });

  it("回収を外すと、ルビの印も外れる", () => {
    const editor = open(payoff("f1"), payoff("f2"));

    unsetForeshadowPayoffMarksByForeshadowIds(
      (apply) => {
        const tr = editor.state.tr;
        apply(tr);
        editor.view.dispatch(tr);
      },
      ["f1"],
    );

    expect(marksOf(editor)).toEqual(["古い=", "ルビ=", "の底=", "別の文=f2:0"]);
  });

  it("貼り付ける時は、ルビの伏線の印だけを落とし、著者の印は残す", () => {
    const editor = open(setup("s1", "f1"), payoff("f2"));
    editor.view.dispatch(
      editor.state.tr.addMark(
        1,
        6,
        editor.schema.marks.authorship!.create({ source: "ai" }),
      ),
    );

    const pasted = stripForeshadowMarks(editor.state.doc.content);

    const names: string[][] = [];
    pasted.descendants((node) => {
      if (node.isInline) names.push(node.marks.map((mark) => mark.type.name));
    });
    expect(names).toEqual([["authorship"], ["authorship"], ["authorship"], []]);
    expect(pasted.firstChild!.child(1).attrs).toMatchObject({
      base: "井戸",
      annotation: "いど",
    });
  });

  it.each([
    ["設置", setup("s1", "f1"), setup("s2", "f1"), "[data-foreshadow-setup]"],
    ["回収", payoff("f1"), payoff("f2"), "[data-foreshadow-payoff]"],
  ])(
    "「マークを外す」で、%sのルビの印も外れる",
    (_k, mark, other, selector) => {
      const editor = open(mark, other);
      const container = editor.view.dom as HTMLElement;
      render(
        <ForeshadowMarkHoverPopover
          editor={editor as never}
          containerRef={{ current: container }}
        />,
      );
      fireEvent.mouseOver(container.querySelector(selector)!);

      fireEvent.click(screen.getByText("マークを外す"));

      expect(marksOf(editor)).toEqual([
        "古い=",
        "ルビ=",
        "の底=",
        `別の文=${other.attrs.foreshadowId}:0`,
      ]);
    },
  );
});
