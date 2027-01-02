// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

vi.mock("@/db/client", () => ({ db: {} }));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

import { RubyNode } from "@/features/editor/RubyNode";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import { ForeshadowSetupMark } from "./marks/ForeshadowSetupMark";
import { ForeshadowPayoffMark } from "./marks/ForeshadowPayoffMark";
import { extractPayoffAnchors, extractSetupAnchors } from "./saveAnchors";

const schema = getSchema([
  StarterKit,
  RubyNode,
  ForeshadowSetupMark,
  ForeshadowPayoffMark,
]);
const setup = {
  type: "foreshadowSetup",
  attrs: { setupId: "key", foreshadowId: "fs-1", baseVersion: 3 },
};
const payoff = {
  type: "foreshadowPayoff",
  attrs: { foreshadowId: "fs-1", baseVersion: 3 },
};

/** 「古い」「《井戸》（ルビ）」「の底」。ルビは 1 つの要素（PM の大きさは 1）。 */
function rubyDoc(mark: typeof setup | typeof payoff, onRuby: boolean) {
  const marks = [mark];
  return schema.nodeFromJSON({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "古い" },
          {
            type: "ruby",
            attrs: { base: "井戸", annotation: "いど" },
            marks: onRuby ? marks : [],
          },
          { type: "text", text: "の底" },
        ],
      },
    ],
  });
}

describe("ルビと改行に付いた伏線の印", () => {
  it("ルビだけに付いた設置を、範囲として保存の対象に入れる（孤立にしない）", () => {
    const doc = rubyDoc(setup, true);

    expect(extractSetupAnchors("scene-1", doc)).toEqual([
      {
        id: "key",
        foreshadowId: "fs-1",
        baseVersion: 3,
        sceneId: "scene-1",
        fromPos: 3,
        toPos: 4,
      },
    ]);
  });

  it("ルビだけに付いた回収も、範囲として保存の対象に入れる", () => {
    const doc = rubyDoc(payoff, true);

    expect(extractPayoffAnchors("scene-1", doc)).toEqual([
      {
        foreshadowId: "fs-1",
        baseVersion: 3,
        sceneId: "scene-1",
        fromPos: 3,
        toPos: 4,
      },
    ]);
  });

  it("ルビの印は文字数（本文の字数）を変えない", () => {
    const plain = deriveSceneBodySnapshot(rubyDoc(setup, false), []);
    const marked = deriveSceneBodySnapshot(rubyDoc(setup, true), []);

    expect(marked.charCount).toBe(plain.charCount);
    expect(marked.foreshadowSetups).toEqual([
      { id: "key", foreshadowId: "fs-1", baseVersion: 3, fromPos: 3, toPos: 4 },
    ]);
  });

  it("改行だけに付いた設置も、範囲として数える（改行の大きさは 1）", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "銀" },
            { type: "hardBreak", marks: [setup] },
            { type: "text", text: "束" },
          ],
        },
      ],
    });

    const { foreshadowSetups } = deriveSceneBodySnapshot(doc, []);

    expect(
      foreshadowSetups.map(({ fromPos, toPos }) => [fromPos, toPos]),
    ).toEqual([[2, 3]]);
  });

  it("改行に印が続く時は、前後の文字と 1 つの範囲にする", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "銀", marks: [setup] },
            { type: "hardBreak", marks: [setup] },
            { type: "text", text: "束", marks: [setup] },
          ],
        },
      ],
    });

    const { foreshadowSetups } = deriveSceneBodySnapshot(doc, []);

    expect(
      foreshadowSetups.map(({ fromPos, toPos }) => [fromPos, toPos]),
    ).toEqual([[1, 4]]);
  });
});
