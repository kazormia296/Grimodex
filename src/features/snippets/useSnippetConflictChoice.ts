import { useLayoutEffect, useMemo, useReducer, type RefObject } from "react";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
  type ExternalEditConflict,
} from "@/features/concurrency/externalWriteStore";
import {
  getCurrentProjectId,
  useProjectStore,
} from "@/features/project/projectStore";
import {
  canScheduleQuiescenceMutation,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  isCenterBodyClaimed,
  subscribeCenterBodyClaims,
} from "@/features/editor/centerBodyClaims";
import { useSnippetStore } from "./snippetStore";

const conflictAt = (rows: ExternalEditConflict[], key: string) =>
  rows.find(
    (row) => externalDocumentStateKey(row.documentKey ?? row.sceneId) === key,
  );

/** 表示に使った組を固定する。不在側の後着も、同じ断片を出し直した場合も別の選択。 */
export function useSnippetConflictChoice(
  projectId: string,
  snippetId: string,
  sharedKey: string,
  draftKey: string,
  active: boolean,
  root: RefObject<HTMLDivElement | null>,
) {
  const shared = useExternalWriteStore((s) =>
    conflictAt(s.conflicts, sharedKey),
  );
  const draft = useExternalWriteStore((s) => conflictAt(s.conflicts, draftKey));
  const [generation, next] = useReducer((n: number) => n + 1, 0);
  const choice = useMemo(() => {
    const workspace = getCurrentWorkspaceIdentity();
    const token = {
      id: crypto.randomUUID(),
      mounted: false,
      observer: null as MutationObserver | null,
      shared,
      draft,
      workspace,
      allow: () => {
        const rows = useExternalWriteStore.getState().conflicts;
        if (token.observer?.takeRecords().length) {
          token.mounted = false;
          next();
        }
        return (
          token.mounted &&
          active &&
          !!root.current &&
          !root.current.closest("[inert]") &&
          !!workspace &&
          isCurrentWorkspaceIdentity(workspace) &&
          canScheduleQuiescenceMutation() &&
          getCurrentProjectId() === projectId &&
          useSnippetStore.getState().selectedSnippet?.id === snippetId &&
          conflictAt(rows, sharedKey) === shared &&
          conflictAt(rows, draftKey) === draft
        );
      },
    };
    return token;
    // generation は同一 ID に復帰したときも表示を作り直すためのもの。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    draft,
    draftKey,
    generation,
    projectId,
    root,
    shared,
    sharedKey,
    snippetId,
  ]);
  useLayoutEffect(() => {
    if (!active || (!shared && !draft)) return;
    choice.mounted = true;
    const invalidate = () => {
      choice.mounted = false;
      next();
    };
    const off = useSnippetStore.subscribe((now, prev) => {
      if (now.selectedSnippet?.id !== prev.selectedSnippet?.id) invalidate();
    });
    const stopConflicts = useExternalWriteStore.subscribe(({ conflicts }) => {
      if (
        choice.mounted &&
        (conflictAt(conflicts, sharedKey) !== shared ||
          conflictAt(conflicts, draftKey) !== draft)
      )
        invalidate();
    });
    const claimed = isCenterBodyClaimed("snippet", snippetId);
    const stopClaims = subscribeCenterBodyClaims(() => {
      if (claimed !== isCenterBodyClaimed("snippet", snippetId)) invalidate();
    });
    const project = useProjectStore.subscribe((now, prev) => {
      if (now.currentProjectId !== prev.currentProjectId) invalidate();
    });
    const lease = subscribeQuiescenceLease(({ active: closed }) => {
      if (closed) invalidate();
    });
    const unsubscribe = subscribeCurrentWorkspaceIdentity((now) => {
      if (
        now?.path !== choice.workspace?.path ||
        now?.openRevision !== choice.workspace?.openRevision
      )
        invalidate();
    });
    const observer = new MutationObserver(invalidate);
    choice.observer = observer;
    for (let el: HTMLElement | null = root.current; el; el = el.parentElement) {
      observer.observe(el, { attributes: true, attributeFilter: ["inert"] });
    }
    return () => {
      choice.mounted = false;
      observer.disconnect();
      off();
      stopClaims();
      project();
      lease();
      stopConflicts();
      unsubscribe();
    };
  }, [active, choice, draft, draftKey, root, shared, sharedKey, snippetId]);
  return choice;
}
