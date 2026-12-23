// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { expect, it } from "vitest";
import {
  isSummaryDocument,
  summaryDisplay,
  summaryDocFromPlain,
} from "@/../electron/shared/summaryDocument";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import {
  isEditableSummaryDraft,
  summaryDraftFromEditor,
  summaryDraftFromPlain,
  summaryDraftFromStored,
  summaryEditorDoc,
} from "./summaryDraft";

const paragraph = (...content: object[]) => ({ type: "paragraph", content });
const doc = (...content: object[]) => JSON.stringify({ content, type: "doc" });
const text = (text: string) => ({ text, type: "text" });
const mark = { attrs: { source: "ai" }, type: "authorship" };
const ai = (value: string) => ({ ...text(value), marks: [mark] });
const br = { type: "hardBreak" };
const plain = [
  "",
  "<甲>",
  "字\r\n\r末",
  "\n\n",
  "\ud800",
  "😊",
  '{"type":"doc"}',
  doc(paragraph(ai("字"))),
];
const valid = [
  null,
  undefined,
  ...plain,
  ...plain.map(summaryDocFromPlain),
  doc(),
  doc(paragraph()),
  doc(paragraph(br)),
  doc(paragraph(ai("甲"), ai(""), ai("乙"))),
  doc(paragraph(ai("甲\ud83d"), ai(""), ai("\ude0a乙"))),
  doc(paragraph(text("\ud83d"), text("\ude0a"))),
  doc(paragraph(ai("甲\r\n乙\n丙\r"), br, text("後"))),
  doc(paragraph(ai("甲\r"), text("\n乙"))),
  doc(paragraph(ai("甲\r")), paragraph(text("乙"))),
  doc(paragraph(text("\r"), text(""), br)),
  doc({
    type: "paragraph",
    attrs: {},
    marks: [],
    content: [
      { ...br, content: [] },
      { ...text("字"), marks: [], content: [] },
    ],
  }),
  doc(
    paragraph({
      ...text("字"),
      marks: [
        {
          type: "authorship",
          attrs: { manualOverride: true, source: "unknown" },
        },
      ],
    }),
  ),
];

it.each(valid)("表示・正規化の再適用・編集の往復で値を保つ（%#）", (stored) => {
  const draft = summaryDraftFromStored(stored);
  expect(summaryDisplay(draft)).toBe(
    summaryDisplay(stored).replace(/\p{Cs}/gu, "�"),
  );
  expect(summaryDraftFromStored(draft)).toBe(draft);
  expect(isEditableSummaryDraft(draft)).toBe(true);
  if (!isSummaryDocument(stored ?? ""))
    expect(draft).toBe(summaryDraftFromPlain(stored ?? ""));
  const editor = new Editor({
    extensions: [
      StarterKit,
      AuthorshipMark.extend({
        addAttributes() {
          return { ...this.parent?.(), summaryManual: { default: false } };
        },
      }),
    ],
  });
  try {
    editor.commands.setContent(summaryEditorDoc(draft), {
      errorOnInvalidContent: true,
    });
    expect(summaryDraftFromEditor(editor.getJSON())).toBe(draft);
  } finally {
    editor.destroy();
  }
});

it("同じ印をまとめ、文字内の改行と段落を区別する", () => {
  const attrs = {
    source: "ai",
    timestamp: null,
    model: null,
    chatMessageId: null,
    traceId: null,
    toolName: null,
    toolVersion: null,
    manualOverride: false,
    originalLength: null,
  };
  const marked = (s: string) => ({
    ...text(s),
    marks: [{ type: "authorship", attrs }],
  });
  const draft = summaryDraftFromStored(
    doc(paragraph(ai("甲"), ai("乙\r"), br, ai("丙\r")), paragraph()),
  );
  expect(JSON.parse(draft)).toEqual({
    type: "doc",
    content: [
      paragraph(marked("甲乙"), br, marked("丙")),
      { type: "paragraph" },
    ],
  });
});

it.each(plain)("平文の入力を文書として解釈しない（%#）", (s) => {
  const draft = summaryDraftFromPlain(s);
  expect(draft).toBe(
    s
      ? summaryDocFromPlain(s.replace(/\r\n?/g, "\n").replace(/\p{Cs}/gu, "�"))
      : "",
  );
  if (s.includes("\r")) expect(draft).not.toBe(summaryDocFromPlain(s));
  if (s) expect(isEditableSummaryDraft(s)).toBe(false);
});

it.each([
  doc(text("字")),
  doc(paragraph(ai("\ud83d"), text("\ude0a"))),
  ...["9007199254740990.5", "1.0", "1e0", "1e-400"].map((token) =>
    doc(paragraph(ai("字"))).replace(
      '"source":"ai"',
      `"source":"ai","originalLength":${token}`,
    ),
  ),
  doc(paragraph(paragraph())),
  doc({ ...paragraph(), attrs: { x: 1 } }),
  doc({ ...paragraph(), marks: [mark] }),
  doc({ ...paragraph(), content: null }),
  doc(paragraph({ ...text("字"), marks: {} })),
  doc(paragraph({ ...text("字"), marks: [mark, mark] })),
  doc(paragraph({ ...br, marks: [mark] })),
  doc(paragraph({ type: "image" })),
  doc(paragraph({ type: "text" })),
  doc(paragraph({ ...text("字"), content: [br] })),
  doc(paragraph({ ...text("字"), marks: [{ type: "bold" }] })),
  ...[
    null,
    [],
    {},
    { source: "user" },
    { source: "ai", unknown: null },
    { source: "ai", manualOverride: 1 },
    { source: "ai", traceId: 1 },
    { source: "ai", originalLength: 0.1 },
    { source: "ai", originalLength: 2 ** 53 },
  ].map((attrs) =>
    doc(paragraph({ ...text("字"), marks: [{ ...mark, attrs }] })),
  ),
])("対応外の構造は生値のまま読み取り専用にする（%#）", (raw) => {
  expect(isSummaryDocument(raw)).toBe(true);
  expect(summaryDraftFromStored(raw)).toBe(raw);
  expect(isEditableSummaryDraft(raw)).toBe(false);
});
