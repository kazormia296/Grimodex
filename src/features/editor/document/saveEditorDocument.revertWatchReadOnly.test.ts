// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { proseRevertWatch } from "../inlineAi/proseRevertWatch";
import {
  defaultEditorDocumentServices,
  saveEditorDocument,
  type EditorDocumentServices,
} from "./saveEditorDocument";
import type { LoadedEditorBinding } from "./types";

const binding: LoadedEditorBinding = {
  kind: "tree",
  id: "scene-1",
  storage: "database",
  nodeType: "scene",
  loadedVersion: 3,
};

function makeServices() {
  return {
    ...defaultEditorDocumentServices,
    readUnplacedBeatsDoc: () => "[]",
    persistSceneBody: vi.fn<EditorDocumentServices["persistSceneBody"]>(
      async (_id, doc) => ({
        contentJson: JSON.stringify(doc.toJSON()),
        contentVersion: 4,
        contentUpdatedAt: "2026-07-31T00:00:00.000Z",
        foreshadowRows: [],
      }),
    ),
  };
}

function prepare() {
  vi.stubGlobal("grimodex", {});
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>反映前</p>",
  });
  onTestFinished(() => editor.destroy());
  const preDoc = editor.state.doc;
  editor.commands.setContent("<p>反映後</p>");
  const currentDoc = editor.state.doc;
  proseRevertWatch.arm({
    sceneId: binding.id,
    stagingId: "stg-1",
    preContentJson: JSON.stringify(preDoc.toJSON()),
    editor,
  });
  editor.setEditable(false);
  expect(editor.isEditable).toBe(false);
  return { preDoc, currentDoc, services: makeServices() };
}

afterEach(() => {
  proseRevertWatch.clearAll();
  vi.unstubAllGlobals();
});

it("編集不可でも本文が反映前と一致すれば取消を添えて保存する", async () => {
  const { preDoc, services } = prepare();
  await saveEditorDocument(binding, preDoc, services);

  expect(services.persistSceneBody).toHaveBeenCalledOnce();
  expect(services.persistSceneBody.mock.calls[0][2]).toHaveProperty(
    "proseRevertStagingId",
    "stg-1",
  );
  expect(proseRevertWatch.get(binding.id)).toBeUndefined();
});

it("編集不可で本文が反映前と一致しなければ取消を添えず保存する", async () => {
  const { currentDoc, services } = prepare();
  await saveEditorDocument(binding, currentDoc, services);

  expect(services.persistSceneBody).toHaveBeenCalledOnce();
  expect(services.persistSceneBody.mock.calls[0][2]).not.toHaveProperty(
    "proseRevertStagingId",
  );
  expect(proseRevertWatch.get(binding.id)).toBeUndefined();
});
