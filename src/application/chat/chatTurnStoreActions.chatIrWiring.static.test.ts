import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// chat IR S1-B（B-T15、B-T8）。定数が false の間は挙動が同じなので、store の配線が外れても
// 既存の試験は通る。定数を開けたときに初めて壊れる 3 点を source で固定する
// （chatTurnStoreActions.uiOperationLimit.static.test.ts と同じ流儀）。
const source = readFileSync(
  resolve(__dirname, "chatTurnStoreActions.ts"),
  "utf8",
);

// onToolComplete の署名は（record）と（record, succeededAfterStop）のどちらも受ける（停止後の成功した書込みの記録）。
// 針は署名の文字列に縛らず、正規表現で探す（if の条件が改行で折れても同じ位置を見る）。
const ON_TOOL_COMPLETE =
  /onToolComplete: \(record(?:, succeededAfterStop)?\) => \{/u;

function count(pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

// from より後で最初に当たる位置。無ければ -1（呼び元が toBeGreaterThan で確かめる）。
function indexFrom(pattern: RegExp, from: number): number {
  const at = source.slice(from).search(pattern);
  return at < 0 ? -1 : from + at;
}

describe("chat IR の配線（chatTurnStoreActions）", () => {
  it("束縛した executeTool／executeReadOnlyTool だけを guarded と sub-agent へ渡す", () => {
    expect(count(/executeTool: toolContext\.executeTool,/gu)).toBe(1);
    expect(count(/research: toolContext\.research,/gu)).toBe(1);
    // 生の executeTool／executeReadOnlyTool は createChatTurnToolContext にだけ渡す。
    const start = source.indexOf("createChatTurnToolContext({");
    const end = source.indexOf("});", start);
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, end);
    expect(block).toMatch(/^\s+executeTool,$/mu);
    expect(block).toMatch(/^\s+executeReadOnlyTool,$/mu);
    expect(block).toContain("sceneOrigin: { activeSceneId, effectiveSceneId }");
    // context の後、turn の runAgentLoop まで（sub-agent と guarded の組み立て）に生の名前が無い。
    const handlerAt = indexFrom(ON_TOOL_COMPLETE, end);
    expect(handlerAt).toBeGreaterThan(end);
    const outside = source.slice(end, handlerAt);
    expect(outside).not.toMatch(/^\s+executeTool,$/mu);
    expect(outside).not.toMatch(/^\s+executeReadOnlyTool,$/mu);
    expect(outside).not.toMatch(/executeTool: executeTool,/u);
    expect(outside).not.toMatch(/executeReadOnlyTool: executeReadOnlyTool,/u);
  });

  it("onToolComplete は、早期 return の前に usedIds を record へ写す", () => {
    expect(count(/toolContext\.attachUsedIds\(/gu)).toBe(1);
    const handler = indexFrom(ON_TOOL_COMPLETE, 0);
    expect(handler).toBeGreaterThan(-1);
    const attach = source.indexOf(
      "toolContext.attachUsedIds(record);",
      handler,
    );
    // 早い return の if は条件が改行で折れている（改行と空白だけを許す）。
    const earlyReturn = indexFrom(/if \(\s*!isCurrentTurn\(\)/u, handler);
    expect(attach).toBeGreaterThan(handler);
    expect(earlyReturn).toBeGreaterThan(handler);
    expect(attach).toBeLessThan(earlyReturn);
  });

  it("guarded の実行の前に assistant 行の確保（#940）を渡す", () => {
    const start = source.indexOf("createGuardedExecuteTool({");
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf("});", start));
    expect(block).toMatch(
      /beforeExecute: \(name, toolCallId, authorized\) =>/u,
    );
    expect(block).toMatch(
      /assistantRow\.before\(name, toolCallId, authorized\)/u,
    );
  });
});
