// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { createElement } from "react";
import { fireEvent, render } from "@testing-library/react";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { SnippetContextMenu } from "@/features/snippets/SnippetContextMenu";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import {
  handleCopyWithAttribution,
  parseClipboardHtml,
} from "./clipboardAttribution";

type CopyEvent = Parameters<typeof handleCopyWithAttribution>[0];

function makeClipboardEvent() {
  const data: Record<string, string> = {};
  const preventDefault = vi.fn();
  const event = {
    preventDefault,
    clipboardData: {
      setData: (type: string, value: string) => {
        data[type] = value;
      },
      getData: (type: string) => data[type] ?? "",
    },
  } as unknown as CopyEvent;
  return { event, data, preventDefault };
}

function stubSelection(text: string) {
  vi.spyOn(window, "getSelection").mockReturnValue({
    toString: () => text,
  } as unknown as Selection);
}

afterEach(() => vi.restoreAllMocks());

describe("断片の copyWithAttribution → parseClipboardHtml", () => {
  beforeAll(installSnippetBodyReader);

  it.each(["human", "ai"])(
    "本文をエスケープし、出典は %s だけを渡す",
    async (source) => {
      const schema = centralSchema();
      const mark = schema.mark("authorship", {
        source: "ai",
        model: "MARK_MODEL",
        chatMessageId: "MARK_CHAT",
        traceId: "MARK_TRACE",
        timestamp: "MARK_TS",
      });
      const text = '一 & "二" <三>';
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, [schema.text(text, [mark])]),
      ]);
      const content =
        source === "ai" ? serializeSnippet(doc) : JSON.stringify(doc);
      const { getByTestId } = render(
        createElement(SnippetContextMenu, {
          snippet: {
            id: "s1",
            projectId: "p1",
            title: "断片",
            content,
            contentSource: source,
            tagsCache: null,
            sceneId: null,
            sourceChatMessageId: null,
            usageCount: 0,
            version: 0,
            createdAt: "2026-01-01",
            updatedAt: "2026-01-01",
          },
          x: 0,
          y: 0,
          onClose: vi.fn(),
          onEdit: vi.fn(),
          onDelete: vi.fn(),
        }),
      );
      fireEvent.click(getByTestId("snippet-context-copy"));
      const [item] = await navigator.clipboard.read();
      const plain = await (await item.getType("text/plain")).text();
      const html = await (await item.getType("text/html")).text();
      expect(plain).toBe(text);
      expect(html).toBe(
        `<span data-grimodex-source="${source}">一 &amp; &quot;二&quot; &lt;三&gt;</span>`,
      );
      expect(parseClipboardHtml(html)).toEqual([
        { text, source, model: null, chatMessageId: null },
      ]);
    },
  );
});

// handleCopyWithAttribution (producer) ↔ parseClipboardHtml (consumer) の契約。
// Sticky の onCopy はこの producer を呼ぶので、ここが緑なら paste 側
// (EditorPane handlePaste Case 1 → insertFromPaste) で source が正しく適用される。
describe("handleCopyWithAttribution → parseClipboardHtml round-trip", () => {
  it("AI 選択をコピーすると text/html に data-grimodex-source='ai' が載り、parse で全 segment が ai になる", () => {
    stubSelection("AI が書いた本文");
    const { event, data, preventDefault } = makeClipboardEvent();

    handleCopyWithAttribution(event, "ai");

    expect(preventDefault).toHaveBeenCalled();
    expect(data["text/plain"]).toBe("AI が書いた本文");
    expect(data["text/html"]).toContain('data-grimodex-source="ai"');

    const segments = parseClipboardHtml(data["text/html"]);
    expect(segments).not.toBeNull();
    expect(segments!.every((s) => s.source === "ai")).toBe(true);
    expect(segments!.map((s) => s.text).join("")).toBe("AI が書いた本文");
  });

  it("複数段落 (改行入り) でも source='ai' が全テキストに伝搬する", () => {
    stubSelection("一段落目\n二段落目");
    const { event, data } = makeClipboardEvent();

    handleCopyWithAttribution(event, "ai");
    const segments = parseClipboardHtml(data["text/html"]);

    expect(segments).not.toBeNull();
    expect(segments!.every((s) => s.source === "ai")).toBe(true);
    // 改行は segment text 内に保持され、insertFromPaste 側で段落分割される。
    expect(segments!.map((s) => s.text).join("")).toBe("一段落目\n二段落目");
  });

  it("human 選択では source='human' が載る", () => {
    stubSelection("人間が書いた");
    const { event, data } = makeClipboardEvent();

    handleCopyWithAttribution(event, "human");
    expect(data["text/html"]).toContain('data-grimodex-source="human"');
    const segments = parseClipboardHtml(data["text/html"]);
    expect(segments!.every((s) => s.source === "human")).toBe(true);
  });

  it("HTML 特殊文字を含む選択はエスケープされ、parse 後も元テキストに戻る", () => {
    stubSelection('<script>alert("x")</script> & 続き');
    const { event, data } = makeClipboardEvent();

    handleCopyWithAttribution(event, "ai");
    // 生 HTML が混入していない (エスケープされている) こと。
    expect(data["text/html"]).not.toContain("<script>");
    const segments = parseClipboardHtml(data["text/html"]);
    expect(segments!.map((s) => s.text).join("")).toBe(
      '<script>alert("x")</script> & 続き',
    );
    expect(segments!.every((s) => s.source === "ai")).toBe(true);
  });

  it("選択が空のときは clipboard に何も書かず preventDefault も呼ばない", () => {
    stubSelection("");
    const { event, data, preventDefault } = makeClipboardEvent();

    handleCopyWithAttribution(event, "ai");
    expect(preventDefault).not.toHaveBeenCalled();
    expect(Object.keys(data)).toHaveLength(0);
  });
});

// Chat メッセージコピーは span に data-message-id / data-model を載せる。
// parseClipboardHtml がそれを segment へ引き継ぎ、paste で mark に焼ける。
describe("parseClipboardHtml — chat メッセージの model/messageId 引き継ぎ", () => {
  it("data-message-id / data-model を segment に載せる", () => {
    const html =
      '<span data-grimodex-source="ai" data-message-id="m1" data-model="claude-x">AI本文</span>';
    const segments = parseClipboardHtml(html);
    expect(segments).not.toBeNull();
    expect(segments![0]).toMatchObject({
      source: "ai",
      chatMessageId: "m1",
      model: "claude-x",
    });
  });

  it("data-message-id / data-model が無い producer では null になる", () => {
    const html = '<span data-grimodex-source="human">人間本文</span>';
    const segments = parseClipboardHtml(html);
    expect(segments).not.toBeNull();
    expect(segments![0].source).toBe("human");
    expect(segments![0].chatMessageId ?? null).toBeNull();
    expect(segments![0].model ?? null).toBeNull();
  });
});
