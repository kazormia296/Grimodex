import { expect, it } from "vitest";
import {
  parseChatMessageMetadata,
  type ChatMessage,
  type ChatSession,
} from "@/features/chat/chatTypes";
import { AGENT_APPROVAL_FIXED_TEXT_LOCALES } from "../../../../electron/shared/agentRunFixedTextLocales";
import { serializeChatSession } from "./chatSerializer";

it.each(["ja", "en"] as const)(
  "大きさで断った呼び出しの引数だけを空にして書き出す（%s）",
  (locale) => {
    const digest = "b".repeat(64);
    const marker = { reason: "request_too_large", digest };
    const refused = {
      name: "apply_ai_tree_plan",
      params: marker,
      resultSummary: AGENT_APPROVAL_FIXED_TEXT_LOCALES[locale].tooLarge,
      tokensUsed: 0,
    };
    // 照合値があるだけの呼び出しと、失敗していない呼び出しは変えない。
    const kept = [
      { ...refused, params: { digest } },
      { ...refused, resultSummary: "ok" },
      { ...refused, name: "create_event" },
    ];
    const metadata = { tool_calls: [refused, ...kept], cost: 1 };
    const message = {
      id: "m",
      role: "assistant",
      content: "返答",
      metadata: JSON.stringify(metadata),
      createdAt: "2027-01-01 00:00:00",
    } as ChatMessage;

    const exported = serializeChatSession(
      { id: "s", title: "t" } as ChatSession,
      [message],
      [],
      [],
      [],
    );

    const written = JSON.stringify(exported.messages[0]!.metadata);
    expect(written).toBe(
      JSON.stringify({
        ...metadata,
        tool_calls: [{ ...refused, params: {} }, ...kept],
      }),
    );
    // 書き出した記録は、会話の記録の読み手がそのまま読める。
    expect(parseChatMessageMetadata(written).tool_calls?.[0]).toEqual({
      ...refused,
      params: {},
    });
  },
);
