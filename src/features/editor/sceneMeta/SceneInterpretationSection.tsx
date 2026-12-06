import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { CollapsibleSection } from "@/features/layout/CollapsibleSection";
import { ensureSceneInterpretationTranslations } from "./sceneInterpretationTranslations";

// The strings are in this section's lazy chunk, not in the startup dictionary.
// The shell itself is loaded lazily by its caller, so nothing here is startup JS.
ensureSceneInterpretationTranslations();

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
   * A signal that proposals may have arrived. A change reads again quietly,
   * and only after the section has been opened once (S1, S5): it never opens
   * the section, notifies, or moves the focus. Only the count changes.
   */
  readonly refreshKey?: unknown;
}

export function SceneInterpretationSection(
  props: SceneInterpretationSectionProps,
) {
  const { t } = useTranslation();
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

  const title = t("editor.sceneDetail.interpretation.title", "この場面の解釈");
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
                    "読み込み中…",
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
