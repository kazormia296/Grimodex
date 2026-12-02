import { useMemo, useRef } from "react";
import type { DocumentKey } from "./document/documentKey";

/**
 * 外部書込みの通知（reloadNonce／衝突）を読む対象の key。
 *
 * 再読込の間は loadedDocumentKey が外れて null になる。項目（Codex など）の key が
 * 一緒に外れると、reloadNonce の読み先が往復（1 → 0 → 1）して、同じ nonce で再読込が
 * 止まらなくなる。同じ nodeId の間は、直前に読んだ項目の key を保つ。
 * 場面などの tree 本文は、読込みの状態に依らず同じ key を返す。
 */
export function useDocumentTargetKey({
  isEntryMode,
  activeLoadedDocumentKey,
  nodeId,
  isFileBacked,
}: {
  isEntryMode: boolean;
  activeLoadedDocumentKey: DocumentKey | null;
  nodeId: string;
  isFileBacked: boolean;
}): DocumentKey | null {
  const lastLoadedEntryKeyRef = useRef<DocumentKey | null>(null);
  if (activeLoadedDocumentKey) {
    lastLoadedEntryKeyRef.current = activeLoadedDocumentKey;
  } else if (lastLoadedEntryKeyRef.current?.id !== nodeId) {
    lastLoadedEntryKeyRef.current = null;
  }
  const entryTargetKey =
    activeLoadedDocumentKey ?? lastLoadedEntryKeyRef.current;
  return useMemo<DocumentKey | null>(
    () =>
      isEntryMode
        ? entryTargetKey
        : {
            kind: "tree",
            id: nodeId,
            storage: isFileBacked ? "file" : "database",
          },
    [entryTargetKey, isEntryMode, isFileBacked, nodeId],
  );
}
