/**
 * 単発（tool 無し）AI サーフェスの **ライブ** E2E（実 LLM）。
 *
 * 各サーフェスについて、**本番のプロンプトビルダーと本番のパーサ**を import して
 * 使い（再構築によるドリフトを避ける）、{@link runLiveSingleShot} で実モデルに
 * 1 往復投げ、出力が本番の契約（非空 / JSON 形 / enum）を満たすことを検証する。
 *
 * 既定 SKIP。実行（実トークン課金あり）:
 *   OPENROUTER_API_KEY=sk-... pnpm test --run \
 *     src/features/ai-verification/singleShot.live.test.ts
 *   モデル上書き: OPENROUTER_MODEL（既定 openai/gpt-6-luna）。
 *
 * 検証範囲の境界: ここで検証するのは「本番プロンプト × 実モデル応答 × 本番パーサ」の
 * 挙動。本番の Tauri→Rust トランスポート（provider routing / prompt cache /
 * streaming イベント / usage 台帳）は範囲外（docs/AI経路検証.md 参照）。
 */
import { beforeAll, describe, it, expect } from "vitest";
import { ensurePromptsForLanguage } from "@/prompts/index";
import { extractJsonObject } from "@/prompts/shared/jsonContract";
import {
  liveApiKey,
  liveModel,
  runLiveSingleShot,
} from "@/features/chat/agent/aiLiveHarness";
import { safeParseAiEvaluation } from "@/features/foreshadow/types";
import { parseCards } from "@/features/map/mapAiApi";
import { parseTreePlan } from "@/features/tree/aiScaffold/generate";
import { meanPairwiseDistinctness } from "@/lib/textDiversity";
import {
  sessionTitleArgs,
  summarizationArgs,
} from "./chatRequests.testSupport";
import {
  mapRequest,
  selected,
  shots,
  streamingProbe,
  vsJudge,
  vsThemes as THEMES,
} from "./singleShotRequests.testSupport";

const KEY = liveApiKey();
const LIVE_TIMEOUT = 120_000;
beforeAll(async () => {
  await ensurePromptsForLanguage("ja");
});

