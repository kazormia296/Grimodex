import { flushSync } from "react-dom";
import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import {
  encodeDocumentKey,
  type DocumentKey,
  type EditorInstanceId,
} from "./documentKey";
import type { EditorMutationGate } from "./mutationGate";

// 本文は不変な PM node のまま、画面の寿命だけ持つ。保存の応答時の画面は使わない。
type SavedBody = Node | { toJSON(): object };
const saved = new WeakMap<EditorMutationGate, SavedBody>();
const writing = new WeakMap<EditorMutationGate, { doc: Node; ok?: boolean }>();

export function recordReloadBody(gate: EditorMutationGate, doc: SavedBody) {
  saved.set(gate, doc);
}

/** 「保持」「写す」で選んだ本文は、表示が変わらなくても保存済みとは限らない。 */
export function forgetReloadBody(gate: EditorMutationGate) {
  saved.delete(gate);
}

export function startReloadBodySave(gate: EditorMutationGate, doc: Node) {
  const pending: { doc: Node; ok?: boolean } = { doc };
  writing.set(gate, pending);
  return (ok: boolean) => {
    pending.ok = ok;
    if (writing.get(gate) === pending) writing.delete(gate);
  };
}

interface Pane {
  gate: EditorMutationGate;
  editor: () => Editor | null;
  composing: () => boolean;
  setLoading?: (loading: boolean) => void;
  dirty?: () => boolean;
  sameBody: (doc: Node, base: SavedBody) => boolean;
  captureBeats: (chooseCurrent: boolean) => () => boolean;
  request?: { nonce: number; check: ReloadCheck };
}

interface ReloadCheck {
  (applying?: boolean | "retry"): boolean;
  cancelled?: boolean;
}
const panes = new Map<string, Map<string, Pane>>();

export function registerReloadPane(
  key: DocumentKey,
  instance: EditorInstanceId,
  pane: Pane,
) {
  const id = encodeDocumentKey(key);
  const group = panes.get(id) ?? new Map<string, Pane>();
  panes.set(id, group);
  group.set(instance, pane);
  return () => {
    group.delete(instance);
    if (!group.size) panes.delete(id);
  };
}

/** 通知時の保存、または帯で選んだ時の本文に固定する。次の保存で比較先を動かさない。 */
export function captureReload(
  key: DocumentKey,
  dirty: ReadonlySet<string> | undefined,
  choice?: "reload" | "notify" | { gate: EditorMutationGate; doc: Node },
  dirtyNow?: () => boolean,
) {
  const group = panes.get(encodeDocumentKey(key));
  // 詳細欄など、本文をここで確認できない書き手の未保存は従来どおり止める。
  if (dirty && [...dirty].some((id) => !group?.has(id))) return null;
  const checks = new Map<Pane, ReloadCheck>();
  // 保存列は文書単位。相手から先に届いた写しも、その保存の本文なら同じ基点で照合する。
  const peerWrite =
    group &&
    [...group.values()].map(({ gate }) => writing.get(gate)).find(Boolean);
  for (const [id, pane] of group ?? []) {
    const editor = pane.editor();
    const { gate } = pane;
    const snapshot = gate.captureSave(editor);
    if (!editor || editor.isDestroyed || !snapshot) {
      if (dirty?.has(id)) return null;
      continue;
    }
    const doc = editor.state.doc;
    let pending = !choice ? writing.get(gate) : undefined;
    let base =
      choice === "reload" || choice === "notify"
        ? doc
        : typeof choice === "object" && choice.gate === gate
          ? choice.doc
          : (pending?.doc ?? saved.get(gate));
    const beatsChanged = pane.captureBeats(!!choice && choice !== "notify");
    if (pane.composing() || beatsChanged()) return null;
    if (!base || !pane.sameBody(doc, base)) {
      if (choice || pending || !peerWrite || !pane.sameBody(doc, peerWrite.doc))
        return null;
      pending = peerWrite;
      base = peerWrite.doc;
    }
    checks.set(pane, (applying) => {
      if (dirtyNow?.()) return false;
      if (
        group?.get(id) !== pane ||
        pane.editor() !== editor ||
        editor.isDestroyed
      )
        return true;
      const now = gate.captureSave(editor);
      if (
        !now ||
        pane.composing() ||
        beatsChanged() ||
        (applying && pending && !pending.ok)
      )
        return false;
      // 世代だけでは undo と、世代を進めない投影のどちらも判定できない。
      if (
        now.editGeneration === snapshot.editGeneration &&
        editor.state.doc === doc
      )
        return true;
      return pane.sameBody(editor.state.doc, base);
    });
  }
  return (nonce: number) => {
    // 先に競合を検出した面の再登録後も、同じ通知の別の面には入れ替えさせない。
    let blocked = false;
    const check: ReloadCheck = (applying) => {
      blocked ||= ![...checks.values()].every((current) => current(applying));
      return !blocked;
    };
    if (!check()) return false;
    // 通知番号を配る前に全画面を止める。止めの間に DOM へ入った打鍵は、この判定では本文に入らない。
    if (checks.size) {
      flushSync(() => {
        for (const pane of checks.keys()) pane.setLoading?.(true);
      });
    }
    // 止めた後に保存前の編集が増えていた（store か画面の印が立った）なら、読み直さず帯に回す。
    if (choice === "notify" && dirtyNow?.()) {
      flushSync(() => {
        for (const pane of checks.keys()) pane.setLoading?.(false);
      });
      return false;
    }
    for (const pane of checks.keys()) {
      pane.request = {
        nonce,
        check: (applying) => {
          if (!check(applying)) return false;
          // 再読でも保存の成功を確かめるが、次の読取り中の打鍵も同じ基点で見る。
          if (applying === true) checks.delete(pane);
          return true;
        },
      };
    }
    return true;
  };
}

/** 編集の無い文書だけ、本文を止めて読み直す。止めた後に未保存になれば false（帯）。 */
export function armNotificationReload(
  key: DocumentKey,
  nonces: Record<string, number>,
  storeDirty: () => boolean,
) {
  const id = encodeDocumentKey(key);
  const dirtyNow = () =>
    storeDirty() ||
    [...(panes.get(id)?.values() ?? [])].some(
      (pane) => pane.dirty?.() === true,
    );
  return (
    captureReload(
      key,
      undefined,
      "notify",
      dirtyNow,
    )?.((nonces[id] ?? 0) + 1) ?? false
  );
}

/** 帯で後から保持を選んだら、先に始まった読取りは全ペインで採用しない。 */
export function cancelRequestedReload(key: DocumentKey) {
  for (const pane of panes.get(encodeDocumentKey(key))?.values() ?? []) {
    if (pane.request) pane.request.check.cancelled = true;
  }
}

export function reloadCheck(
  key: DocumentKey,
  instance: EditorInstanceId,
  nonce: number,
): ReloadCheck | undefined {
  const pane = panes.get(encodeDocumentKey(key))?.get(instance);
  if (pane?.request?.nonce === nonce) return pane.request.check;
  // 通常の通知を経ない直接の再読でも、進行中の保存より後の打鍵は保護する。
  const pending = pane && writing.get(pane.gate);
  if (!pane || !pending) return;
  const beatsChanged = pane.captureBeats(false);
  return (applying) => {
    const editor = pane.editor();
    return (
      !!editor &&
      !pane.composing() &&
      !beatsChanged() &&
      (!applying || pending.ok === true) &&
      pane.sameBody(editor.state.doc, pending.doc)
    );
  };
}
