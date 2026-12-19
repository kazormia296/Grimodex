import i18next from "@/lib/i18n";

export function cliFailureText(message: string): string | null {
  if (message === "CLI_CODEX_SETTINGS_UNSUPPORTED")
    return i18next.t("chat.codexSettingsUnsupported");
  if (message === "CLI_CODEX_SIGN_IN_REQUIRED")
    return i18next.t("chat.codexSignInRequired");
  if (message === "CLI_CLAUDE_MANAGED_MCP")
    return i18next.t("chat.claudeManagedMcp");
  return null;
}
