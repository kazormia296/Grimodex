import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AuthorPhaseObservationInput } from "../narrative-extraction/ir/observations/authorPhaseObservation";

export type PhaseSourceSelection = Pick<
  AuthorPhaseObservationInput,
  | "quotePosition"
  | "previousValue"
  | "nextValue"
  | "temporalSelection"
  | "quote"
>;

export interface PhaseSourceChoice {
  scene: string | null;
  excerpt: string;
  attribute: string;
  item: string;
  value: PhaseSourceSelection;
}

export interface PhaseSourcePickerProps {
  choices: PhaseSourceChoice[];
  onConfirm: (selection: PhaseSourceSelection) => void;
  onClose: () => void;
}

export function PhaseSourcePicker({
  choices,
  onConfirm,
  onClose,
}: PhaseSourcePickerProps) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const selected =
    selectedIndex === null ? null : (choices[selectedIndex] ?? null);
  const incomplete =
    selected !== null &&
    (!selected.value.quote?.trim() || !selected.scene?.trim());

  const confirm = () => {
    if (selected && !incomplete) onConfirm(selected.value);
  };

  return (
    <section>
      <div
        role="listbox"
        tabIndex={0}
        aria-label={t("phaseSourcePicker.choices")}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setSelectedIndex((current) =>
              Math.min((current ?? -1) + 1, choices.length - 1),
            );
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setSelectedIndex((current) =>
              Math.max((current ?? choices.length) - 1, 0),
            );
          } else if (event.key === "Enter") {
            event.preventDefault();
            confirm();
          } else if (event.key === "Escape") {
            onClose();
          }
        }}
      >
        {choices.map((choice, index) => (
          <button
            key={`${choice.scene ?? ""}-${choice.excerpt}-${choice.item}-${index}`}
            type="button"
            role="option"
            aria-selected={selectedIndex === index}
            onClick={() => setSelectedIndex(index)}
          >
            {choice.scene ?? t("phaseSourcePicker.noScene")} · {choice.excerpt}{" "}
            · {choice.attribute} · {choice.item}
          </button>
        ))}
      </div>
      {selected && (
        <div>
          {!selected.value.quote?.trim() && (
            <p>{t("phaseSourcePicker.emptyQuote")}</p>
          )}
          {!selected.scene?.trim() && <p>{t("phaseSourcePicker.noScene")}</p>}
        </div>
      )}
      <button
        type="button"
        disabled={!selected || incomplete}
        onClick={confirm}
      >
        {t("phaseSourcePicker.confirm")}
      </button>
    </section>
  );
}
