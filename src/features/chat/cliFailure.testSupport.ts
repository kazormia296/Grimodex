export const cliFailureCases = [
  [
    "ja",
    "CLI_CODEX_SETTINGS_UNSUPPORTED",
    "Codex の設定に、送り先が変わり得る指定や対応していない指定があるため、送信できません。",
    "codex",
    "gpt-5",
  ],
  [
    "en",
    "CLI_CODEX_SETTINGS_UNSUPPORTED",
    "Can't send: your Codex settings include options that could change where data goes or that aren't supported.",
    "codex",
    "gpt-5",
  ],
  [
    "ja",
    "CLI_CODEX_SIGN_IN_REQUIRED",
    "Codex のログイン情報が見つからないため、送信できません。端末で codex login を実行してください。",
    "codex",
    "gpt-5",
  ],
  [
    "en",
    "CLI_CODEX_SIGN_IN_REQUIRED",
    "Can't send: no Codex sign-in was found. Run codex login in a terminal.",
    "codex",
    "gpt-5",
  ],
  [
    "ja",
    "CLI_CLAUDE_MANAGED_MCP",
    "管理者が MCP を設定している環境では、Claude Code での送信に対応していません。",
    "claude",
    "sonnet",
  ],
  [
    "en",
    "CLI_CLAUDE_MANAGED_MCP",
    "Sending with Claude Code isn't supported where an administrator manages MCP servers.",
    "claude",
    "sonnet",
  ],
] as const;
