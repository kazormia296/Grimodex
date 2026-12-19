export const codexFailureCases = [
  [
    "ja",
    "CLI_CODEX_SETTINGS_UNSUPPORTED",
    "Codex の設定に、送り先が変わり得る指定や対応していない指定があるため、送信できません。",
  ],
  [
    "en",
    "CLI_CODEX_SETTINGS_UNSUPPORTED",
    "Can't send: your Codex settings include options that could change where data goes or that aren't supported.",
  ],
  [
    "ja",
    "CLI_CODEX_SIGN_IN_REQUIRED",
    "Codex のログイン情報が見つからないため、送信できません。端末で codex login を実行してください。",
  ],
  [
    "en",
    "CLI_CODEX_SIGN_IN_REQUIRED",
    "Can't send: no Codex sign-in was found. Run codex login in a terminal.",
  ],
] as const;
