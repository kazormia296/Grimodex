import { useId } from "react";
import { useTranslation } from "react-i18next";

interface RelationNamesProps {
  title: string;
  names: readonly string[];
  omitted: ReadonlySet<string>;
  disabled: boolean;
  onChange: (name: string, omit: boolean) => void;
}

export function RelationNames({
  title,
  names,
  omitted,
  disabled,
  onChange,
}: RelationNamesProps) {
  const { t } = useTranslation();
  const prefix = useId();
  if (!names.length) return null;
  return (
    <fieldset className="min-w-0 space-y-1" disabled={disabled}>
      <legend className="font-medium">{title}</legend>
      <ul className="divide-y divide-border rounded-md border border-border">
        {names.map((name, i) => (
          <li key={name}>
            <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 hover:bg-muted">
              <bdi
                className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
                id={prefix + "-name-" + i}
              >
                {name}
              </bdi>
              <span className="flex shrink-0 items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  checked={omitted.has(name)}
                  disabled={disabled}
                  aria-labelledby={
                    prefix + "-omit-" + i + " " + prefix + "-name-" + i
                  }
                  onChange={(event) => onChange(name, event.target.checked)}
                />
                <span id={prefix + "-omit-" + i}>
                  {t("codex.connections.classify.omit")}
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
