import { describe, it, expect } from "vitest";
import type { AgentEventUpdateInput, HumanEventUpdateInput } from "./event";

// 型の試験：作者の開示の場面の値を持つ人の画面の入力は、AI の経路（agentUpdateEvent の引数）へ渡せない。
// 実行はしない（型検査で固定する）。人の入力は作者の欄を渡せる。
describe("EventUpdate の入力の型", () => {
  it("人の画面の入力の変数を、AI の経路の入力に渡すとコンパイルが落ちる", () => {
    const human: HumanEventUpdateInput = {
      eventId: "e1",
      authorRevealSceneId: "s1",
    };
    // @ts-expect-error 作者の欄を値で持つ人の入力は、AI の経路の型に入らない
    const asAgent: AgentEventUpdateInput = human;
    void asAgent;
    expect(human.authorRevealSceneId).toBe("s1");
  });

  it("開示場面の値を含む変数は AI 経路の入力に代入できない", () => {
    const patch = { eventId: "e1", authorRevealSceneId: "s1" };
    // @ts-expect-error 余分なプロパティの検査ではなく、場面 ID の型で拒む
    const agent: AgentEventUpdateInput = patch;
    void agent;
    const ok: AgentEventUpdateInput = { eventId: "e1", title: "題" };
    expect(ok.eventId).toBe("e1");
  });
});
