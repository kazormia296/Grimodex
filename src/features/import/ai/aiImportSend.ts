import type { TFunction } from "i18next";
import {
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
  type AiOperationAuthority,
} from "@/features/ai-audit/projectScope";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  GENERIC_IMPORT_CUSTOM_EXTRACT_PATH,
  runGenericImportCustomExtractTask,
} from "@/application/narrative-extraction/aiTasks/runGenericImportCustomExtractTask";
import {
  GENERIC_IMPORT_DOCUMENT_PARTITION_PATH,
  runGenericImportDocumentPartitionTask,
} from "@/application/narrative-extraction/aiTasks/runGenericImportDocumentPartitionTask";
import {
  GENERIC_IMPORT_ROLE_CLASSIFY_PATH,
  runGenericImportRoleClassifyTask,
} from "@/application/narrative-extraction/aiTasks/runGenericImportRoleClassifyTask";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { getProviderLabel } from "@/features/chat/providerLabels";
import type { AiProvider } from "@/features/chat/types";
import { useAiSettingsStore } from "@/features/chat/store";
import type { AiImportReply, AiImportSendPort } from "./aiImportRun";

/** Captured when the author presses start. Policy and audit belong to it. */
export function captureAiImportAuthority(): AiOperationAuthority {
  return captureAiOperationAuthority(getCurrentProjectId(), "ai-import");
}

export function isAiImportAuthorityCurrent(
  authority: AiOperationAuthority,
): boolean {
  try {
    assertAiOperationAuthorityCurrent(authority, getCurrentProjectId());
    return true;
  } catch {
    return false;
  }
}

/** Every AI the three steps would use, as the author named it in settings. */
export function aiImportRecipients(t: TFunction): string[] {
  const settings = useAiSettingsStore.getState().settings;
  const names = [
    GENERIC_IMPORT_ROLE_CLASSIFY_PATH,
    GENERIC_IMPORT_DOCUMENT_PARTITION_PATH,
    GENERIC_IMPORT_CUSTOM_EXTRACT_PATH,
  ].map((path) => {
    const override = resolveRoleSendOverride(path);
    const provider = override.provider ?? settings?.provider;
    const label = provider ? getProviderLabel(provider as AiProvider, t) : "";
    return [label, override.model ?? settings?.model]
      .filter(Boolean)
      .join(" / ");
  });
  return [...new Set(names)].filter(Boolean);
}

export function createAiImportSendPort(options: {
  readonly language: "ja" | "en";
  readonly authority: AiOperationAuthority;
  readonly isCancelled: () => boolean;
}): AiImportSendPort {
  const { language, authority } = options;
  const canSend = (): boolean =>
    !options.isCancelled() && isAiImportAuthorityCurrent(authority);
  const withModel = (reply: AiImportReply): AiImportReply =>
    reply.status === "replied"
      ? {
          ...reply,
          model:
            reply.model ??
            useAiSettingsStore.getState().settings?.model ??
            null,
        }
      : reply;
  return {
    classify: async (params) =>
      withModel(
        await runGenericImportRoleClassifyTask({
          language,
          params,
          authority,
          canSend,
        }),
      ),
    partition: async (params) =>
      withModel(
        await runGenericImportDocumentPartitionTask({
          language,
          params,
          authority,
          canSend,
        }),
      ),
    extract: async (params) =>
      withModel(
        await runGenericImportCustomExtractTask({
          language,
          params,
          authority,
          canSend,
        }),
      ),
  };
}
