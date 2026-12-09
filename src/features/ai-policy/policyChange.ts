import { getAiPolicyClassification, serializeAiPolicy } from "./parse";
import { inferPreset } from "./preset";
import type { AiPolicyToggles } from "./types";

/** 利用者が変えたトグル。プリセットを選んだ時は 5 つ全部。 */
export type AiPolicyChange = Partial<AiPolicyToggles>;

/**
 * 保存値の上に、変更したトグルだけを重ねる。壊れた値の起点は今の分類
 * （書き込みの 3 軸は閉じる）。
 */
export function applyAiPolicyChange(
  raw: string | null | undefined,
  change: AiPolicyChange,
): string {
  const toggles = { ...getAiPolicyClassification(raw).toggles, ...change };
  return serializeAiPolicy({ preset: inferPreset(toggles), toggles });
}

/** 操作の無い時に後から書いてよい分（オフにする側だけ）。無ければ undefined。 */
export function disablingPart(
  change: AiPolicyChange,
): AiPolicyChange | undefined {
  const entries = Object.entries(change).filter(([, on]) => on === false);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** オンにする項目ごとの、押した時に画面が見ていた作品の版。 */
export type AiPolicySeen = Partial<Record<keyof AiPolicyToggles, string>>;

/**
 * 書く直前に、今も有効な分を選ぶ。オフは常に残す。オンは `stillSeen` の時だけ残し、
 * 押した後にほかの窓が選んだ方針を上書きしない。
 */
export function wantedPart(
  change: AiPolicyChange,
  stillSeen: (toggle: keyof AiPolicyToggles) => boolean,
): AiPolicyChange {
  return Object.fromEntries(
    Object.entries(change).filter(
      ([toggle, on]) =>
        on === false || stillSeen(toggle as keyof AiPolicyToggles),
    ),
  );
}
