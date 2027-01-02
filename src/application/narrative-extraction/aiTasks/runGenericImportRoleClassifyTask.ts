import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { aiAuditContextForOperation } from "@/features/ai-audit/projectScope";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts";
import type { ImportRoleClassifyParams } from "@/prompts/shared/importMaterial";
import { blockNarrativeAiTask } from "./narrativeAiTaskGuard";
import type {
  GenericImportReply,
  GenericImportTaskInput,
} from "./genericImportTaskTypes";

export const GENERIC_IMPORT_ROLE_CLASSIFY_PATH =
  "generic_import_role_classify" as const;

/** Ask what each file is, from its opening and closing excerpt. */
export async function runGenericImportRoleClassifyTask(
  input: GenericImportTaskInput<ImportRoleClassifyParams>,
): Promise<GenericImportReply> {
  await ensurePromptsForLanguage(input.language);
  if (!input.canSend() || blockNarrativeAiTask()) return { status: "not-sent" };

  const prompt = getPromptCatalog(
    input.language,
  ).genericImport.buildRoleClassifyPrompt(input.params);
  const ov = resolveRoleSendOverride(GENERIC_IMPORT_ROLE_CLASSIFY_PATH);
  const response = await sendChatMessageWithThinking(
    [{ role: "user", content: prompt }],
    {
      ...aiAuditContextForOperation(
        input.authority,
        GENERIC_IMPORT_ROLE_CLASSIFY_PATH,
      ),
      pathId: "generic_import_role_classify",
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
    surface: GENERIC_IMPORT_ROLE_CLASSIFY_PATH,
    model: ov.model,
    provider: ov.provider,
    tokensIn: response.inputTokens,
    tokensOut: response.outputTokens,
    projectId: input.authority.projectId,
    metadata: { pathId: GENERIC_IMPORT_ROLE_CLASSIFY_PATH },
  });
  return { status: "replied", text: response.text, model: ov.model };
}
