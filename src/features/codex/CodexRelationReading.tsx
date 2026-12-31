import { useTranslation } from "react-i18next";

interface CodexRelationReadingProps {
  readonly from: string;
  readonly to: string;
  readonly label: string;
}

export function CodexRelationReading({
  from,
  to,
  label,
}: CodexRelationReadingProps) {
  const { t } = useTranslation();
  const trimmed = label.trim();
  if (!from || !to || !trimmed) return null;

  const reading = t("codex.relation.reading", { from, to, label: trimmed });
  return (
    <p className="truncate text-xs text-foreground" title={reading}>
      {reading}
    </p>
  );
}
