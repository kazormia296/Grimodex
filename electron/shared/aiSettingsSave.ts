import {
  AI_SETTINGS_CONFLICT,
  isAiRouteField,
  sameAiSettingsValue,
} from "./aiSettingsRoute.js";

type SettingsRecord = Record<string, unknown>;

let saveTail: Promise<void> = Promise.resolve();

export function queueAiSettingsSave<T>(task: () => Promise<T>): Promise<T> {
  const result = saveTail.then(task);
  saveTail = result.then(() => undefined).catch(() => undefined);
  return result;
}

function isPlainRecord(value: unknown): value is SettingsRecord {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function recordOrEmpty(value: unknown): SettingsRecord {
  return isPlainRecord(value) ? value : {};
}

function mergeChanges(
  before: SettingsRecord,
  next: SettingsRecord,
  current: SettingsRecord,
  parent?: string,
): { settings: SettingsRecord; route: boolean } {
  const merged = new Map(Object.entries(current));
  let route = false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(next)])) {
    const previous = Object.hasOwn(before, key) ? before[key] : undefined;
    const edited = Object.hasOwn(next, key) ? next[key] : undefined;
    if (sameAiSettingsValue(previous, edited, key)) continue;
    if (
      parent === undefined &&
      (key === "aiNovelist" || key === "ollamaContextLengths") &&
      (edited === undefined || isPlainRecord(edited))
    ) {
      const nested = mergeChanges(
        recordOrEmpty(previous),
        recordOrEmpty(edited),
        recordOrEmpty(merged.get(key)),
        key,
      );
      merged.set(key, nested.settings);
      route ||= nested.route;
    } else {
      route ||= isAiRouteField(parent ?? key, key);
      if (edited === undefined) merged.delete(key);
      else merged.set(key, edited);
    }
  }
  return { settings: Object.fromEntries(merged), route };
}

export function saveAiSettings(
  settings: unknown,
  before: unknown,
  read: () => Promise<string>,
  write: (settings: unknown) => Promise<void>,
  broken?: () => boolean | undefined,
): Promise<unknown> {
  return queueAiSettingsSave(async () => {
    if (before !== undefined && !isPlainRecord(before)) {
      throw new Error("save_ai_settings: before must be a plain object");
    }
    const keys = Object.keys(recordOrEmpty(settings));
    const toggle = keys.length === 1 && keys[0] === "modelInfoAutoUpdate";
    // 保存値の file が壊れていたら、照合も重ね合わせもせず、画面の値を書く。
    if (broken?.() || before === undefined || toggle) {
      await write(settings);
      return null;
    }
    if (!isPlainRecord(settings)) throw new Error("invalid AI settings");

    const current: unknown = JSON.parse(await read());
    if (!isPlainRecord(current)) throw new Error("invalid saved AI settings");
    const merged = mergeChanges(before, settings, current);
    if (merged.route && mergeChanges(before, current, {}).route) {
      throw new Error(AI_SETTINGS_CONFLICT);
    }
    await write(merged.settings);
    return JSON.parse(await read()) as unknown;
  });
}
