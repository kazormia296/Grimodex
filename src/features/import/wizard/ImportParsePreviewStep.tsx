import { useTranslation } from "react-i18next";
import type { MarkdownParseResult } from "../markdownParser";
import type { ImportDiagnostic } from "../core/importDiagnostics";
import type { ImportSourcePackageDraft } from "../core/importSourcePackage";

interface Props {
  readonly draft: ImportSourcePackageDraft | null;
  readonly diagnostics: readonly ImportDiagnostic[];
}

export interface MarkdownPreview extends MarkdownParseResult {
  readonly fileName?: string;
}

interface MarkdownProps {
  readonly markdown: MarkdownPreview;
  readonly folderCount: number;
  readonly sceneCount: number;
}

function previewLine(line: string) {
  const text = line
    .replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ")
    .trim();
  const head = /^.{0,80}/su.exec(text)![0];
  return head.length < text.length ? `${head}…` : text;
}

export function ImportParsePreviewStep(props: Props | MarkdownProps) {
  const { t } = useTranslation();
  if ("markdown" in props) {
    const { markdown, folderCount, sceneCount } = props;
    const excerpt = markdown.prefaceLines?.map(previewLine).join(" ");
    const fileName = markdown.fileName?.replace(/<\/?[a-z][^<>]*>/gi, "");
    return (
      <div className="rounded-md border border-border p-4 text-sm">
        <p className="mb-2 font-medium">{t("import.preview")}</p>
        <ul className="space-y-1 text-muted-foreground">
          <li>
            {t("import.kakuyomu.title")}: {markdown.projectTitle}
          </li>
          <li>
            {t("import.chapters")}: {folderCount}
          </li>
          <li>
            {t("import.scenes")}: {sceneCount}
          </li>
        </ul>
        {markdown.prefaceLines && (
          <div
            role="note"
            className="mt-2 space-y-1 text-xs [overflow-wrap:anywhere]"
          >
            <p className="text-amber-600 dark:text-amber-400">
              {t("import.markdown.prefaceNotice")}
            </p>
            {excerpt && (
              <p className="text-muted-foreground">
                {fileName && <bdi>{previewLine(fileName)}: </bdi>}
                <bdi>{excerpt}</bdi>
              </p>
            )}
          </div>
        )}
      </div>
    );
  }

  const { draft, diagnostics } = props;
  return (
    <section
      className="flex flex-col gap-3"
      data-testid="import-wizard-parse-preview-step"
    >
      {!draft ? (
        <p className="text-sm text-muted-foreground">
          解析結果はまだありません。
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <dt className="text-muted-foreground">ノード</dt>
              <dd>{draft.nodes.length}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">ドキュメント</dt>
              <dd>{draft.documents.length}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Codex</dt>
              <dd>{draft.structure.codexEntries.length}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">スニペット</dt>
              <dd>{draft.structure.snippets.length}</dd>
            </div>
          </dl>
          {diagnostics.length > 0 && (
            <ul className="max-h-32 overflow-y-auto rounded border border-border p-2 text-xs">
              {diagnostics.map((d, index) => (
                <li
                  key={`${d.code}-${index}`}
                  className="text-muted-foreground"
                >
                  [{d.severity}] {d.message}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
