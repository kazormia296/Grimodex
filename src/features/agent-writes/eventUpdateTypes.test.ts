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

  it("AI の経路の入力は作者の欄を持てない（値の直接指定も拒まれる）", () => {
    const agent: AgentEventUpdateInput = {
      eventId: "e1",
      // @ts-expect-error AI の経路の型では作者の欄に値を入れられない
      authorRevealSceneId: "s1",
    };
    void agent;
    const ok: AgentEventUpdateInput = { eventId: "e1", title: "題" };
    expect(ok.eventId).toBe("e1");
  });
});
