/**
 * 文書の排他の前後で、実 Chromium の入力（IME の変換中を含む）を確かめる。
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import type { Editor } from "@tiptap/core";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cdp, userEvent } from "vitest/browser";

import {
  _resetDocumentSaveCoordinatorForTests,
  acquireExclusiveDocumentMutationLease,
} from "@/features/editor/document/documentSaveCoordinator";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { createEditorProjectionGuardExtension } from "@/features/editor/editorProjectionGuard";
import { useLicenseEditableSync } from "./useLicenseEditableSync";

const key: DocumentKey = { kind: "tree", id: "scene-1", storage: "file" };
let editor: Editor | null = null;
let rerender: () => void = () => {};

/** EditorPane と同じく、描画の時の readOnly を入力のガードに渡す。 */
function Probe() {
  const readyRef = useRef(true);
  const programmaticRef = useRef(false);
  const writableRef = useRef(true);
  const [, setTick] = useState(0);
  rerender = () => setTick((n) => n + 1);
  const instance = useEditor({
    extensions: [
      StarterKit,
      createEditorProjectionGuardExtension(
        readyRef,
        programmaticRef,
        writableRef,
      ),
    ],
    content: "<p></p>",
  });
  editor = instance;
  writableRef.current = !useLicenseEditableSync(instance, false, key);
  return <EditorContent editor={instance} />;
}

// cdp() の型は playwright の型を引き込むと全体の型検査が変わるので、使う口だけ書く。
const devtools = () =>
  cdp() as unknown as {
    send(method: string, params: object): Promise<unknown>;
  };
const frame = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
const snapshot = () => ({
  text: editor!.getText(),
  dom: editor!.view.dom.textContent,
  cursor: editor!.state.selection.from,
});

async function open() {
  render(<Probe />);
  await waitFor(() => expect(editor?.view.dom.isConnected).toBe(true));
  await userEvent.click(editor!.view.dom);
  await userEvent.keyboard("ab");
  await frame();
}

afterEach(() => {
  cleanup();
  _resetDocumentSaveCoordinatorForTests();
  editor = null;
});

describe("文書の排他の前後の入力", () => {
  it("排他の間は打てず、排他の間に描き直された画面も、解けた後は打てる", async () => {
    await open();
    let lease!: ReturnType<typeof acquireExclusiveDocumentMutationLease>;
    act(() => {
      lease = acquireExclusiveDocumentMutationLease(key);
    });
    act(() => rerender());
    await userEvent.keyboard("X");
    await frame();
    expect(editor!.getText()).toBe("ab");

    act(() => lease.release());
    await frame();
    await userEvent.click(editor!.view.dom);
    await userEvent.keyboard("{End}c");
    await frame();
    expect(editor!.getText()).toBe("abc");
  });

  it.each([false, true])(
    "IME の変換中に排他が掛かって解けても、文字とカーソルが飛ばない（間の描き直し=%s）",
    async (rerenderInside) => {
      await open();
      await devtools().send("Input.imeSetComposition", {
        text: "にほん",
        selectionStart: 3,
        selectionEnd: 3,
      });
      await frame();
      const composing = snapshot();
      let lease!: ReturnType<typeof acquireExclusiveDocumentMutationLease>;
      act(() => {
        lease = acquireExclusiveDocumentMutationLease(key);
      });
      if (rerenderInside) act(() => rerender());
      await frame();
      const locked = snapshot();
      act(() => lease.release());
      await frame();
      const released = snapshot();
      // 解けた後に、IME の確定の形で入力する。
      await devtools().send("Input.insertText", { text: "日本" });
      await frame();
      const committed = snapshot();
      // 排他を掛けた時点で、変換中の文字はそのまま確定する。位置も動かない。
      expect(composing).toEqual({
        text: "abにほん",
        dom: "abにほん",
        cursor: 6,
      });
      expect(locked).toEqual(composing);
      expect(released).toEqual(composing);
      // 解けた後の入力は、その位置の後ろに入る。
      expect(committed).toEqual({
        text: "abにほん日本",
        dom: "abにほん日本",
        cursor: 8,
      });
    },
  );
});
