import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { getTypeLabel } from "@/features/chat/utils/typeLabels";
import { listScenes, rangeLines, sceneLines } from "./aiImportPartition";
import {
  editCandidate,
  toggleCandidates,
  type AiImportReview,
} from "./aiImportReview";
import {
  AI_IMPORT_CODEX_TYPES,
  type AiImportCodexType,
  type AiImportFile,
  type AiImportLineRange,
  type AiImportTextCandidate,
  type AiImportTreeItem,
} from "./aiImportTypes";

const PREVIEW_CHARS = 2_000;
const FIELD =
  "min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-sm hover:border-border focus:border-border";

/** Every candidate, with the original characters it would save. */
export function AiImportReviewStep({
  review,
  files,
  onChange,
}: {
  review: AiImportReview;
  files: readonly AiImportFile[];
  onChange: (review: AiImportReview) => void;
}) {
  const { t } = useTranslation();
  const { result, unselected, edits } = review;
  const fileOf = (key: string): AiImportFile =>
    files.find((file) => file.key === key)!;

  function section(
    kind: "scenes" | "codex" | "notes" | "snippets" | "threads" | "foreshadows",
    ids: readonly string[],
    children: ReactNode,
  ) {
    if (ids.length === 0) return null;
    const count = ids.filter((id) => !unselected.has(id)).length;
    return (
      <section
        className="rounded-md border border-border p-3"
        aria-label={t(`import.ai.kind.${kind}`)}
      >
        <label className="mb-2 flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={count === ids.length}
            ref={(input) => {
              if (input) input.indeterminate = count > 0 && count < ids.length;
            }}
            onChange={() =>
              onChange(toggleCandidates(review, ids, count < ids.length))
            }
          />
          {t(`import.ai.kind.${kind}`)}
          <span className="text-xs font-normal text-muted-foreground">
            {t("import.ai.selectedCount", { count, total: ids.length })}
          </span>
        </label>
        {children}
      </section>
    );
  }

  function row(
    id: string,
    title: string,
    source: string,
    original: string,
    extra?: ReactNode,
  ) {
    return (
      <>
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            aria-label={t("import.ai.include", { title })}
            checked={!unselected.has(id)}
            onChange={() =>
              onChange(toggleCandidates(review, [id], unselected.has(id)))
            }
          />
          <input
            className={FIELD}
            aria-label={t("import.ai.titleOf", { title })}
            value={edits.get(id)?.title ?? title}
            onChange={(event) =>
              onChange(editCandidate(review, id, { title: event.target.value }))
            }
          />
          {extra}
        </div>
        <details className="pl-6 text-xs text-muted-foreground">
          <summary className="truncate">{source}</summary>
          {original && (
            <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap rounded bg-muted p-2">
              {original.length > PREVIEW_CHARS
                ? `${original.slice(0, PREVIEW_CHARS)}…`
                : original}
            </p>
          )}
        </details>
      </>
    );
  }

  function sourceLabel(range: {
    fileKey: string;
    startLine: number;
    endLine: number;
  }): string {
    return t("import.ai.source", {
      path: fileOf(range.fileKey).path,
      start: range.startLine,
      end: range.endLine,
    });
  }

  function treeItems(items: readonly AiImportTreeItem[]): ReactNode {
    return (
      <ul className="space-y-1">
        {items.map((item) => (
          <li key={item.id}>
            {item.kind === "folder" ? (
              <>
                <p className="text-sm font-medium">{item.title}</p>
                <div className="pl-4">{treeItems(item.children)}</div>
              </>
            ) : (
              row(
                item.id,
                item.title,
                sourceLabel(item.range),
                sceneLines(fileOf(item.range.fileKey), item).join("\n"),
              )
            )}
          </li>
        ))}
      </ul>
    );
  }

  function textItems(items: readonly AiImportTextCandidate[]): ReactNode {
    return (
      <ul className="space-y-1">
        {items.map((item) => (
          <li key={item.id}>
            {row(
              item.id,
              item.title,
              sourceLabel(item.range),
              rangeLines(fileOf(item.range.fileKey), item.range).join("\n"),
              item.wholeFile && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {result.roles.get(item.range.fileKey) === "ignore" &&
                    !result.authorIgnored.has(item.range.fileKey) &&
                    `${t("import.ai.skippedByAi")} · `}
                  {t("import.ai.wholeFile", {
                    chars: (
                      result.uncoveredChars.get(item.range.fileKey) ?? 0
                    ).toLocaleString(),
                  })}
                </span>
              ),
            )}
          </li>
        ))}
      </ul>
    );
  }

  const originalOf = (ranges: readonly AiImportLineRange[]): string =>
    ranges
      .map((range) => rangeLines(fileOf(range.fileKey), range).join("\n"))
      .join("\n\n");

  const scenes = new Map(
    listScenes(result.tree)
      .filter(({ id }) => !unselected.has(id))
      .map(({ id, title }) => [id, edits.get(id)?.title?.trim() || title]),
  );
  /** The name of the scene a link goes to, or null when it is not saved. */
  const linkedScene = (id: string | null): string | null =>
    (id && scenes.get(id)) ?? null;

  const ids = (items: readonly { id: string }[]): string[] =>
    items.map(({ id }) => id);

  return (
    <>
      {section("scenes", ids(listScenes(result.tree)), treeItems(result.tree))}
      {section(
        "codex",
        ids(result.codex),
        <ul className="space-y-2">
          {result.codex.map((entry) => (
            <li key={entry.id}>
              {row(
                entry.id,
                entry.name,
                [
                  ...new Set(
                    entry.evidence.map(({ fileKey }) => fileOf(fileKey).path),
                  ),
                ].join(", "),
                entry.sources
                  .map((range) =>
                    rangeLines(fileOf(range.fileKey), range).join("\n"),
                  )
                  .join("\n"),
                <select
                  aria-label={t("import.ai.typeOf", { title: entry.name })}
                  className="shrink-0 rounded border border-border bg-background px-1 py-0.5 text-xs"
                  value={edits.get(entry.id)?.type ?? entry.type}
                  onChange={(event) =>
                    onChange(
                      editCandidate(review, entry.id, {
                        type: event.target.value as AiImportCodexType,
                      }),
                    )
                  }
                >
                  {AI_IMPORT_CODEX_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {getTypeLabel(type)}
                    </option>
                  ))}
                </select>,
              )}
              <div className="space-y-1 pl-6">
                {entry.aliases.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t("import.ai.aliases", {
                      aliases: entry.aliases.join(", "),
                    })}
                  </p>
                )}
                {entry.description && (
                  <p className="whitespace-pre-wrap text-xs">
                    <span className="mr-1 rounded bg-muted px-1 text-muted-foreground">
                      {t("import.ai.aiWritten")}
                    </span>
                    {entry.description}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>,
      )}
      {section(
        "threads",
        ids(result.threads),
        <ul className="space-y-2">
          {result.threads.map((thread) => (
            <li key={thread.id}>
              {row(
                thread.id,
                thread.name,
                thread.sources.map(sourceLabel).join(", "),
                originalOf(thread.sources),
              )}
              <ul className="space-y-0.5 pl-6 text-xs text-muted-foreground">
                {thread.steps.map((step, index) => {
                  const scene = linkedScene(step.sceneId);
                  return (
                    <li key={index}>
                      {t(
                        scene === null
                          ? "import.ai.story.placeUnlinked"
                          : "import.ai.story.placeLinked",
                        {
                          phase: t(`plotThread.phaseType.${step.phase}`),
                          place: step.place || t("import.ai.story.placeNone"),
                          scene: scene ?? "",
                        },
                      )}
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>,
      )}
      {section(
        "foreshadows",
        ids(result.foreshadows),
        <ul className="space-y-2">
          {result.foreshadows.map((foreshadow) => (
            <li key={foreshadow.id}>
              {row(
                foreshadow.id,
                foreshadow.title,
                foreshadow.sources.map(sourceLabel).join(", "),
                originalOf(foreshadow.sources),
              )}
              <div className="space-y-0.5 pl-6 text-xs text-muted-foreground">
                {(["setup", "payoff"] as const).map((side) => {
                  const quote = foreshadow[side];
                  if (!quote) return null;
                  const scene = linkedScene(quote.sceneId);
                  return (
                    <p key={side}>
                      {t(
                        `import.ai.story.${side}${scene === null ? "Unlinked" : "Linked"}`,
                        { quote: quote.text, scene: scene ?? "" },
                      )}
                    </p>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>,
      )}
      {section("notes", ids(result.notes), textItems(result.notes))}
      {section("snippets", ids(result.snippets), textItems(result.snippets))}
    </>
  );
}
