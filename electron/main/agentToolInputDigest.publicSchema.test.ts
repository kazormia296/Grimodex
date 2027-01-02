import { describe, expect, it } from "vitest";
import { createMastraWriteToolDefinitions } from "../shared/mastraWriteToolDefinitions.js";
import { AGENT_APPROVAL_PROTECTED_TOOLS } from "./agentApprovalProtectedTools.js";
import {
  agentToolInputDigest,
  MODEL_TOOL_INPUT_SPECS,
} from "./agentToolInputDigest.js";

// 道具の公開の引数と、書込みの許可が受け付けるキーを一致させる。片方だけに
// 足すと、公開した引数を使う呼び出しに許可が出なくなる。
const published = new Map(
  createMastraWriteToolDefinitions().map((tool) => [
    tool.name,
    Object.keys((tool.inputSchema as { properties: object }).properties),
  ]),
);

/** 公開をやめた引数。過去の会話の再実行に案内を返すためキーは残す。 */
const RETIRED = "secret";

describe("書込みの道具の公開の引数と許可のキー", () => {
  it("公開している道具と許可の定義がある道具が一致する", () => {
    const specs = Object.keys(MODEL_TOOL_INPUT_SPECS).sort();
    expect(specs).toEqual([...published.keys()].sort());
    expect(specs).toEqual(
      [...AGENT_APPROVAL_PROTECTED_TOOLS, "propose_scene_body"].sort(),
    );
  });

  it("scene-link kind changes the approval identity digest", () => {
    expect(
      agentToolInputDigest("stamp_scene_event", {
        sceneId: "scene",
        eventId: "event",
        kind: "draw",
      }),
    ).not.toBe(
      agentToolInputDigest("stamp_scene_event", {
        sceneId: "scene",
        eventId: "event",
        kind: "touch",
      }),
    );
  });

  it.each(Object.keys(MODEL_TOOL_INPUT_SPECS))("%s", (name) => {
    const accepted = MODEL_TOOL_INPUT_SPECS[name].fields.filter(
      (field) => field !== RETIRED,
    );
    expect([...accepted].sort()).toEqual(
      [...(published.get(name) ?? [])].sort(),
    );
  });
});
