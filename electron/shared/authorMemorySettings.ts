export interface AuthorMemorySettings {
  readonly observationalMemory: boolean;
  readonly semanticRecall: boolean;
  readonly workingMemory: boolean;
  readonly memoryModel: string;
}

export type AuthorMemorySettingChange =
  | {
      key: "observationalMemory" | "semanticRecall" | "workingMemory";
      value: boolean;
    }
  | { key: "memoryModel"; value: string };

export const DEFAULT_AUTHOR_MEMORY_SETTINGS: Readonly<AuthorMemorySettings> =
  Object.freeze({
    observationalMemory: false,
    semanticRecall: false,
    workingMemory: false,
    memoryModel: "",
  });

function isMemoryModel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    })
  );
}

export function isAuthorMemorySettingChange(
  value: unknown,
): value is AuthorMemorySettingChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const change = value as Record<string, unknown>;
  if (
    Object.keys(change).length !== 2 ||
    !Object.hasOwn(change, "key") ||
    !Object.hasOwn(change, "value")
  )
    return false;
  if (change.key === "memoryModel") return isMemoryModel(change.value);
  return (
    (change.key === "workingMemory" ||
      change.key === "semanticRecall" ||
      change.key === "observationalMemory") &&
    typeof change.value === "boolean"
  );
}

export function isAuthorMemorySettings(
  value: unknown,
): value is AuthorMemorySettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return (
    Object.keys(fields).length === 4 &&
    Object.entries(fields).every(([key, value]) =>
      isAuthorMemorySettingChange({ key, value }),
    )
  );
}
