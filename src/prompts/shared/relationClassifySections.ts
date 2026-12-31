// 区画の印を JSON のエスケープで表し、読み取り時に元の表記を保つ。
export function relationClassifySections(
  relationNames: readonly string[],
  existingCategories: readonly string[],
  empty: string,
): string[] {
  const lines = (names: readonly string[]) =>
    names.length
      ? names.map((name) => JSON.stringify(name).replaceAll("[", "\\u005b"))
      : [empty];
  return [
    "[relationNames]",
    ...lines(relationNames),
    "[existingCategories]",
    ...lines(existingCategories),
  ];
}
