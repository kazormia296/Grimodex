import { deleteAuthorityRefusalText } from "../shared/agentDeleteRefusalText.js";

export async function runMastraWriteForAgent(
  command: string,
  language: string,
  run: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    if (command === "agent_event_delete") {
      const message = error instanceof Error ? error.message : String(error);
      const refusal = deleteAuthorityRefusalText(message, language);
      // eslint-disable-next-line preserve-caught-error -- 道具には固定の文だけを渡す。
      if (refusal !== null) throw new Error(refusal);
    }
    throw error;
  }
}
