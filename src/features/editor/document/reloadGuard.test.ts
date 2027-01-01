import { Schema } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/core";
import { expect, it, onTestFinished } from "vitest";
import { createEditorInstanceId, documentKeyForEditor } from "./documentKey";
import { createEditorMutationGate } from "./mutationGate";
import { createLoadedEditorBinding } from "./types";
import {
  captureReload,
  recordReloadBody,
  registerReloadPane,
  reloadCheck,
  startReloadBodySave,
} from "./reloadGuard";

const schema = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
const doc = (text: string) => schema.node("doc", null, schema.text(text));
const key = documentKeyForEditor("scene", "split");

function pane() {
  const gate = createEditorMutationGate();
  const state = { doc: doc("保存時"), composing: false };
  const editor = { state } as unknown as Editor;
  gate.commitLoad(createLoadedEditorBinding("scene", key.id), editor);
  recordReloadBody(gate, state.doc);
  const id = createEditorInstanceId();
  onTestFinished(
    registerReloadPane(key, id, {
      gate,
      editor: () => editor,
      composing: () => state.composing,
      sameBody: (current, base) =>
        current.eq(schema.nodeFromJSON(base.toJSON())),
      captureBeats: () => () => false,
    }),
  );
  return { gate, state, id };
}

it("同じ文書の両画面で、帯を押した後の変更だけを照合する", () => {
  const left = pane();
  const right = pane();
  right.state.doc = doc("選んだ本文");
  right.gate.markEdited();
  expect(captureReload(key, undefined)).toBeNull();
  const chosen = captureReload(key, undefined, "reload")!;
  expect(chosen(1)).toBe(true);
  const check = reloadCheck(key, left.id, 1)!;
  expect(check()).toBe(true);
  right.state.doc = doc("選んだ後");
  expect(check()).toBe(false);
  right.state.doc = doc("選んだ本文");
  expect(reloadCheck(key, right.id, 1)!()).toBe(false);
  expect(reloadCheck(key, left.id, 2)).toBeUndefined();
});

it("変換の途中は本文がまだ同じでも、通知時にも入れ替え直前にも通さない", () => {
  const { state, id } = pane();
  expect(captureReload(key, undefined)!(1)).toBe(true);
  state.composing = true;
  expect(captureReload(key, undefined)).toBeNull();
  expect(reloadCheck(key, id, 1)!()).toBe(false);
});

it("保存の応答が失敗なら、保存を頼んだ時の本文であっても入れ替えない", () => {
  const { gate, state, id } = pane();
  state.doc = doc("書込み中");
  const finish = startReloadBodySave(gate, state.doc);
  expect(captureReload(key, undefined)!(1)).toBe(true);
  finish(false);
  expect(reloadCheck(key, id, 1)!(true)).toBe(false);
});

it.each([true, false, undefined])(
  "予約番号が異なる時も入替時に保存の成功を確認する（結果: %s）",
  (result) => {
    const { gate, state, id } = pane();
    state.doc = doc("保存中");
    const finish = startReloadBodySave(gate, state.doc);
    expect(captureReload(key, undefined)!(2)).toBe(true);
    const check = reloadCheck(key, id, 1)!;
    expect(check()).toBe(true);
    if (result !== undefined) finish(result);
    expect(check(true)).toBe(result === true);
  },
);

it("読込みの途中に次の保存が終わっても、照合先をその本文に変えない", () => {
  const { gate, state, id } = pane();
  state.doc = doc("保存中");
  const finish = startReloadBodySave(gate, state.doc);
  expect(captureReload(key, undefined)!(1)).toBe(true);
  const check = reloadCheck(key, id, 1)!;
  finish(true);
  recordReloadBody(gate, state.doc);
  gate.markEdited();
  state.doc = doc("保存中");
  expect(check()).toBe(true);
  state.doc = doc("次の保存");
  gate.markEdited();
  recordReloadBody(gate, state.doc);
  expect(check()).toBe(false);
});
