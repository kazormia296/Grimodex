export function hasSceneDeleteContent(
  charCount: number,
  synopsis: string | null | undefined,
  placedBeatPreview: string | null | undefined,
): boolean {
  const placed = placedBeatPreview?.trim();
  return charCount > 0 || !!synopsis || (!!placed && placed !== "[]");
}
