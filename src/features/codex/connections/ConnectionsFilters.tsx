import { useTranslation } from "react-i18next";
import type {
  SearchConnectionsFilter,
  SearchConnectionsResult,
} from "./searchConnections";

interface ConnectionsFiltersProps {
  readonly labels?: readonly string[];
  readonly categories?: readonly string[];
  readonly fields?: readonly FilterField[];
  readonly result: SearchConnectionsResult;
  readonly value: SearchConnectionsFilter;
  readonly onChange: (value: SearchConnectionsFilter) => void;
}

type FilterField = Exclude<
  keyof SearchConnectionsFilter,
  "evidenceRelationIds"
>;

const directions: NonNullable<SearchConnectionsFilter["directions"]>[number][] =
  ["forward", "reverse", "symmetric"];
const kinds: NonNullable<SearchConnectionsFilter["kinds"]>[number][] = [
  "character",
  "location",
  "item",
  "lore",
];

export function ConnectionsFilters({
  labels = [],
  categories = [],
  fields = ["names", "directions", "kinds", "evidence", "categories"],
  result,
  value,
  onChange,
}: ConnectionsFiltersProps) {
  const { t } = useTranslation();
  if (
    ![
      "list",
      "cutoff_paths",
      "cutoff_expansions",
      "not_connected",
      "no_path_within_limit",
      "filter_zero",
    ].includes(result.kind)
  )
    return null;

  const selectedCount =
    (value.names?.length ?? 0) +
    (value.directions?.length ?? 0) +
    (value.kinds?.length ?? 0) +
    (value.evidence?.length ?? 0) +
    (value.categories?.length ?? 0);
  const toggle = <T extends string | null>(
    key: FilterField,
    current: readonly T[] | undefined,
    item: T,
  ) => {
    const values = current ?? [];
    onChange({
      ...value,
      [key]: values.includes(item)
        ? values.filter((selected) => selected !== item)
        : [...values, item],
    });
  };
  const field = <T extends string | null>(
    legend: string,
    items: readonly T[],
    current: readonly T[] | undefined,
    key: FilterField,
    label: (item: T) => React.ReactNode,
  ) => (
    <fieldset className="flex min-w-0 flex-wrap items-center gap-1.5">
      <legend className="inline text-sm font-medium">{t(legend)}</legend>
      {current?.length ? null : (
        <span className="text-xs text-muted-foreground">
          {t("codex.connections.filterAll")}
        </span>
      )}
      {items.map((item) => (
        <button
          key={JSON.stringify(item)}
          type="button"
          aria-pressed={current?.includes(item) ?? false}
          className="min-w-0 rounded border border-border px-2 py-1 text-xs [overflow-wrap:anywhere] aria-pressed:bg-accent"
          onClick={() => toggle(key, current, item)}
        >
          {label(item)}
        </button>
      ))}
    </fieldset>
  );

  return (
    <section
      aria-label={t("codex.connections.filterActive")}
      className="space-y-2"
    >
      {selectedCount > 0 && (
        <div className="flex items-center gap-2 text-sm">
          <span>{t("codex.connections.filterActive")}</span>
          <button
            type="button"
            className="underline"
            onClick={() => onChange({})}
          >
            {t("codex.connections.filterClear")}
          </button>
        </div>
      )}
      {fields.includes("names") &&
        field(
          "codex.connections.filterName",
          labels,
          value.names,
          "names",
          (item) => item,
        )}
      {fields.includes("directions") &&
        field(
          "codex.connections.filterDirection",
          directions,
          value.directions,
          "directions",
          (item) =>
            t(
              `codex.connections.${{ forward: "dirForward", reverse: "dirReverse", symmetric: "dirNone" }[item]}`,
            ),
        )}
      {fields.includes("kinds") &&
        field(
          "codex.connections.filterKind",
          kinds,
          value.kinds,
          "kinds",
          (item) =>
            t(`codex.connections.kind${item[0].toUpperCase()}${item.slice(1)}`),
        )}
      {fields.includes("evidence") &&
        value.evidenceRelationIds &&
        field(
          "codex.connections.filterEvidence",
          ["recorded", "unrecorded"],
          value.evidence,
          "evidence",
          (item) =>
            item === "recorded"
              ? t("codex.connections.filterRecorded")
              : t("codex.connections.filterUnrecorded"),
        )}
      {fields.includes("categories") &&
        categories.length > 0 &&
        field(
          "codex.connections.classify.category",
          [...categories, null],
          value.categories,
          "categories",
          (item) => {
            const ungrouped = t("codex.connections.classify.ungrouped");
            if (item === ungrouped)
              return (
                <>
                  <span className="sr-only">
                    {t("codex.connections.classify.category")}{" "}
                  </span>
                  <q>{item}</q>
                </>
              );
            return item ?? ungrouped;
          },
        )}
    </section>
  );
}
