import { stableJsonStringify } from "@/features/narrative-extraction/source/digest";
import type { UnplacedBeat } from "./unplacedBeatsStore";

type StoredBeat = UnplacedBeat | Record<string, unknown>;
export type BeatOperation =
  | { kind: "add"; beat: UnplacedBeat }
  | { kind: "edit"; before: StoredBeat; content: UnplacedBeat["content"] }
  | { kind: "delete"; before: StoredBeat };

export function isObjectArray(
  value: unknown,
): value is Record<string, unknown>[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  }
  return true;
}

export function rejectBeat<R extends string>(reason: R) {
  return { status: "rejected", reason } as const;
}

export function applyBeatOperation(
  beats: unknown,
  placedBeatIds: ReadonlySet<string>,
  op: BeatOperation,
) {
  if (!isObjectArray(beats)) return rejectBeat("invalid-beats");
  const id = (op.kind === "add" ? op.beat : op.before)?.id;
  if (typeof id !== "string" || !id.trim())
    return rejectBeat("invalid-operation");
  if (placedBeatIds.has(id)) return rejectBeat("placed");
  const matches = beats.filter((beat) => beat.id === id);
  if (matches.length > 1) return rejectBeat("duplicate");
  const [current] = matches;
  if (!current && op.kind !== "add") return rejectBeat("missing");

  try {
    const actual = current && stableJsonStringify(current);
    const unchanged = { status: "unchanged" } as const;
    if (op.kind === "add") {
      if (stableJsonStringify(op.beat) === actual) return unchanged;
      if (current) return rejectBeat("id-conflict");
      return { status: "write", beats: [...beats, op.beat] } as const;
    }
    // 再試行の照合には、他者が変えた属性を取り込まない開欄時の値を使う。
    if (op.kind === "edit") {
      if (!isObjectArray(op.content)) return rejectBeat("invalid-operation");
      const intended = { ...op.before, content: op.content };
      if (stableJsonStringify(intended) === actual) return unchanged;
    }
    if (stableJsonStringify(op.before) !== actual) return rejectBeat("changed");
    const next = beats.slice();
    const index = next.indexOf(current);
    if (op.kind === "delete") next.splice(index, 1);
    else if (op.kind === "edit")
      next[index] = { ...current, content: op.content };
    else return rejectBeat("invalid-operation");
    return { status: "write", beats: next } as const;
  } catch {
    return rejectBeat("invalid-operation");
  }
}
