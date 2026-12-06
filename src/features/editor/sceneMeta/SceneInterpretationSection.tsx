import { lazy, Suspense, useState } from "react";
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

  if (!props.projectId || !props.sceneId) return null;

  const title = t("editor.sceneDetail.interpretation.title", "この場面の解釈");
  const load = () => setLoaded(true);

  if (!loaded) {
    return (
      <div data-testid="scene-interpretation-section">
        <CollapsibleSection title={title} open={false} onToggle={load}>
          {null}
        </CollapsibleSection>
      </div>
    );
  }

  return (
    <Suspense
      fallback={
        <div>
          <CollapsibleSection
            title={title}
            open
            onToggle={load}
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
        </div>
      }
    >
      <Panel {...props} initialOpen />
    </Suspense>
  );
}
