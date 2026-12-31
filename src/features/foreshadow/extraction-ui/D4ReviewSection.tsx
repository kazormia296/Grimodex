import { useTranslation } from "react-i18next";
import type { D4ReviewView } from "@/application/narrative-extraction/d4ForeshadowReview";
import { buildUnreadableProposalRows } from "@/application/narrative-extraction/d4UnreadableProposalRows";
import { ForeshadowExtractionReview } from "./ForeshadowExtractionReview";

interface Props {
  view: D4ReviewView;
  onDiscard: (proposalId: string) => void;
  disabled?: boolean;
}

export function D4ReviewSection({ view, onDiscard, disabled }: Props) {
  const { t, i18n } = useTranslation();
  const { proposals, dropped, sceneNames } = view;
  const { count, rows } = buildUnreadableProposalRows(
    view.unreadable,
    i18n.language.startsWith("en") ? "en" : "ja",
  );
  if (!count && !dropped.length && !proposals.length) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-xs [overflow-wrap:anywhere]">
      {count > 0 && (
        <div className="rounded border border-destructive/40 bg-destructive/10 p-2">
          <p role="status">
            {t("narrativeMaintenance.unreadableProposal.count", { count })}
          </p>
          <ul>
            {rows.map((row) => (
              <li
                key={row.proposalId}
                className="flex flex-wrap justify-between gap-1"
              >
                {row.reason}
                <button
                  type="button"
                  disabled={disabled}
                  className="underline"
                  onClick={() => {
                    if (window.confirm(row.discardConfirmation))
                      onDiscard(row.proposalId);
                  }}
                >
                  {row.discardLabel}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {dropped.length > 0 && (
        <div className="rounded border border-border bg-muted/50 p-2">
          <p role="status">
            {t("narrativeMaintenance.droppedItems.count", {
              count: dropped.length,
            })}
          </p>
          <p>{t("narrativeMaintenance.droppedItems.hint")}</p>
          <ul>
            {dropped.map(({ sceneName, reasonKey }, i) => (
              <li key={i}>
                {sceneName && `${sceneName} `}
                {t(reasonKey)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {proposals.length > 0 && (
        <section>
          <h3 className="mb-1 font-medium">
            {t("narrativeMaintenance.foreshadowProposals")}
          </h3>
          <ForeshadowExtractionReview
            proposals={proposals}
            documentLabel={(ref) => sceneNames.get(ref) ?? ref}
          />
        </section>
      )}
    </div>
  );
}
