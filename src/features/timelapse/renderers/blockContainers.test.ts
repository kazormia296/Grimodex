// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { GeneratedProseBlockNode } from "@/features/editor/GeneratedProseBlockNode";
import { SceneBreakNode } from "@/features/editor/SceneBreakNode";
import { decodeReplaySnapshotPayload } from "../replayStart";
import { DEFAULT_THEME, renderDocToCanvas } from "./editorRenderer";

const schema = getSchema([
  StarterKit,
  AuthorshipMark,
  GeneratedProseBlockNode,
  SceneBreakNode,
]);

function draw(doc: ProseMirrorNode, vertical: boolean, focusPos?: number) {
  const texts: { text: string; x: number; y: number }[] = [];
  const rects: { w: number; h: number }[] = [];
  const ctx = {
    fillStyle: "",
    font: "",
    fillText: (text: string, x: number, y: number) =>
      texts.push({ text, x, y }),
    fillRect: (_x: number, _y: number, w: number, h: number) =>
      rects.push({ w, h }),
    measureText: (text: string) => ({ width: text.length * 8 }),
  };
  renderDocToCanvas(
    ctx as never,
    doc,
    600,
    400,
    { ...DEFAULT_THEME, vertical },
    focusPos,
  );
  const at = (text: string) => texts.find((op) => op.text === text);
  return { texts, rects, at };
}

const paragraph = (text: string) => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const docOf = (...content: object[]) =>
  schema.nodeFromJSON({ type: "doc", content });
const generated = (...content: object[]) => ({
  type: "generatedProseBlock",
  content,
});

describe.each([false, true])("塊を持つ枠と区切り (vertical=%s)", (vertical) => {
  // 次の塊は、横書きでは下、縦書きでは左へ進む。
  const advanced = (
    from: { x: number; y: number },
    to: { x: number; y: number },
  ) => (vertical ? to.x < from.x : to.y > from.y);

  it("生成した段落の枠の中の段落を、後の段落と重ねずに描く", () => {
    const { at } = draw(
      docOf(
        paragraph("甲"),
        generated(paragraph("乙"), paragraph("丙")),
        paragraph("丁"),
      ),
      vertical,
    );
    const [a, b, c, d] = ["甲", "乙", "丙", "丁"].map((text) => at(text)!);
    expect(advanced(a, b) && advanced(b, c) && advanced(c, d)).toBe(true);
  });

  it("画面より大きい枠の後半を打っていても、その段落が画面に入る", () => {
    const lines = Array.from({ length: 30 }, (_, i) => paragraph(`段${i}`));
    lines.push(paragraph("末"));
    const doc = docOf(generated(...lines), paragraph("後"));
    // 枠の中の最後の段落の位置（枠と段落の閉じの手前）。
    const focus = doc.child(0).nodeSize - 3;
    const { texts } = draw(doc, vertical, focus);
    const last = texts.find((op) => op.text === "末")!;
    expect(last.x > 0 && last.x < 600 && last.y > 0 && last.y < 400).toBe(true);
  });

  it("区切りの * * * を描き、場所を空ける", () => {
    const { at } = draw(
      docOf(paragraph("甲"), { type: "sceneBreak" }, paragraph("乙")),
      vertical,
    );
    expect(at("* * *")).toBeDefined();
    const plain = draw(docOf(paragraph("甲"), paragraph("乙")), vertical);
    expect(advanced(plain.at("乙")!, at("乙")!)).toBe(true);
  });

  it("区切り線を細い線で描く", () => {
    const { rects } = draw(
      docOf(paragraph("甲"), { type: "horizontalRule" }, paragraph("乙")),
      vertical,
    );
    expect(rects.some((rect) => (vertical ? rect.w : rect.h) === 1)).toBe(true);
  });

  it("生成した段落の枠で始まる旧い HTML の本文も、枠の中の文を描く", () => {
    const doc = decodeReplaySnapshotPayload(
      schema,
      '<div data-type="generated-prose-block"><p>乙</p></div><p>丙</p>',
    );
    const { at, texts } = draw(doc, vertical);
    expect(advanced(at("乙")!, at("丙")!)).toBe(true);
    expect(texts.map((op) => op.text).join("")).not.toContain("<");
  });
});
