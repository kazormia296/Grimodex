import { useTranslation } from "react-i18next";
import {
  AI_IMPORT_ROLES,
  type AiImportEncoding,
  type AiImportRoleChoice,
  type AiImportSource,
} from "./aiImportTypes";

const ENCODING_LABEL: Partial<Record<AiImportEncoding, string>> = {
  shift_jis: " · Shift_JIS",
  "windows-1252": " · Windows-1252",
};
/** Shows whether the guessed encoding reads correctly. */
const SAMPLE_CHARS = 60;

const CHOICES: readonly AiImportRoleChoice[] = ["auto", ...AI_IMPORT_ROLES];

/** Everything that would leave this computer, before anything does. */
export function AiImportConfirmStep({
  source,
  excluded,
  roles,
  sends,
  recipients,
  language,
  onToggle,
  onRole,
  onLanguage,
}: {
  source: AiImportSource;
  excluded: ReadonlySet<string>;
  roles: ReadonlyMap<string, AiImportRoleChoice>;
  sends: number;
  recipients: readonly string[];
  language: "ja" | "en";
  onToggle: (key: string) => void;
  onRole: (key: string, role: AiImportRoleChoice) => void;
  onLanguage: (language: "ja" | "en") => void;
}) {
  const { t } = useTranslation();
  const chosen = source.files.filter(({ key }) => !excluded.has(key));
  return (
    <>
      <div className="space-y-1 rounded-md border border-border p-3 text-sm">
        <p className="font-medium">{t("import.ai.confirmTitle")}</p>
        <p className="text-muted-foreground" data-testid="ai-import-summary">
          {t("import.ai.confirmSummary", {
            files: chosen.length,
            chars: chosen
              .filter(({ key }) => roles.get(key) !== "ignore")
              .reduce((sum, { charCount }) => sum + charCount, 0)
              .toLocaleString(),
            sends,
          })}
        </p>
        <p className="text-muted-foreground">
          {t("import.ai.recipient", { recipient: recipients.join(", ") })}
        </p>
        <p className="text-xs text-muted-foreground">
          {t("import.ai.confirmNote")}
        </p>
      </div>
      <label className="flex items-center gap-2 text-sm">
        {t("import.ai.language")}
        <select
          className="rounded border border-border bg-background px-1 py-0.5 text-sm"
          value={language}
          onChange={(event) =>
            onLanguage(event.target.value === "en" ? "en" : "ja")
          }
        >
          <option value="ja">{t("import.ai.languageJa")}</option>
          <option value="en">{t("import.ai.languageEn")}</option>
        </select>
      </label>
      <ul className="space-y-1 text-sm">
        {source.files.map((file) => (
          <li key={file.key}>
            <div className="flex items-center gap-2">
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input
                  type="checkbox"
                  checked={!excluded.has(file.key)}
                  onChange={() => onToggle(file.key)}
                />
                <span className="min-w-0 truncate" title={file.path}>
                  {file.path}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t("import.ai.chars", {
                    chars: file.charCount.toLocaleString(),
                  })}
                  {ENCODING_LABEL[file.encoding]}
                </span>
              </label>
              <select
                aria-label={t("import.ai.roleOf", { path: file.path })}
                className="shrink-0 rounded border border-border bg-background px-1 py-0.5 text-xs"
                disabled={excluded.has(file.key)}
                value={roles.get(file.key) ?? "auto"}
                onChange={(event) =>
                  onRole(file.key, event.target.value as AiImportRoleChoice)
                }
              >
                {CHOICES.map((role) => (
                  <option key={role} value={role}>
                    {t(`import.ai.role.${role}`)}
                  </option>
                ))}
              </select>
            </div>
            {ENCODING_LABEL[file.encoding] && (
              <p className="truncate pl-6 text-xs text-muted-foreground">
                {t("import.ai.encodingCheck", {
                  text: (
                    file.lines.find((line) => /\P{ASCII}/u.test(line)) ?? ""
                  )
                    .trim()
                    .slice(0, SAMPLE_CHARS),
                })}
              </p>
            )}
          </li>
        ))}
      </ul>
      {source.skipped.length > 0 && (
        <details className="text-xs text-muted-foreground">
          <summary>
            {t("import.ai.skipped", { count: source.skipped.length })}
          </summary>
          <ul className="mt-1 space-y-0.5 pl-4">
            {source.skipped.map(({ path, reason }) => (
              <li key={path} className="break-all">
                {path}: {t(`import.ai.skipReason.${reason}`)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
