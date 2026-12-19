import i18next from "@/lib/i18n";

for (const [language, chat] of Object.entries({
  ja: {
    claudeManagedMcp:
      "管理者が MCP を設定している環境では、Claude Code での送信に対応していません。",
    codexSettingsUnsupported:
      "Codex の設定に、送り先が変わり得る指定や対応していない指定があるため、送信できません。",
    codexSignInRequired:
      "Codex のログイン情報が見つからないため、送信できません。端末で codex login を実行してください。",
  },
  en: {
    claudeManagedMcp:
      "Sending with Claude Code isn't supported where an administrator manages MCP servers.",
    codexSettingsUnsupported:
      "Can't send: your Codex settings include options that could change where data goes or that aren't supported.",
    codexSignInRequired:
      "Can't send: no Codex sign-in was found. Run codex login in a terminal.",
  },
})) {
  i18next.addResourceBundle(language, "translation", { chat }, true, false);
}
