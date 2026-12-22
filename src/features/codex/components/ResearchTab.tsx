import { useTranslation } from "react-i18next";
import { CodexContentEditor } from "./CodexContentEditor";

interface ResearchTabProps {
  notes: string;
  onNotesChange: (notes: string) => void;
  /** 進むと、editor を `notes` から作り直す（再読み込みと下書きの戻し）。 */
  reloadToken?: number;
  /** 別窓が同一 entry を編集中 → notes も read-only（advisory lock）。 */
  readOnly?: boolean;
}

export function ResearchTab({
  notes,
  onNotesChange,
  reloadToken = 0,
  readOnly = false,
}: ResearchTabProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3">
      <div>
        <label className="mb-1 block text-xs font-medium">
          {t("codex.research.notesLabel")}
          <span className="ml-1 text-[10px] text-muted-foreground">
            ({t("codex.research.notInContext")})
          </span>
        </label>
        <CodexContentEditor
          key={reloadToken}
          basic
          content={notes}
          onContentChange={onNotesChange}
          readOnly={readOnly}
        />
      </div>
    </div>
  );
}
