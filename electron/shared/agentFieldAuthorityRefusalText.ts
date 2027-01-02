export function fieldAuthorityRefusalText(
  message: string,
  language: string,
): string | null {
  if (!message.includes("NEX_FIELD_AUTHORITY_DENIED")) return null;
  return language.startsWith("ja")
    ? "AI からは変えられない項目があるため、この書き換えは反映していません。"
    : "This change was not applied because it includes an item that AI cannot change.";
}
