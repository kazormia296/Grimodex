import type { PathCheck } from "./checkRelationPathForChat";
import type { ChatRelationPathAttachment as Attachment } from "./relationPathAttachment";
import { useRelationPathAttachmentStore } from "./relationPathAttachmentStore";

function buildAttachment(
  entryIds: readonly string[],
  check: PathCheck,
  target: Attachment["target"],
): Omit<Attachment, "id" | "resend"> | Exclude<PathCheck["kind"], "ok"> {
  if (check.kind !== "ok") return check.kind;
  return {
    entryIds: [...entryIds],
    shownText: check.shownText,
    shownDecisions: check.shownDecisions,
    target: { ...target },
  };
}

export function offerRelationPath(
  entryIds: readonly string[],
  check: PathCheck,
  target: Attachment["target"],
): PathCheck["kind"] {
  const result = buildAttachment(entryIds, check, target);
  if (typeof result === "string") return result;
  useRelationPathAttachmentStore.getState().offer({
    id: crypto.randomUUID(),
    ...result,
  });
  return "ok";
}
