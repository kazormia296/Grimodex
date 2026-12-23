import { expect, it } from "vitest";
import i18next, { ensureLocale } from "@/lib/i18n";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";
import { cliFailureKeys, cliFailureText } from "@/features/chat/cliFailureText";
import { loadMastraTurnEngineDependencies } from "./chatTurnMastraEngine";

it("Mastra の読み込みで日本語と英語の停止理由を登録する", async () => {
  const marker = "MASTRA_AI_POLICY_DAMAGED";
  const key = "mastraAiPolicyDamaged";
  expect(ja).not.toHaveProperty(key);
  expect(en).not.toHaveProperty(key);
  expect(cliFailureKeys.has(marker)).toBe(false);
  await loadMastraTurnEngineDependencies();
  expect(cliFailureKeys.get(marker)).toBe(key);
  expect(cliFailureText(marker)).toBe(
    "AI使用ポリシーが壊れているため、Agent の返答を止めました。設定の「AI使用ポリシー」で、チャットを使える設定を選び直すと、また使えます。",
  );
  const english =
    'Agent replies were stopped because the AI usage policy is damaged. Choose a setting that allows chat under "AI usage policy" in Settings to use them again.';
  expect(i18next.t(key, { lng: "en" })).toBe(english);
  await ensureLocale("en");
  expect(i18next.t(key, { lng: "en" })).toBe(english);
});
