// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { loadLatestProposedProse } from "@/features/agent-writes/prose";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import { registerEditorDocument } from "./editorDocumentRegistry";
import { useAgentProseStaging } from "./useAgentProseStaging";

vi.mock("@/features/agent-writes/prose", () => ({
  loadLatestProposedProse: vi.fn(async () => null),
}));

const diff = {
  showProvidedText: vi.fn(),
  accept: vi.fn(),
  rejectOrAbort: vi.fn(),
  getActiveStagingId: () => null,
};
const state = useProseStagingStore.getState;
const x = { sceneId: "x", stagingId: "p", text: "x", mode: "insert" } as const;

it("最終 DB 照合中に別場面が消費されても、元の未表示の行を読み込む", async () => {
  const view = renderHook(() => useAgentProseStaging(null, "x", diff));
  let release!: () => void;
  const read = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(loadLatestProposedProse)
    .mockResolvedValueOnce(x)
    .mockImplementationOnce(async () => {
      await read;
      return x;
    });
  try {
    const calls = vi.mocked(loadLatestProposedProse).mock.calls.length;
    await act(async () => state().requestResurface("x"));
    expect(loadLatestProposedProse).toHaveBeenCalledTimes(calls + 2);
    await act(async () => {
      state().enqueue({ ...x, sceneId: "y", stagingId: "q" });
      state().clear();
      release();
    });
    expect(state().pending).toEqual(x);
  } finally {
    view.unmount();
    state().clear();
  }
});

it("初回の即時表示の同期例外でも transaction 購読が残らない", async () => {
  const editor = new Editor({ extensions: [StarterKit], content: "<p>a</p>" });
  const unregister = registerEditorDocument(editor, () =>
    encodeDocumentKey(documentKeyForEditor("scene", "x")),
  );
  useTreeStore.setState({ nodes: [makeNodeData({ id: "x" })] });
  const on = vi.spyOn(editor, "on");
  const off = vi.spyOn(editor, "off");
  const showProvidedText = vi.fn(() => {
    throw new Error("bad range");
  });
  state().enqueue({ ...x, mode: "replace", replaceFrom: 1, replaceTo: 99 });
  try {
    expect(() =>
      renderHook(() =>
        useAgentProseStaging(editor, "x", { ...diff, showProvidedText }),
      ),
    ).toThrow("bad range");
    for (const [event, callback] of on.mock.calls) {
      if (event === "transaction")
        expect(off).toHaveBeenCalledWith(event, callback);
    }
    editor.commands.insertContent("z");
    await act(async () => {});
    expect(showProvidedText).toHaveBeenCalledOnce();
  } finally {
    state().clear();
    unregister();
    editor.destroy();
  }
});
