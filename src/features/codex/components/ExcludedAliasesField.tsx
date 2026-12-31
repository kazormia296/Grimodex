import { useTranslation } from "react-i18next";
import { AliasesField } from "./AliasesField";

interface ExcludedAliasesFieldProps<T> {
  excludedAliases: string[];
  values?: (T | string)[] | null;
  onChange: (excludedAliases: (T | string)[]) => void;
}

export function ExcludedAliasesField<T = string>({
  excludedAliases,
  values,
  onChange,
}: ExcludedAliasesFieldProps<T>) {
  const { t } = useTranslation();
  return (
    <AliasesField
      label={t("codex.tracking.excludedLabel")}
      aliases={excludedAliases}
      values={values}
      onChange={onChange}
      fieldId="excluded-aliases"
    />
  );
}
