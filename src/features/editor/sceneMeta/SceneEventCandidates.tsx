import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import {
  eventReasonText,
  type InterpretationTranslate,
} from "./sceneProposalPresentation";

const PREFIX = "editor.sceneDetail.interpretation";

/**
 * U4a: the chronicle events that may be the same as this proposal, in the order
 * Native returned them. Each row is one event: its title, then every reason
 * Native gave for it. A candidate whose number the chronicle does not have is
 * left out. Nothing is shown while no titles are known (not read yet, or the
 * read failed).
 *
 * `showHeading` is false while the card does not show the duplicate sentence
 * (that sentence is the heading), so the card never says it twice.
 */
export function SceneEventCandidates({
  item,
  titles,
  text,
  showHeading,
}: {
  readonly item: SceneProposalItem;
  readonly titles: ReadonlyMap<string, string> | null;
  readonly text: InterpretationTranslate;
  readonly showHeading: boolean;
}) {
  if (!titles || item.chronicleState !== "not-applied") return null;
  const rows = item.existingEvents.flatMap((hint) => {
    const title = titles.get(hint.eventId);
    return title === undefined ? [] : [{ hint, title }];
  });
  if (rows.length === 0) return null;
  return (
    <div
      data-testid="scene-interpretation-candidates"
      className="min-w-0 space-y-1"
    >
      {showHeading && (
        <p className="break-words">
          {text(`${PREFIX}.duplicate`, "同じ出来事が年表にあるかもしれません")}
        </p>
      )}
      <ul className="min-w-0 space-y-1">
        {rows.map(({ hint, title }) => (
          <li
            key={hint.eventId}
            data-testid="scene-interpretation-candidate"
            className="min-w-0 [overflow-wrap:anywhere]"
          >
            <p>
              {title.trim() === ""
                ? text(`${PREFIX}.untitled`, "（題なし）")
                : title}
            </p>
            <ul className="list-disc pl-4 text-muted-foreground">
              {hint.reasons.map((reason, index) => (
                <li key={index}>{eventReasonText(reason, text)}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
