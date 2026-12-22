// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db/client", () => ({ db: {} }));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

import { applyPeerDocument } from "@/features/editor/document/applyPeerDocument";
import { dispatchForeshadowRefresh } from "@/features/editor/pendingForeshadowRefresh";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import type { ForeshadowRow } from "../types";
import { ForeshadowPayoffMark } from "./ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "./ForeshadowSetupMark";

type Kind = "setup" | "payoff";

const F = "f1";
const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function mark(editor: Editor, kind: Kind, id: string, version: number) {
  return kind === "setup"
    ? editor.schema.marks.foreshadowSetup!.create({
        setupId: id,
        foreshadowId: F,
        baseVersion: version,
      })
    : editor.schema.marks.foreshadowPayoff!.create({
        foreshadowId: F,
        baseVersion: version,
      });
}

/** 「一行目。」に設置 s0、「二行目。」に対象の印。読み込みと同じく履歴に入れない。 */
function open(kind: Kind) {
  const editor = new Editor({
    extensions: [StarterKit, ForeshadowSetupMark, ForeshadowPayoffMark],
    content: "<p>一行目。二行目。三行目。</p>",
  });
  editors.push(editor);
  editor.view.dispatch(
    editor.state.tr
      .addMark(1, 5, mark(editor, "setup", "s0", 0))
      .addMark(5, 9, mark(editor, kind, "s1", 0))
      .setMeta("addToHistory", false),
  );
  return editor;
}

/** 本文と、版を除いた印の範囲。 */
function view(editor: Editor) {
  const parts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText) return;
    const names = node.marks
      .map((m) => `${m.type.name}:${String(m.attrs.setupId ?? "")}`)
      .sort()
      .join("+");
    parts.push(`${node.text}|${names}`);
  });
  // 版だけが違う隣り合う断片は、1 つとして比べる。
  return parts.reduce<string[]>((merged, part) => {
    const [text, names] = part.split("|") as [string, string];
    const last = merged.at(-1)?.split("|") as [string, string] | undefined;
    if (last && last[1] === names) {
      merged[merged.length - 1] = `${last[0]}${text}|${names}`;
    } else merged.push(part);
    return merged;
  }, []);
}

/** 本体の保存の照合（scene_body.rs と foreshadow.rs）と、保存後の版の取込み。 */
function createStore() {
  let current = 0;
  return {
    bumpElsewhere: () => {
      current += 1;
    },
    save(editor: Editor) {
      const snapshot = deriveSceneBodySnapshot(editor.state.doc, []);
      // payoff は伏線ごとに最後の範囲が勝つ。範囲が割れると狭く保存される。
      expect(snapshot.foreshadowPayoffs.length).toBeLessThanOrEqual(1);
      const entries = [
        ...snapshot.foreshadowSetups,
        ...snapshot.foreshadowPayoffs,
      ];
      // 印が無くても、本文が空なら本体は設置を迷子にして版を進める。
      if (entries.length === 0 && editor.state.doc.content.size > 2) return;
      for (const entry of entries) {
        if (
          entry.baseVersion !== snapshot.foreshadowBaseVersions[F] ||
          entry.baseVersion !== current
        ) {
          throw new Error("FORESHADOW_VERSION_MISMATCH");
        }
      }
      current += 1;
      dispatchForeshadowRefresh(editor, [
        { id: F, version: current } as ForeshadowRow,
      ]);
    },
  };
}

const operations: Record<string, (editor: Editor, kind: Kind) => void> = {
  印より前に打つ: (editor) => {
    editor.view.dispatch(editor.state.tr.insertText("序。", 1));
  },
  印の中を消す: (editor) => {
    editor.view.dispatch(editor.state.tr.delete(6, 7));
  },
  印の文ごと消す: (editor) => {
    editor.view.dispatch(editor.state.tr.delete(5, 9));
  },
  印を付ける: (editor, kind) => {
    // 回収は 1 伏線に 1 範囲なので、設置の場面では別の設置、回収の場面では付け直し。
    const tr = editor.state.tr;
    if (kind === "payoff")
      tr.removeMark(5, 9, editor.schema.marks.foreshadowPayoff!);
    editor.view.dispatch(
      tr.addMark(9, 13, mark(editor, kind, "s2", versionOf(editor))),
    );
  },
  印を外す: (editor, kind) => {
    const type =
      kind === "setup"
        ? editor.schema.marks.foreshadowSetup!
        : editor.schema.marks.foreshadowPayoff!;
    editor.view.dispatch(editor.state.tr.removeMark(5, 9, type));
  },
};

/** 画面の印が持つ今の版（製品の「付ける」は一覧の版を使う）。 */
function versionOf(editor: Editor): number {
  let version = 0;
  editor.state.doc.descendants((node) => {
    for (const m of node.marks) {
      if (m.attrs.foreshadowId === F)
        version = Math.max(version, m.attrs.baseVersion as number);
    }
  });
  return version;
}

describe.each(["setup", "payoff"] as const)(
  "伏線の印の取り消し（%s）",
  (kind) => {
    it.each(Object.keys(operations))(
      "%s → 保存 → 取り消し → 保存 → やり直し → 保存",
      (name) => {
        const editor = open(kind);
        const store = createStore();
        store.save(editor);
        const before = view(editor);
        operations[name]!(editor, kind);
        const after = view(editor);
        expect(after).not.toEqual(before);
        store.save(editor);

        expect(editor.commands.undo()).toBe(true);
        expect(view(editor)).toEqual(before);
        store.save(editor);

        expect(editor.commands.redo()).toBe(true);
        expect(view(editor)).toEqual(after);
        store.save(editor);
      },
    );

    it("本文を全部消して保存した後の取り消しも、保存が拒まれない", () => {
      const editor = open(kind);
      const store = createStore();
      store.save(editor);
      const before = view(editor);
      editor.view.dispatch(
        editor.state.tr.delete(1, editor.state.doc.content.size - 1),
      );
      store.save(editor);

      editor.commands.undo();
      expect(view(editor)).toEqual(before);
      store.save(editor);
    });

    it("分割の相手の本文は、版を付け替えずに受けたまま当てる", () => {
      const editor = open(kind);
      const sent = editor.getJSON();
      const store = createStore();
      store.save(editor);

      // 写しは履歴を空にする。取り消しではないので、受けた版のまま。
      applyPeerDocument(editor, sent, { resetUndo: true, asSent: true });
      expect(editor.getJSON()).toEqual(sent);
    });

    it("別の画面が進めた版は上書きせず、保存の照合で止まる", () => {
      const editor = open(kind);
      const store = createStore();
      store.save(editor);
      editor.view.dispatch(editor.state.tr.delete(6, 7));
      store.save(editor);
      store.bumpElsewhere();
      editor.commands.undo();
      expect(() => store.save(editor)).toThrow("FORESHADOW_VERSION_MISMATCH");
    });
  },
);
