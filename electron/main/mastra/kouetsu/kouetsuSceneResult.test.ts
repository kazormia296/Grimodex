import { expect, it } from "vitest";
import cases from "../../../../src-tauri/crates/grimodex-post-effect/src/runtime_contract_tests/dispatch_tests/reply_parity_cases.json" with { type: "json" };
import { parseKouetsuReply } from "./kouetsuSceneResult.js";

it.each(cases)("$effect live=$live: $raw", ({ effect, raw, data }) => {
  const parse = () =>
    parseKouetsuReply(effect as Parameters<typeof parseKouetsuReply>[0], raw);
  if (data === null) expect(parse).toThrow(/LLM 出力の(パース失敗|構造が不正)/);
  else expect(parse()).toStrictEqual(data);
});

it("キーが無い場合は実在するキーを列挙する", () => {
  expect(() =>
    parseKouetsuReply("review", '{"issues":[],"note":true}'),
  ).toThrow(
    `LLM 出力の構造が不正: LLM 出力に期待キー 'findings' がありません (実在キー: ["issues", "note"])`,
  );
});

it("有限でないスコアは外す", () => {
  const raw = '{"judgments":[{"found_text":"本","contradiction_score":1e400}]}';
  expect(parseKouetsuReply("impact_review", raw)).toStrictEqual({
    judgments: [{ found_text: "本" }],
  });
});
