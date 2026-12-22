import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { UnplacedBeatReconcileRow } from "../beat/unplacedBeatReconcile";
import type { SceneBodyRow } from "../document/sceneBodyReconcile";

type Side =
  | "none"
  | "deleted"
  | {
      type: "paragraph" | "heading" | "beat" | "generated";
      text: string;
      beatType?: string;
      pov?: string | null;
    };

export interface MergeRow {
  /** 本文と未配置を通して一意な行のキー。 */
  id: string;
  section: "body" | "beats";
  kind: SceneBodyRow["kind"] | UnplacedBeatReconcileRow["kind"];
  /** 基点にない追加行と、基点自体が不明な場合を区別する。 */
  unknownBase?: boolean;
  mine: Side;
  saved: Side;
}

const two = ["useMine", "useSaved"] as const;
const three = [...two, "keepBoth"] as const;
type Choice = (typeof three)[number];
export type MergeChoices = Record<string, Choice>;

interface Props {
  rows: readonly MergeRow[];
  choices: MergeChoices;
  onChange: (choices: MergeChoices) => void;
  onApply: (choices: MergeChoices) => void;
  onCancel: () => void;
}

function options(row: MergeRow): readonly Choice[] {
  const { mine, saved } = row;
  if (row.kind !== "both") return two;
  if (typeof mine === "string" || typeof saved === "string") return two;
  const numbered = [mine, saved].some(
    (side) => side.type === "beat" || side.type === "generated",
  );
  return row.section === "body" && numbered ? two : three;
}

function selection(row: MergeRow, current: Choice | undefined): Choice {
  const allowed = options(row);
  if (current && allowed.includes(current)) return current;
  if (row.unknownBase || row.kind === "mineOnly") return "useMine";
  if (row.kind === "savedOnly" || typeof row.mine === "string") {
    return "useSaved";
  }
  return allowed.includes("keepBoth") ? "keepBoth" : "useMine";
}

function metaOnly({ mine, saved }: MergeRow) {
  return (
    typeof mine !== "string" &&
    typeof saved !== "string" &&
    mine.text === saved.text &&
    (mine.type !== saved.type ||
      mine.beatType !== saved.beatType ||
      (mine.pov ?? null) !== (saved.pov ?? null))
  );
}

const groups = [
  ["both", "groupBoth"],
  ["savedOnly", "groupSaved"],
  ["mineOnly", "groupMine"],
] as const;

export function ExternalEditMergePanel({
  rows,
  choices,
  onChange,
  onApply,
  onCancel,
}: Props) {
  const { t } = useTranslation(undefined, { keyPrefix: "externalWrite.merge" });
  const prefix = useId();
  const visible = rows.filter(
    (r) => r.kind === "both" || (r.section === "body" && r.kind !== "same"),
  );
  const selected = Object.fromEntries(
    visible.map((r) => [r.id, selection(r, choices[r.id])]),
  );

  function side(label: string, value: Side) {
    const absent = typeof value === "string";
    const meta = absent
      ? t(value)
      : [t(value.type), value.beatType, value.pov].filter(Boolean).join(" · ");
    return (
      <span className="min-w-0 whitespace-pre-wrap break-words">
        <strong className="block">{t(label)}</strong>
        <span className="block text-muted-foreground">{meta}</span>
        {!absent && value.text}
      </span>
    );
  }

  function renderRow(row: MergeRow) {
    const { id } = row;
    return (
      <fieldset key={id} className="min-w-0 border-b py-2">
        <legend className="w-full">
          <span className="grid grid-cols-2 gap-4">
            {side("thisScreen", row.mine)}
            {side("saved", row.saved)}
          </span>
        </legend>
        {metaOnly(row) && <p>{t("metaOnly")}</p>}
        <div className="flex flex-wrap gap-3">
          {options(row).map((choice) => (
            <label key={choice} className="flex items-center gap-1">
              <input
                type="radio"
                name={`${prefix}-${id}`}
                checked={selected[id] === choice}
                onChange={() => onChange({ ...selected, [id]: choice })}
              />
              {t(choice)}
            </label>
          ))}
        </div>
      </fieldset>
    );
  }

  return (
    <div className="space-y-3 text-sm">
      <h2 className="text-lg font-semibold">{t("title")}</h2>
      <p>{t("description")}</p>
      {groups.map(([kind, title]) => {
        const group = visible.filter((r) => r.kind === kind);
        if (!group.length) return null;
        return (
          <details key={kind} open={kind !== "mineOnly"}>
            <summary className="cursor-pointer font-semibold">
              {t(title, { count: group.length })}
            </summary>
            {["body", "beats"].map((section) => {
              const items = group.filter((r) => r.section === section);
              if (!items.length) return null;
              return (
                <section key={section}>
                  <h3 className="py-2 font-medium">{t(section)}</h3>
                  {items.map(renderRow)}
                </section>
              );
            })}
          </details>
        );
      })}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={() => onApply(selected)}>
          {t("apply")}
        </Button>
        <Button type="button" variant="outline" onClick={() => onCancel()}>
          {t("cancel")}
        </Button>
      </div>
    </div>
  );
}
