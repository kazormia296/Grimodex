import i18next from "@/lib/i18n";
import { cliFailureKeys } from "./cliFailureText";

cliFailureKeys.set(
  "CLI_CODEX_SETTINGS_UNSUPPORTED",
  "chat.codexSettingsUnsupported",
);
cliFailureKeys.set("CLI_CODEX_SIGN_IN_REQUIRED", "chat.codexSignInRequired");
cliFailureKeys.set("CLI_CLAUDE_MANAGED_MCP", "chat.claudeManagedMcp");
cliFailureKeys.set("CLI_OPENCODE_UNSUPPORTED", "chat.opencodeUnsupported");
cliFailureKeys.set(
  "CLI_CODEX_FEATURES_UNVERIFIED",
  "chat.codexFeaturesUnverified",
);
cliFailureKeys.set("CLI_CODEX_STOP_UNCONFIRMED", "chat.codexStopUnconfirmed");

for (const [language, chat] of Object.entries({
  ja: {
    opencodeUnsupported: "この版では、OpenCode での送信に対応していません。",
    claudeManagedMcp:
      "管理者が MCP を設定している環境では、Claude Code での送信に対応していません。",
    codexSettingsUnsupported:
      "Codex の設定に、送り先が変わり得る指定や対応していない指定があるため、送信できません。",
    codexSignInRequired:
      "Codex のログイン情報が見つからないため、送信できません。端末で codex login を実行してください。",
    codexFeaturesUnverified:
      "Codex の機能の一覧を確かめられないため、送信できません。Codex CLI の版を確かめて、もう一度お試しください。",
    codexStopUnconfirmed:
      "前の Codex の停止を確認できないため、送信できません。アプリを再起動してください。",
  },
  en: {
    opencodeUnsupported:
      "Sending with OpenCode isn't supported in this version.",
    claudeManagedMcp:
      "Sending with Claude Code isn't supported where an administrator manages MCP servers.",
    codexSettingsUnsupported:
      "Can't send: your Codex settings include options that could change where data goes or that aren't supported.",
    codexSignInRequired:
      "Can't send: no Codex sign-in was found. Run codex login in a terminal.",
    codexFeaturesUnverified:
      "Can't send: the Codex feature list couldn't be confirmed. Check your Codex CLI version, then try again.",
    codexStopUnconfirmed:
      "The previous Codex process could not be confirmed to have stopped, so nothing was sent. Restart the app.",
  },
})) {
  i18next.addResourceBundle(language, "translation", { chat }, true, false);
}
