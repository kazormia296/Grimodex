export const CATEGORY_LIMIT = 20;
export const CATEGORY_LENGTH = 40;

export function closedNameKey(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cs}]/gu, "")
    .normalize("NFC")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .toLowerCase();
}

export function checkName(raw: string, limit: number) {
  // 端にある改行やタブも判定する。
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(raw)) {
    return { error: "invalidCharacters" } as const;
  }
  const trimmed = raw.trim();
  if (!closedNameKey(trimmed)) return { error: "invalidCharacters" } as const;
  const name = trimmed.normalize("NFC");
  if ([...name].length > limit) return { error: "tooLong" } as const;
  return { name } as const;
}

export function compareCodePoints(left: string, right: string): number {
  let offset = 0;
  while (offset < left.length && offset < right.length) {
    const a = left.codePointAt(offset)!;
    const b = right.codePointAt(offset)!;
    if (a !== b) return a - b;
    offset += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}
