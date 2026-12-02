// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DocumentKey } from "./document/documentKey";
import { useDocumentTargetKey } from "./useDocumentTargetKey";

const codexKey = (id: string, phaseId: string | null = null): DocumentKey => ({
  kind: "codex",
  id,
  phaseId,
});

interface Props {
  isEntryMode: boolean;
  activeLoadedDocumentKey: DocumentKey | null;
  nodeId: string;
  isFileBacked: boolean;
}

const base: Props = {
  isEntryMode: true,
  activeLoadedDocumentKey: codexKey("a"),
  nodeId: "a",
  isFileBacked: false,
};

function render(initial: Props) {
  return renderHook((props: Props) => useDocumentTargetKey(props), {
    initialProps: initial,
  });
}

describe("useDocumentTargetKey", () => {
  it("項目モード：読込み済みの key を返す", () => {
    const loaded = codexKey("a");
    const { result } = render({ ...base, activeLoadedDocumentKey: loaded });
    expect(result.current).toBe(loaded);
  });

  it("項目モード：再読込で key が外れても、同じ nodeId の間は直前の key を保つ", () => {
    const loaded = codexKey("a");
    const { result, rerender } = render({
      ...base,
      activeLoadedDocumentKey: loaded,
    });
    rerender({ ...base, activeLoadedDocumentKey: null });
    // reloadNonce の読み先が往復しない（1 → 0 → 1 で再読込が止まらなくなる）。
    expect(result.current).toBe(loaded);
    // 読み直した key に切り替わる（Phase が変わった時も追随する）。
    const phase = codexKey("a", "p1");
    rerender({ ...base, activeLoadedDocumentKey: phase });
    expect(result.current).toBe(phase);
  });

  it("項目モード：別の nodeId へ移ったら、前の項目の key を持ち越さない", () => {
    const { result, rerender } = render({
      ...base,
      activeLoadedDocumentKey: codexKey("a"),
    });
    rerender({ ...base, activeLoadedDocumentKey: null, nodeId: "b" });
    expect(result.current).toBeNull();
    // 移った先の key が読み込まれたら、それを返す。
    const next = codexKey("b");
    rerender({ ...base, activeLoadedDocumentKey: next, nodeId: "b" });
    expect(result.current).toBe(next);
    // その後に外れても、保つのは移った先の key だけ。
    rerender({ ...base, activeLoadedDocumentKey: null, nodeId: "b" });
    expect(result.current).toBe(next);
  });

  it("項目モード：一度も読み込んでいなければ null", () => {
    const { result } = render({ ...base, activeLoadedDocumentKey: null });
    expect(result.current).toBeNull();
  });

  it("tree モード：読込みの状態に依らず、nodeId の tree key を返す", () => {
    const { result, rerender } = render({
      isEntryMode: false,
      activeLoadedDocumentKey: null,
      nodeId: "scene-1",
      isFileBacked: false,
    });
    const first = result.current;
    expect(first).toEqual({
      kind: "tree",
      id: "scene-1",
      storage: "database",
    });
    rerender({
      isEntryMode: false,
      activeLoadedDocumentKey: codexKey("scene-1"),
      nodeId: "scene-1",
      isFileBacked: false,
    });
    // 読込み済み key が変わっても、tree の key の内容は変わらない（比較は文字列の key で行う）。
    expect(result.current).toEqual(first);
  });

  it("tree モード：ファイルに載った場面は storage が file", () => {
    const { result } = render({
      isEntryMode: false,
      activeLoadedDocumentKey: null,
      nodeId: "scene-2",
      isFileBacked: true,
    });
    expect(result.current).toEqual({
      kind: "tree",
      id: "scene-2",
      storage: "file",
    });
  });
});
