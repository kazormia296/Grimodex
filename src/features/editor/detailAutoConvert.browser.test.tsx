/**
 * 詳細欄（Codex 本文の CodexContentEditor）の打鍵の自動変換（Typography と約物の補完）を、
 * 実 Chromium の実入力で確かめる。ASCII（... や ->）は keydown の実キー、非 ASCII の「 は
 * vitest/browser の provider が insertText で送る（keydown は出ない）。どちらも
 * ブラウザが文字を入れる経路で、handleTextInput を直接呼ぶ試験とは別。
 *
 * happy-dom の試験は handleTextInput を直接呼ぶ。実際のキーは「ブラウザが文字を入れる →
 * ProseMirror が DOM の変化を読む → input rule」を通るので、この経路で規則が発火し、
 * 保存される doc に変換後の文字が入ることを固定する。実 IME は再現できない（手動 QA）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import type { Editor as TiptapEditor, JSONContent } from "@tiptap/core";

const h = vi.hoisted(() => ({ editors: [] as unknown[] }));

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  const { useEffect } = await import("react");
  return {
    ...actual,
    // 製品の useEditor をそのまま使い、instance だけ test から掴む。
    useEditor: (config: Record<string, unknown>, deps?: unknown[]) => {
      const editor = actual.useEditor(config as never, deps as never);
      useEffect(() => {
        if (editor && !h.editors.includes(editor)) h.editors.push(editor);
      }, [editor]);
      return editor;
    },
  };
});

// 記録の書込み（IPC）だけ止める。他の export は本物のまま（差し替え漏れを避ける）。
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/timelapse/recorder")>()),
  recordChangeEvent: vi.fn(),
}));

import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import { useSettingsStore } from "@/features/settings/settingsStore";

const originalCache = useSettingsStore.getState().cache;
const setSettings = (values: Record<string, string>) =>
  useSettingsStore.setState((s) => ({ cache: { ...s.cache, ...values } }));

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

const plain = (json: JSONContent): string =>
  json.type === "text"
    ? (json.text ?? "")
    : (json.content ?? []).map(plain).join("");

const latestEditor = () => {
  const editor = h.editors.at(-1);
  if (!editor) throw new Error("no editor was created");
  return editor as TiptapEditor;
};

/** 保存された本文（onContentChange に渡された最後の JSON）の文字。 */
const savedText = (saved: string[]) => plain(JSON.parse(saved.at(-1)!));

async function mountDetail(props: { readOnly?: boolean } = {}) {
  const saved: string[] = [];
  const view = render(
    <CodexContentEditor
      content={JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph" }],
      })}
      onContentChange={(value) => saved.push(value)}
      onExternalSync={() => {}}
      entryId="codex-auto-convert"
      projectId="project-1"
      {...props}
    />,
  );
  const pm = await waitFor(
    () => {
      const el = view.container.querySelector<HTMLElement>(".ProseMirror");
      if (!el) throw new Error("ProseMirror not mounted");
      return el;
    },
    { timeout: 10_000 },
  );
  if (!props.readOnly) {
    await waitFor(
      () => {
        if (!latestEditor().isEditable) throw new Error("not editable yet");
      },
      { timeout: 10_000 },
    );
  }
  return { editor: latestEditor(), pm, saved };
}

beforeEach(() => {
  h.editors.length = 0;
  setSettings({
    "editor.autoPairBrackets": "true",
    "editor.smartQuotes": "false",
    "editor.smartDashes": "false",
  });
});

afterEach(async () => {
  cleanup();
  await nextFrame();
  useSettingsStore.setState({ cache: originalCache });
});

describe("詳細欄の打鍵の自動変換（実 Chromium の実入力）", () => {
  it("... を実キーで打つと … になり、保存される本文にも入る", async () => {
    const { editor, pm, saved } = await mountDetail();
    editor.commands.focus("end");
    await nextFrame();
    expect(document.activeElement).toBe(pm);

    await userEvent.keyboard("...");

    expect(editor.state.doc.textContent).toBe("…");
    await waitFor(() => expect(savedText(saved)).toBe("…"));
  });

  it("-> を実キーで打つと → になり、直後の Backspace で -> に戻る", async () => {
    const { editor, pm, saved } = await mountDetail();
    editor.commands.focus("end");
    await nextFrame();
    expect(document.activeElement).toBe(pm);

    await userEvent.keyboard("->");
    await waitFor(() => expect(savedText(saved)).toBe("→"));
    await userEvent.keyboard("{Backspace}");

    await waitFor(() => expect(savedText(saved)).toBe("->"));
  });

  it("「 を実 Chromium へ文字入力（insertText）すると「」になり、キャレットは間に入る", async () => {
    const { editor, pm, saved } = await mountDetail();
    editor.commands.focus("end");
    await nextFrame();
    expect(document.activeElement).toBe(pm);

    await userEvent.keyboard("「");

    await waitFor(() => expect(savedText(saved)).toBe("「」"));
    expect(editor.state.selection.from).toBe(2);
    await userEvent.keyboard("あ」");
    await waitFor(() => expect(savedText(saved)).toBe("「あ」"));
    expect(editor.state.selection.from).toBe(4);
  });

  it("editor.autoPairBrackets が false なら、実入力の「 を補完しない", async () => {
    setSettings({ "editor.autoPairBrackets": "false" });
    const { editor, pm, saved } = await mountDetail();
    editor.commands.focus("end");
    await nextFrame();
    expect(document.activeElement).toBe(pm);

    await userEvent.keyboard("「");

    await waitFor(() => expect(savedText(saved)).toBe("「"));
  });

  it("read-only の欄は、実入力を打っても本文が変わらず保存も出ない", async () => {
    const { editor, pm, saved } = await mountDetail({ readOnly: true });
    await waitFor(() => expect(editor.isEditable).toBe(false));
    expect(pm.getAttribute("contenteditable")).toBe("false");

    await userEvent.click(pm);
    await userEvent.keyboard("...「");
    await nextFrame();

    expect(editor.state.doc.textContent).toBe("");
    expect(saved).toEqual([]);
  });
});
