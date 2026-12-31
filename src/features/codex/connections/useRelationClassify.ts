import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  classifyRelations,
  ConfirmationError,
  previewRelations,
  type Outcome,
  type Preview,
} from "../relationClassify/classifyRelations";

type State =
  | { kind: "loading" }
  | { kind: "preview"; preview: Preview; notices: string[] }
  | Exclude<Outcome, { kind: "changed" }>;

function selectionAfterRefresh(
  previous: Set<string>,
  names: readonly string[],
) {
  return new Set(names.filter((name) => previous.has(name)));
}

export function useRelationClassify(projectId: string) {
  const owner = useRef<{ closed: boolean } | null>(null);
  const busy = useRef(false);
  const tried = useRef(new Set<string>());
  const [state, setState] = useState<State>({ kind: "loading" });
  const [sending, setSending] = useState(false);
  const [omitNames, setOmitNames] = useState(new Set<string>());
  const [omitCategories, setOmitCategories] = useState(new Set<string>());

  const refreshSelection = useCallback((preview: Preview) => {
    setOmitNames((previous) =>
      selectionAfterRefresh(previous, preview.relationNames),
    );
    setOmitCategories((previous) =>
      selectionAfterRefresh(previous, preview.existingCategories),
    );
  }, []);

  const load = useCallback(
    async (current: { closed: boolean }) => {
      setState({ kind: "loading" });
      try {
        const preview = await previewRelations(
          projectId,
          new Set(tried.current),
        );
        if (!current.closed) {
          refreshSelection(preview);
          setState({ kind: "preview", preview, notices: [] });
        }
      } catch (error) {
        if (!current.closed)
          setState(
            error instanceof ConfirmationError
              ? { kind: "confirmationFailed" }
              : { kind: "failed", tried: [] },
          );
      }
    },
    [projectId, refreshSelection],
  );

  useLayoutEffect(() => {
    const current = { closed: false };
    owner.current = current;
    void load(current);
    return () => {
      current.closed = true;
    };
  }, [load]);

  function change(
    selection: "names" | "categories",
    name: string,
    omit: boolean,
  ) {
    if (busy.current) return;
    const set = selection === "names" ? setOmitNames : setOmitCategories;
    set((previous) => {
      const next = new Set(previous);
      if (omit) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  async function send() {
    const current = owner.current;
    if (!current || current.closed || busy.current || state.kind !== "preview")
      return;
    busy.current = true;
    setSending(true);
    let keepSelection = false;
    try {
      const outcome = await classifyRelations({
        projectId,
        preview: state.preview,
        omitNames: new Set(omitNames),
        omitCategories: new Set(omitCategories),
        isOpen: () => !current.closed,
      });
      if (current.closed) return;
      if (outcome.kind === "changed") {
        const notices = [];
        if (outcome.namesChanged) notices.push("namesChanged");
        if (outcome.routeChanged) notices.push("routeChanged");
        if (!notices.length) notices.push("confirmationFailed");
        keepSelection = true;
        refreshSelection(outcome.preview);
        setState({ kind: "preview", preview: outcome.preview, notices });
      } else {
        keepSelection = outcome.kind === "confirmationFailed";
        if ("tried" in outcome)
          for (const name of outcome.tried) tried.current.add(name);
        setState(outcome);
      }
    } catch {
      if (!current.closed) setState({ kind: "failed", tried: [] });
    } finally {
      busy.current = false;
      if (!current.closed) {
        if (!keepSelection) {
          setOmitNames(new Set());
          setOmitCategories(new Set());
        }
        setSending(false);
      }
    }
  }

  return {
    state,
    sending,
    omitNames,
    omitCategories,
    change,
    send,
    close: () => {
      if (owner.current) owner.current.closed = true;
    },
    refresh: () => {
      if (owner.current && !owner.current.closed && !busy.current)
        void load(owner.current);
    },
  };
}
