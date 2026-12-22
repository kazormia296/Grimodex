import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { CollapsibleSection } from "@/features/layout/CollapsibleSection";

const Panel = lazy(() =>
  import("./SceneInterpretationPanel").then((m) => ({
    default: m.SceneInterpretationPanel,
  })),
);

export interface SceneInterpretationSectionProps {
  readonly projectId: string | null;
  readonly sceneId: string | null;
  /** The name of a Scene for the evidence lines; `null` when unknown. */
  readonly sceneTitleOf: (sceneId: string) => string | null;
  /**
   * A signal that the proposal list may have changed. It refreshes quietly
   * after the section has been opened, including while it is collapsed.
   */
  readonly refreshKey?: unknown;
}

export function SceneInterpretationSection(
  props: SceneInterpretationSectionProps,
) {
  const { t, i18n } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);

  useLayoutEffect(() => {
    if (loaded && restoreFocus.current) {
      rootRef.current
        ?.querySelector<HTMLButtonElement>("button[aria-expanded]")
        ?.focus({ preventScroll: true });
    }
  }, [loaded]);

  if (!props.projectId || !props.sceneId) return null;

  const english = i18n.language.split("-")[0] === "en";
  const title = t(
    "editor.sceneDetail.interpretation.title",
    english ? "Interpretations of this scene" : "この場面の解釈",
  );
  const load = () => {
    restoreFocus.current =
      rootRef.current?.contains(document.activeElement) ?? false;
    setLoaded(true);
  };
  const onPanelMounted = () => {
    if (!restoreFocus.current) return;
    rootRef.current
      ?.querySelector<HTMLButtonElement>("button[aria-expanded]")
      ?.focus({ preventScroll: true });
    restoreFocus.current = false;
  };

  return (
    <div ref={rootRef} data-testid="scene-interpretation-section">
      {loaded ? (
        <Suspense
          fallback={
            <CollapsibleSection
              title={title}
              open
              onToggle={() => {}}
              actions={
                <Loader2
                  className="h-3 w-3 animate-spin text-muted-foreground"
                  aria-label={t(
                    "editor.sceneDetail.interpretation.loading",
                    english ? "Loading…" : "読み込み中…",
                  )}
                />
              }
            >
              {null}
            </CollapsibleSection>
          }
        >
          <Panel {...props} initialOpen onMounted={onPanelMounted} />
        </Suspense>
      ) : (
        <CollapsibleSection title={title} open={false} onToggle={load}>
          {null}
        </CollapsibleSection>
      )}
    </div>
  );
}
