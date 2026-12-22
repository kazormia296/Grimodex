import { encodeDocumentKey, type DocumentKey } from "./documentKey";
import type { EditorDocumentTarget } from "./types";

/**
 * 読込みに失敗した文書の画面の状態。editor は未ロード（保存禁止）のまま残る。
 * `hideBody` は、editor に残っている本文が失敗した文書のものではない時だけ true で、
 * 本文を隠して案内を出す。同じ文書の再読込の失敗は、前の本文を読み取り専用で見せる。
 */
export interface DocumentLoadFailure {
  nodeId: string;
  hideBody: boolean;
  choice?: React.ReactNode;
}

/**
 * editor に残っている本文（最後に editor へ入れた文書）が、読もうとした文書と同じか。
 * `attempted` は読込み先が解決済み（loader が binding を返した後の失敗）の時の key で、
 * Codex の Phase も確定している。無い時（loader が返す前の失敗）は読む対象から比べるが、
 * Codex の「自動」の Phase は読んでみるまで決まらないので同じとは言えない。
 * 確かめられない時は false（別の文書として本文を隠す）。
 */
export function isSameDocumentAsShown(
  shown: DocumentKey | null,
  attempted: DocumentKey | null,
  target: EditorDocumentTarget,
): boolean {
  if (!shown) return false;
  if (attempted)
    return encodeDocumentKey(shown) === encodeDocumentKey(attempted);
  if (shown.kind !== target.kind || shown.id !== target.id) return false;
  switch (target.kind) {
    case "tree":
      return (
        shown.kind === "tree" &&
        encodeDocumentKey(shown) === encodeDocumentKey(target)
      );
    case "codex":
      return (
        shown.kind === "codex" &&
        target.phase.mode !== "auto" &&
        shown.phaseId ===
          (target.phase.mode === "explicit" ? target.phase.phaseId : null)
      );
    case "snippet":
    case "chronicle-event":
      return true;
  }
}
