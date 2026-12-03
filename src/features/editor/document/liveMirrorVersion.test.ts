import { describe, expect, it } from "vitest";
import {
  createSenderVersionReader,
  isStaleLiveMirror,
} from "./liveMirrorVersion";
import { createEditorMutationGate } from "./mutationGate";
import type { LoadedEditorBinding } from "./types";

const binding = (id: string, loadedVersion: number): LoadedEditorBinding => ({
  kind: "tree",
  id,
  nodeType: "scene",
  storage: "database",
  loadedVersion,
});

function gateAt(id: string, version: number) {
  const gate = createEditorMutationGate();
  gate.commitLoad(binding(id, version));
  return gate;
}

describe("live mirror の版の判定", () => {
  it.each([
    ["hidden の Phase", "H"],
    ["項目のベース", null],
    ["未記録", undefined],
  ] as const)("「%s」の出所を lineage と一緒に運ぶ", (_label, source) => {
    const lineage = { pane: 2 };
    const reader = createSenderVersionReader(gateAt("a", 1), lineage, source);

    expect(reader.bodySourcePhaseId).toBe(source);
    expect(reader.lineage).toBe(lineage);
  });

  it("発行の後に送り手の保存が確定して版が進んだ写しは当てる", () => {
    const sender = gateAt("a", 0);
    const receiver = gateAt("a", 0);
    const reader = createSenderVersionReader(sender);
    sender.commitSave(sender.captureSave()!, binding("a", 1));
    receiver.advancePeerSave(binding("a", 1));

    expect(reader()).toBe(1);
    expect(isStaleLiveMirror(reader, receiver)).toBe(false);
  });

  it("送り手の版が古いままの写しは当てない", () => {
    const sender = gateAt("a", 0);
    const receiver = gateAt("a", 1);

    expect(isStaleLiveMirror(createSenderVersionReader(sender), receiver)).toBe(
      true,
    );
  });

  it("同じ版と新しい版の送り手の写しは当てる", () => {
    const receiver = gateAt("a", 1);
    for (const version of [1, 2]) {
      expect(
        isStaleLiveMirror(
          createSenderVersionReader(gateAt("a", version)),
          receiver,
        ),
      ).toBe(false);
    }
  });

  it("版を持たない送り手の写しは当てる", () => {
    expect(isStaleLiveMirror(undefined, gateAt("a", 3))).toBe(false);
    expect(isStaleLiveMirror(() => undefined, gateAt("a", 3))).toBe(false);
  });

  it("送り手が別の文書へ移った・読込み中なら、発行した時点の版で比べる", () => {
    const sender = gateAt("a", 1);
    const reader = createSenderVersionReader(sender);

    sender.beginLoad();
    expect(reader()).toBe(1);
    sender.commitLoad(binding("b", 9));
    expect(reader()).toBe(1);
    expect(isStaleLiveMirror(reader, gateAt("a", 2))).toBe(true);
    expect(isStaleLiveMirror(reader, gateAt("a", 1))).toBe(false);
  });
});
