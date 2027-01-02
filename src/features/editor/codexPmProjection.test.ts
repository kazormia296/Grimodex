// @vitest-environment happy-dom
import { createElement } from "react";
import { act, render } from "@testing-library/react";
import type { Editor, JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it, vi } from "vitest";
import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import cases from "../../../src-tauri/crates/grimodex-core/tests/fixtures/codex_pm_projection.json";
import splitEmojiRaw from "../../../src-tauri/crates/grimodex-core/tests/fixtures/codex_pm_split_emoji.json?raw";
import {
  centralSchema,
  readCheckedStoredBody,
} from "./document/readStoredBody";
import {
  defaultEditorDocumentServices,
  saveEditorDocument,
  type EditorDocumentServices,
} from "./document/saveEditorDocument";

type Case = (typeof cases)[keyof typeof cases];

// 各例には、同じ印で結合される隣接 text がない。schema の既定値の補完と
// mark の整列は許すが、元の属性（特に文字列 ID）の読み捨ては許さない。
function checkRead(raw: JSONContent, node: PMNode) {
  const { marks = [], content = [], ...fields } = raw;
  expect(node.toJSON()).toMatchObject(fields);
  expect(node.marks).toHaveLength(marks.length);
  for (const mark of marks) {
    expect(
      node.marks.find((m) => m.type.name === mark.type)?.toJSON(),
    ).toMatchObject(mark);
  }
  expect(node.childCount).toBe(content.length);
  content.forEach((child, i) => checkRead(child, node.child(i)));
}

// Rust の候補を作り直さず、元の各文字と PM 位置で照合する。atom は旧座標を進めない。
function checkProjection(before: PMNode, after: PMNode, c: Case) {
  before.check();
  after.check();
  checkRead(c.input, before);
  checkRead(c.candidate, after);
  const stripped = new Transform(after);
  const counts = c.rows.map(() => ({ marked: 0, excluded: 0 }));
  let offset = 0;
  before.descendants((node, pos) => {
    if (!node.isText) return;
    for (const ch of node.text!) {
      const i = c.rows.findIndex((r) => r.from <= offset && offset < r.to);
      const type = before.type.schema.marks.authorship;
      if (i >= 0) {
        if (type.isInSet(node.marks)) counts[i].marked += ch.length;
        else if (node.marks.some((m) => m.type.name === "code"))
          counts[i].excluded += ch.length;
        else if (["New", "FillUnmarked"].includes(c.outcomes[i])) {
          const { from: _from, to: _to, ...attrs } = c.rows[i];
          const added = type.create(attrs);
          expect(added.isInSet(after.nodeAt(pos)!.marks)).toBeTruthy();
          stripped.removeMark(pos, pos + ch.length, added);
        }
      }
      pos += ch.length;
      offset += ch.length;
    }
  });
  expect(
    counts.map(({ marked, excluded }, i) =>
      excluded
        ? "Excluded"
        : !marked
          ? "New"
          : marked === c.rows[i].to - c.rows[i].from
            ? "FullyCovered"
            : "FillUnmarked",
    ),
  ).toEqual(c.outcomes);
  // 隣接 text の結合以外は構造・既存 mark・attrs・両隣を丸ごと比較。
  expect(stripped.doc.toJSON()).toEqual(before.toJSON());
}

function centralRead(raw: string) {
  const read = readCheckedStoredBody(raw);
  if (!read.readable || !read.content) throw new Error("中央で読めない");
  const doc = centralSchema().nodeFromJSON(read.content);
  doc.check();
  return doc;
}

async function centralSave(doc: PMNode, phaseId: string | null) {
  const base = vi
    .fn<EditorDocumentServices["updateCodexText"]>()
    .mockResolvedValue({ persisted: true, version: 2 });
  const phase = vi
    .fn<EditorDocumentServices["updateCodexPhase"]>()
    .mockResolvedValue({
      id: "f",
      entryId: "e",
      version: 2,
      label: "",
      anchorNodeId: null,
      contentOverride: null,
      contextModeOverride: null,
      summaryOverride: null,
      createdAt: "",
      updatedAt: "",
    });
  await saveEditorDocument(
    { kind: "codex", id: "e", phaseId, loadedVersion: 1 },
    doc,
    {
      ...defaultEditorDocumentServices,
      updateCodexText: base,
      updateCodexPhase: phase,
    },
  );
  expect([base.mock.calls.length, phase.mock.calls.length]).toEqual(
    phaseId ? [0, 1] : [1, 0],
  );
  return phaseId
    ? phase.mock.calls[0][1].contentOverride
    : base.mock.calls[0][1].content;
}