describe.skipIf(!KEY)(
  `single-shot AI surfaces live E2E (${liveModel()})`,
  () => {
    it(
      "synopsis: 本番ビルダーで非空のあらすじを生成",
      async () => {
        const { text } = await runLiveSingleShot(
          ...(await shots.synopsis.live()),
        );
        console.log("synopsis:", text.slice(0, 120));
        expect(text.trim().length).toBeGreaterThan(0);
      },
      LIVE_TIMEOUT,
    );

    it(
      "session_title: 本番ビルダーで短いタイトルを生成",
      async () => {
        const { text } = await runLiveSingleShot(...(await sessionTitleArgs()));
        console.log("title:", text.slice(0, 80));
        expect(text.trim().length).toBeGreaterThan(0);
      },
      LIVE_TIMEOUT,
    );

    it(
      "summarization: 本番ビルダー(実 ChatMessage[])で引き継ぎ要約を生成",
      async () => {
        const { text } = await runLiveSingleShot(
          ...(await summarizationArgs()),
        );
        console.log("summary:", text.slice(0, 120));
        expect(text.trim().length).toBeGreaterThan(0);
      },
      LIVE_TIMEOUT,
    );

    it(
      "foreshadow.auditChapter: 本番ビルダー+extractJsonObject で candidates 配列",
      async () => {
        const { text } = await runLiveSingleShot(...(await shots.audit.live()));
        const json = extractJsonObject(text);
        expect(json, `JSON 抽出失敗: ${text.slice(0, 150)}`).not.toBeNull();
        const parsed = JSON.parse(json as string) as { candidates?: unknown };
        expect(Array.isArray(parsed.candidates)).toBe(true);
      },
      LIVE_TIMEOUT,
    );

    it(
      "plot_thread_propose: 本番ビルダー+extractJsonObject で threads 配列",
      async () => {
        const { text } = await runLiveSingleShot(...(await shots.plot.live()));
        const json = extractJsonObject(text);
        expect(json, `JSON 抽出失敗: ${text.slice(0, 150)}`).not.toBeNull();
        const parsed = JSON.parse(json as string) as { threads?: unknown };
        expect(Array.isArray(parsed.threads)).toBe(true);
      },
      LIVE_TIMEOUT,
    );

    it(
      "foreshadow.proposePastSetups: 本番ビルダー+extractJsonObject で candidates 配列",
      async () => {
        const { text } = await runLiveSingleShot(
          ...(await shots.proposal.live()),
        );
        const json = extractJsonObject(text);
        expect(json, `JSON 抽出失敗: ${text.slice(0, 150)}`).not.toBeNull();
        const parsed = JSON.parse(json as string) as { candidates?: unknown };
        expect(Array.isArray(parsed.candidates)).toBe(true);
      },
      LIVE_TIMEOUT,
    );

    it(
      "foreshadow.evaluateSetupStrength: 本番ビルダー+safeParseAiEvaluation で3ペルソナ",
      async () => {
        const { text } = await runLiveSingleShot(
          ...(await shots.strength.live()),
        );
        const json = extractJsonObject(text);
        const evald = safeParseAiEvaluation(json);
        expect(evald, `評価 parse 失敗: ${text.slice(0, 150)}`).not.toBeNull();
        expect(["subtle", "moderate", "overt"]).toContain(
          evald!.careful.strength,
        );
        expect(evald!.casual.reasoning.length).toBeGreaterThan(0);
      },
      LIVE_TIMEOUT,
    );

    it(
      "beat_role: 本番ビルダー+extractJsonObject で role を推論",
      async () => {
        const { text } = await runLiveSingleShot(...(await shots.beat.live()));
        const json = extractJsonObject(text);
        expect(json, `JSON 抽出失敗: ${text.slice(0, 150)}`).not.toBeNull();
        const parsed = JSON.parse(json as string) as {
          results?: Array<{ codexId?: unknown; role?: unknown }>;
        };
        expect(Array.isArray(parsed.results)).toBe(true);
        for (const r of parsed.results ?? []) {
          expect(["actor", "target", "mentioned"]).toContain(r.role);
        }
      },
      LIVE_TIMEOUT,
    );

    it(
      "map_branch: 本番ビルダー+parseCards で doc カードを生成",
      async () => {
        const { text } = await runLiveSingleShot(...(await shots.map.live()));
        const cards = parseCards(text, 3, "ja");
        expect(cards.length).toBe(3);
        for (const c of cards) {
          const doc = JSON.parse(c.body) as { type?: string };
          expect(doc.type).toBe("doc");
        }
        // 少なくとも 1 枚はモデルが実際に生成した（pad タイトルではない）。
        expect(cards.some((c) => !/^アイデア \d+$/.test(c.title))).toBe(true);
      },
      LIVE_TIMEOUT,
    );

    it(
      "map_branch VS: VS-on は VS-off より案が多様(構造=LLM盲検判定・語彙=補助)",
      async () => {
        const gen = async (theme: string, on: boolean) => {
          const { text } = await runLiveSingleShot(
            ...(await mapRequest(theme, on).live()),
          );
          return parseCards(text, 5, "ja", on);
        };

        const toTexts = (cards: { title: string; body: string }[]): string[] =>
          cards.map((c) => {
            const doc = JSON.parse(c.body) as {
              content?: Array<{ content?: Array<{ text?: string }> }>;
            };
            const body = (doc.content ?? [])
              .flatMap((n) => (n.content ?? []).map((t) => t.text ?? ""))
              .join(" ");
            return `${c.title} ${body}`;
          });

        // 構造多様性は語彙では捉えにくい(日本語は共通語彙が多い=Artificial
        // Hivemind)。盲検 A/B で「設定・構造・発想の多様さ」を LLM に判定させる。
        const judge = async (
          theme: string,
          set1: string[],
          set2: string[],
        ): Promise<"1" | "2" | "tie"> => {
          const { text } = await runLiveSingleShot(
            ...vsJudge(theme, set1, set2),
          );
          const head = text
            .trim()
            .replace(/^[^0-9A-Za-z]*/, "")
            .toUpperCase();
          if (head.startsWith("1")) return "1";
          if (head.startsWith("2")) return "2";
          return "tie";
        };

        let offLexSum = 0;
        let onLexSum = 0;
        let onWins = 0;
        let offWins = 0;
        let ties = 0;
        const rows: string[] = [];

        await Promise.all(
          THEMES.map(async (theme, i) => {
            const [off, on] = await Promise.all([
              gen(theme, false),
              gen(theme, true),
            ]);
            const dOff = meanPairwiseDistinctness(toTexts(off));
            const dOn = meanPairwiseDistinctness(toTexts(on));
            offLexSum += dOff;
            onLexSum += dOn;

            // 位置バイアス打ち消し: 奇数テーマは on を「集合1」に置く。
            const onIsFirst = i % 2 === 1;
            const verdict = await judge(
              theme,
              onIsFirst ? toTexts(on) : toTexts(off),
              onIsFirst ? toTexts(off) : toTexts(on),
            );
            let winner: "on" | "off" | "tie";
            if (verdict === "tie") winner = "tie";
            else winner = (verdict === "1") === onIsFirst ? "on" : "off";
            if (winner === "on") onWins++;
            else if (winner === "off") offWins++;
            else ties++;

            rows.push(
              `theme="${theme}" lexOff=${dOff.toFixed(3)} lexOn=${dOn.toFixed(3)} judge=${winner}`,
            );
          }),
        );

        const offLex = offLexSum / THEMES.length;
        const onLex = onLexSum / THEMES.length;
        const summary = `[VS] lexical off=${offLex.toFixed(3)} on=${onLex.toFixed(3)} | judge on:${onWins} off:${offWins} tie:${ties}`;
        rows.push(summary);

        console.log(summary);
        // vitest は console.log を抑制するため、解析用に env でファイルダンプ可能に
        // する(既定 no-op)。VS_METRICS_OUT=/path pnpm test ... で有効。
        if (process.env.VS_METRICS_OUT) {
          (await import("node:fs")).writeFileSync(
            process.env.VS_METRICS_OUT,
            rows.join("\n") + "\n",
          );
        }

        // 語彙は構造を捉えないため壊滅的回帰のみ gate(緩い下限)。
        expect(onLex).toBeGreaterThanOrEqual(offLex * 0.85);
        // 主シグナル: 構造的多様性で VS-on が VS-off に勝ち越す or 互角
        // (モデルのゆらぎがあるため鍵を渡したときのみ実行する確率的 gate)。
        expect(onWins).toBeGreaterThanOrEqual(offWins);
      },
      LIVE_TIMEOUT,
    );

    it(
      "tree_scaffold: 本番ビルダー+parseTreePlan で create ops を生成",
      async () => {
        const { text } = await runLiveSingleShot(...(await shots.tree.live()));
        const plan = parseTreePlan(text, "scaffold");
        expect(plan.kind).toBe("scaffold");
        expect(Array.isArray(plan.ops)).toBe(true);
        expect(plan.ops.length).toBeGreaterThan(0);
        // scaffold は create のみ（move/rename を出さない）。
        for (const op of plan.ops) {
          expect(op.op).toBe("create");
        }
      },
      LIVE_TIMEOUT,
    );

    // ── inline AI 補完の出力プロンプト QA ────────────────────────────────────
    // EditorPane と リニア (LinearSceneBlock/useLinearInlineAi) が共有する本番
    // ビルダー inlineAiApi.buildSystemPrompt/buildUserPrompt (= getPromptCatalog().
    // inlineAi) を実 InlineAiContext で組み、実モデル出力を QA する。リクエスト
    // 挙動は別 it ("streaming surfaces:") が、ここでは出力プロンプトの品質を見る。
    it(
      "inline_ai_output: continue は文脈の続きを生成する",
      async () => {
        const { text } = await runLiveSingleShot(
          ...(await shots.continue.live()),
        );
        console.log("inline_ai_output continue:", text.slice(0, 160));
        expect(text.trim().length).toBeGreaterThan(0);
      },
      LIVE_TIMEOUT,
    );

    it(
      "inline_ai_output: rewrite は選択文を別表現へ書き換える",
      async () => {
        const { text } = await runLiveSingleShot(
          ...(await shots.rewrite.live()),
        );
        console.log("inline_ai_output rewrite:", text.slice(0, 160));
        const out = text.trim();
        expect(out.length).toBeGreaterThan(0);
        // 書き換えなので入力選択文そのままではない。
        expect(out).not.toBe(selected);
      },
      LIVE_TIMEOUT,
    );

    it(
      "streaming surfaces: 下層の OpenRouter リクエストが応答を返す",
      async () => {
        // 製品の依頼ではなく、直書きの文による通信の試験。配信境界は docs 参照。
        const { text } = await runLiveSingleShot(...streamingProbe);
        expect(text.trim().length).toBeGreaterThan(0);
      },
      LIVE_TIMEOUT,
    );
  },
);
