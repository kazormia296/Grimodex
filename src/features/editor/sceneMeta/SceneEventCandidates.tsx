import { useId } from "react";
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import type { ProbableDuplicateChoice } from "@/features/chronicle/chronicleExtractionStore";
import {
  eventReasonText,
  type InterpretationTranslate,
} from "./sceneProposalPresentation";

const PREFIX = "editor.sceneDetail.interpretation";
// The look of the card's buttons (BUTTON_CLASS in SceneInterpretationPanel).
const ANSWER_CLASS =
  "max-w-full whitespace-normal rounded border border-border px-1.5 py-0.5 text-left [overflow-wrap:anywhere] hover:bg-muted disabled:opacity-50";
// The wording the chronicle already uses for the three choices.
const CHOICE_FALLBACK: Readonly<Record<ProbableDuplicateChoice, string>> = {
  "skip-as-same": "同じものとして入れない",
  "create-as-new": "別の出来事として入れる",
  hold: "保留",
};

/** U4c: what an answer sends, and the button pressed (for the focus). */
export type CandidateAnswerHandler = (
  answer: {
    readonly choice: ProbableDuplicateChoice;
    readonly candidateEventIds: readonly string[];
    readonly existingEventId?: string;
  },
  trigger: HTMLButtonElement,
) => void;

/**
 * U4a: the chronicle events that may be the same as this proposal, in the order
 * Native returned them. Each row is one event: its title, then every reason
 * Native gave for it. A candidate whose number the chronicle does not have is
 * left out. Nothing is shown while no titles are known (not read yet, or the
 * read failed).
 *
 * `showHeading` is false while the card does not show the duplicate sentence
 * (that sentence is the heading), so the card never says it twice.
 *
 * U4c: with `onAnswer`, each row has the 「同じ」 answer beside its title, and
 * the rows end with 「違う」 and 「保留」. Every answer sends the numbers on screen
 * (as U5b's card does); 「同じ」 also sends the row's own number. Without
 * `onAnswer` the rows only show.
 */
export function SceneEventCandidates({
  item,
  titles,
  text,
  showHeading,
  onAnswer,
  answerDisabled = false,
}: {
  readonly item: SceneProposalItem;
  readonly titles: ReadonlyMap<string, string> | null;
  readonly text: InterpretationTranslate;
  readonly showHeading: boolean;
  readonly onAnswer?: CandidateAnswerHandler;
  readonly answerDisabled?: boolean;
}) {
  const uid = useId();
  if (!titles || item.chronicleState !== "not-applied") return null;
  const rows = item.existingEvents.flatMap((hint) => {
    const title = titles.get(hint.eventId);
    return title === undefined ? [] : [{ hint, title }];
  });
  if (rows.length === 0) return null;
  const shown = rows.map(({ hint }) => hint.eventId);
  const choiceText = (choice: ProbableDuplicateChoice) =>
    text(`chronicle.actionResult.choices.${choice}`, CHOICE_FALLBACK[choice]);
  return (
    <div
      data-testid="scene-interpretation-candidates"
      data-scene-candidates=""
      className="min-w-0 space-y-1"
    >
      {showHeading && (
        <p className="break-words">
          {text(`${PREFIX}.duplicate`, "同じ出来事が年表にあるかもしれません")}
        </p>
      )}
      <ul className="min-w-0 space-y-1">
        {rows.map(({ hint, title }, rowIndex) => {
          const titleId = `${uid}-candidate-${rowIndex}`;
          return (
            <li
              key={hint.eventId}
              data-testid="scene-interpretation-candidate"
              className="min-w-0 [overflow-wrap:anywhere]"
            >
              <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
                <p id={titleId} className="min-w-0">
                  {title.trim() === ""
                    ? text(`${PREFIX}.untitled`, "（題なし）")
                    : title}
                </p>
                {onAnswer && (
                  <button
                    type="button"
                    className={ANSWER_CLASS}
                    aria-describedby={titleId}
                    disabled={answerDisabled}
                    onClick={(event) =>
                      onAnswer(
                        {
                          choice: "skip-as-same",
                          candidateEventIds: shown,
                          existingEventId: hint.eventId,
                        },
                        event.currentTarget,
                      )
                    }
                  >
                    {choiceText("skip-as-same")}
                  </button>
                )}
              </div>
              <ul className="list-disc pl-4 text-muted-foreground">
                {hint.reasons.map((reason, index) => (
                  <li key={index}>{eventReasonText(reason, text)}</li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
      {onAnswer && (
        <div className="flex min-w-0 flex-wrap gap-1">
          <button
            type="button"
            className={ANSWER_CLASS}
            disabled={answerDisabled}
            onClick={(event) =>
              onAnswer(
                { choice: "create-as-new", candidateEventIds: shown },
                event.currentTarget,
              )
            }
          >
            {choiceText("create-as-new")}
          </button>
          <button
            type="button"
            className={ANSWER_CLASS}
            disabled={answerDisabled}
            onClick={(event) =>
              onAnswer(
                { choice: "hold", candidateEventIds: shown },
                event.currentTarget,
              )
            }
          >
            {choiceText("hold")}
          </button>
        </div>
      )}
    </div>
  );
}