function openDetail(raw: string, basic: boolean) {
  const saved = vi.fn<(raw: string) => void>();
  const view = render(
    createElement(CodexContentEditor, {
      basic,
      content: raw,
      onContentChange: saved,
    }),
  );
  const editor = view.container.querySelector<HTMLElement & { editor: Editor }>(
    ".ProseMirror",
  )!.editor;
  return { editor, saved, unmount: view.unmount };
}

describe("Codex の合成投影候補", () => {
  it("両言語で使う必須ケースが揃っている", () => {
    expect(Object.keys(cases).sort()).toEqual([
      "after-rule",
      "basic",
      "blocks",
      "body",
    ]);
  });

  it("64重の引用は basic のスキーマで読み直しても本文と構造を保つ", () => {
    let block: JSONContent = {
      type: "paragraph",
      content: [{ type: "text", text: "AB" }],
    };
    for (let i = 0; i < 64; i++) {
      block = { type: "blockquote", content: [block] };
    }
    const input = { type: "doc", content: [block] };
    const { editor, unmount } = openDetail("", true);
    try {
      const doc = editor.schema.nodeFromJSON(input);
      doc.check();
      const reopened = editor.schema.nodeFromJSON(
        JSON.parse(JSON.stringify(doc.toJSON())),
      );
      reopened.check();
      expect(reopened.toJSON()).toEqual(input);
    } finally {
      unmount();
    }
  });

  it("basic で絵文字の前半だけを太字にしても、両方の text と印が保存・再読込できる", () => {
    const { editor, saved, unmount } = openDetail("😀", true);
    const raw = splitEmojiRaw.trimEnd();
    try {
      act(() =>
        editor.view.dispatch(
          editor.state.tr.addMark(1, 2, editor.schema.marks.bold.create()),
        ),
      );
      editor.state.doc.check();
      expect(saved.mock.lastCall![0]).toBe(raw);
    } finally {
      unmount();
    }
    const reopened = openDetail(raw, true);
    try {
      reopened.editor.state.doc.check();
      expect(reopened.editor.state.doc.textContent).toBe("😀");
      expect(JSON.stringify(reopened.editor.getJSON())).toBe(raw);
    } finally {
      reopened.unmount();
    }
  });

  it.each([null, "f"])(
    "中央の本体・Phase でも分割した絵文字を保存できる (phase=%s)",
    async (phaseId) => {
      const doc = centralRead(splitEmojiRaw);
      const raw = await centralSave(doc, phaseId);
      const reopened = centralRead(raw);
      expect(reopened.eq(doc)).toBe(true);
      expect(reopened.firstChild!.toJSON().content).toEqual(
        JSON.parse(splitEmojiRaw).content[0].content,
      );
    },
  );

  it("JS が読める綴りと保存で出る綴りを区別する", () => {
    expect(
      JSON.stringify(JSON.parse(String.raw`{"\ud800":1,"\uD800":2}`)),
    ).toBe(String.raw`{"\ud800":2}`);
    expect(JSON.stringify([JSON.parse("1e400"), -0, undefined])).toBe(
      "[null,0,null]",
    );
    expect(JSON.stringify({ a: undefined })).toBe("{}");
    expect(() => JSON.stringify(1n)).toThrow(TypeError);
    for (const raw of ["\ufeff{}", "{}\u00a0", "[1,]", '"\n"']) {
      expect(() => JSON.parse(raw)).toThrow(SyntaxError);
    }
  });

  it("basic の本文と既存印の属性が JS の保存表現で往復する", () => {
    const { editor, unmount } = openDetail("", true);
    try {
      const { schema } = editor;
      const text =
        "\\ud800\u0000\u001f\t\r\n\u2028\u2029\ufeff" + "x".repeat(65536);
      for (const n of [
        -0,
        1.25,
        Number.MAX_SAFE_INTEGER,
        2 ** 53,
        1e20,
        Number.MIN_VALUE,
        Number.MAX_VALUE,
        Infinity,
      ]) {
        const mark = schema.marks.authorship.create({
          source: "human",
          traceId: "\udfff",
          originalLength: n,
        });
        const doc = schema.node(
          "doc",
          null,
          schema.node("paragraph", null, schema.text(text, [mark])),
        );
        doc.check();
        const raw = JSON.stringify(doc.toJSON());
        const loaded = schema.nodeFromJSON(JSON.parse(` \t${raw}\r\n`));
        loaded.check();
        expect(loaded.textContent).toBe(text);
        const attrs = loaded.firstChild!.firstChild!.marks[0].attrs;
        expect(attrs.traceId).toBe("\udfff");
        expect(attrs.originalLength).toBe(
          n === Infinity ? null : n === 0 ? 0 : n,
        );
        expect(JSON.stringify(loaded.toJSON())).toBe(raw);
      }
    } finally {
      unmount();
    }
  });

  it.each([
    ["body", null],
    ["body", "f"],
    ["blocks", null],
    ["blocks", "f"],
    ["after-rule", null],
    ["after-rule", "f"],
  ] as const)(
    "中央: %s の JSON を再読込・再保存する (phase=%s)",
    async (id, phaseId) => {
      const c = cases[id];
      const original = centralRead(JSON.stringify(c.input));
      const candidate = centralRead(JSON.stringify(c.candidate));
      let before = original,
        after = candidate;
      for (let i = 0; i < 2; i++) {
        before = centralRead(await centralSave(before, phaseId));
        after = centralRead(await centralSave(after, phaseId));
        expect(before.eq(original)).toBe(true);
        expect(after.eq(candidate)).toBe(true);
        checkProjection(before, after, c);
      }
    },
  );

  it.each([
    ["basic", "basic"],
    ["body", "body"],
    ["basic", "blocks"],
    ["body", "blocks"],
    ["basic", "after-rule"],
    ["body", "after-rule"],
  ] as const)(
    "詳細欄 %s: %s の入力と候補に対する人の編集と履歴を JSON に保存して開き直す",
    (field, id) => {
      const basic = field === "basic";
      const c = cases[id];
      for (const initial of [c.input, c.candidate]) {
        const raw = JSON.stringify(initial);
        const { editor, saved, unmount } = openDetail(raw, basic);
        let undoRaw: string, redoRaw: string;
        try {
          const schema = editor.schema;
          const original = schema.nodeFromJSON(initial);
          checkProjection(
            schema.nodeFromJSON(c.input),
            schema.nodeFromJSON(c.candidate),
            c,
          );
          expect(editor.state.doc.eq(original)).toBe(true);
          const pos = basic ? 6 : 4;
          const human = schema.text(
            "12345",
            schema.marks.authorship.removeFromSet(
              original.resolve(pos).marks(),
            ),
          );
          const edited = new Transform(original).replaceWith(
            pos,
            pos,
            human,
          ).doc;
          act(() =>
            editor.view.dispatch(editor.state.tr.insertText("12345", pos)),
          );
          expect(editor.getJSON()).toEqual(edited.toJSON());
          act(() => {
            expect(editor.commands.undo()).toBe(true);
          });
          undoRaw = saved.mock.lastCall![0];
          expect(JSON.parse(undoRaw)).toEqual(original.toJSON());
          act(() => {
            expect(editor.commands.redo()).toBe(true);
          });
          redoRaw = saved.mock.lastCall![0];
          expect(JSON.parse(redoRaw)).toEqual(edited.toJSON());
        } finally {
          unmount();
        }
        for (const snapshot of [undoRaw, redoRaw]) {
          const reopened = openDetail(snapshot, basic);
          try {
            const { editor, saved } = reopened;
            editor.state.doc.check();
            expect(editor.getJSON()).toEqual(JSON.parse(snapshot));
            act(() => editor.view.dispatch(editor.state.tr.insertText("Q", 1)));
            act(() => {
              expect(editor.commands.undo()).toBe(true);
            });
            expect(JSON.parse(saved.mock.lastCall![0])).toEqual(
              JSON.parse(snapshot),
            );
          } finally {
            reopened.unmount();
          }
        }
      }
    },
  );
});
