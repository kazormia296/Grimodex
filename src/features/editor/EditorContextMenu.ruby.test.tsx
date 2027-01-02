// @vitest-environment happy-dom
import { useRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCodexStore } from "@/features/codex/codexStore";
import { getEditorExtensions } from "@/features/editor/extensions";

const prompt = vi.hoisted(() => vi.fn());
vi.mock("@/features/editor/useCodexReadingRegistrationPrompt", () => ({
  useCodexReadingRegistrationPrompt: () => prompt,
}));
// 座標から字を決める所は実ブラウザの配置が要るので、先頭の字を指したことにする。
vi.mock("@/features/editor/rubyRange", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/editor/rubyRange")>();
  return {
    ...actual,
    rubyTargetAtCoords: (
      view: { state: { doc: Parameters<typeof actual.rubyTargetAt>[0] } },
      _event: unknown,
      entries: Parameters<typeof actual.rubyTargetAt>[2],
    ) => actual.rubyTargetAt(view.state.doc, 1, entries),
  };
});

import { EditorContextMenu } from "./EditorContextMenu";

let editor: Editor;

function Menu() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} data-testid="container">
      <EditorContextMenu editor={editor} containerRef={ref} />
    </div>
  );
}

const open = (readings: string | null) => {
  useCodexStore.setState({
    completionTargets: [
      { id: "k", name: "霧島", type: "character", aliases: null, readings },
    ],
  } as never);
  render(<Menu />);
  fireEvent.contextMenu(screen.getByTestId("container"));
  return screen.queryByTestId("context-ruby-target");
};
const first = () => editor.state.doc.firstChild!.firstChild!;

describe("EditorContextMenu のルビを付ける／外す", () => {
  beforeEach(() => {
    prompt.mockClear();
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: "<p>霧島は来た。</p>",
    });
  });
  afterEach(() => {
    cleanup();
    editor.destroy();
  });

  it("読みの登録された名前は、選ばなくてもすぐ付き、外すと元に戻る", () => {
    const add = open('{"霧島":["きりしま"]}');
    expect(add).toHaveTextContent("「霧島」にルビを付ける（きりしま）");
    fireEvent.click(add!);
    expect(first().attrs).toMatchObject({ annotation: "きりしま" });
    expect(prompt).not.toHaveBeenCalled();

    fireEvent.contextMenu(screen.getByTestId("container"));
    const remove = screen.getByTestId("context-ruby-target");
    expect(remove).toHaveTextContent("「霧島」のルビを外す");
    fireEvent.click(remove);
    expect(first().text).toBe("霧島は来た。");
  });

  it("読みが無い名前は、ふりがなを打って付け、読みの登録を聞く", () => {
    fireEvent.click(open(null)!);
    const input = screen.getByLabelText("ふりがな");
    act(() => {
      fireEvent.change(input, { target: { value: "きりしま" } });
    });
    fireEvent.submit(input.closest("form")!);
    expect(first().attrs).toMatchObject({
      base: "霧島",
      annotation: "きりしま",
    });
    expect(prompt).toHaveBeenCalledWith("霧島", "きりしま");
  });

  it("名前でもルビでもない所では出さない", () => {
    editor.commands.setContent("<p>朝が来た。</p>");
    expect(open(null)).toBeNull();
  });
});
