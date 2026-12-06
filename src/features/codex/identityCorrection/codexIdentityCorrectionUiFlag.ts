/**
 * Product gate for the author-facing identity-correction ("learned rules") UI:
 * the rule list with retraction, and later the "remember" and re-pick controls.
 *
 * Closed by default (M3 / 追記 49: the screens are built behind a closed switch and
 * opened only after the remaining pre-release work). Setting the Vite env
 * `VITE_CODEX_IDENTITY_CORRECTION_UI` to `true` or `1` opens it for a build.
 * This flag only gates the author's screens; the rule store and the review-screen
 * indicators (rule-bound, rule-changed, conflict) do not depend on it.
 */
export const CODEX_IDENTITY_CORRECTION_UI_ENV =
  "VITE_CODEX_IDENTITY_CORRECTION_UI" as const;

export function isCodexIdentityCorrectionUiEnabled(
  env: ImportMetaEnv | Record<string, unknown> = import.meta.env,
): boolean {
  const named = env[CODEX_IDENTITY_CORRECTION_UI_ENV];
  return named === true || named === "true" || named === "1";
}
