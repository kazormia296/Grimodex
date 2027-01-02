import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { aiAuditContextForOperation } from "@/features/ai-audit/projectScope";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts";
import type { ImportExtractParams } from "@/prompts/shared/importMaterial";
import { blockNarrativeAiTask } from "./narrativeAiTaskGuard";
import type {
  GenericImportReply,
  GenericImportTaskInput,
} from "./genericImportTaskTypes";

export const GENERIC_IMPORT_CUSTOM_EXTRACT_PATH =
  "generic_import_custom_extract" as const;

/** Ask for Codex, note, snippet and scene candidates in one chunk of a file. */
export async function runGenericImportCustomExtractTask(
  input: GenericImportTaskInput<ImportExtractParams>,
): Promise<GenericImportReply> {
  await ensurePromptsForLanguage(input.language);
  if (!input.canSend() || blockNarrativeAiTask()) return { status: "not-sent" };

  const prompt = getPromptCatalog(
    input.language,
  ).genericImport.buildExtractPrompt(input.params);
  const ov = resolveRoleSendOverride(GENERIC_IMPORT_CUSTOM_EXTRACT_PATH);
  const response = await sendChatMessageWithThinking(
    [{ role: "user", content: prompt }],
    {
      ...aiAuditContextForOperation(
        input.authority,
        GENERIC_IMPORT_CUSTOM_EXTRACT_PATH,
      ),
      pathId: "generic_import_custom_extract",
    },
    undefined,
    undefined,
    ov.apiVariant,
    undefined,
    ov.model,
    ov.provider,
    ov.endpointId,
    undefined,
    undefined,
    undefined,
    undefined,
    // The author was shown how many sends there are, so none is repeated.
    true,
  );
  void recordAiUsage({
    surface: GENERIC_IMPORT_CUSTOM_EXTRACT_PATH,
    model: ov.model,
    provider: ov.provider,
    tokensIn: response.inputTokens,
    tokensOut: response.outputTokens,
    projectId: input.authority.projectId,
    metadata: { pathId: GENERIC_IMPORT_CUSTOM_EXTRACT_PATH },
  });
  return { status: "replied", text: response.text, model: ov.model };
}
