import { Extension } from "@tiptap/core";
import Suggestion from "@tiptap/suggestion";
import type { SuggestionOptions } from "@tiptap/suggestion";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  filterCommands,
  getInlineAiCommands,
  isAiGenerationCommand,
} from "./inlineAiCommands";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import { isEditorBusyWithInlineAi } from "./inlineAiPeerGuard";
import type { InlineAiCommand } from "./inlineAiTypes";
import {
  useSlashCommandStore,
  type SlashCommandRect,
} from "./slashCommandStore";

export type SlashCommandSuggestionOptions = Omit<
  SuggestionOptions<InlineAiCommand>,
  "editor"
>;

declare module "@tiptap/core" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface Commands<ReturnType> {
    slashCommand: Record<string, never>;
  }
}

function toRect(
  clientRect: (() => DOMRect | null) | null | undefined,
): SlashCommandRect | null {
  if (!clientRect) return null;
  const rect = clientRect();
  if (!rect) return null;
  return { top: rect.top, left: rect.left, bottom: rect.bottom };
}

export const SlashCommandExtension = Extension.create<{
  getTreeNodeId?: () => string | undefined;
  suggestion: Partial<SlashCommandSuggestionOptions>;
}>({
  name: "slashCommand",

  addOptions() {
    return {
      suggestion: {
        char: "/",
        startOfLine: false,
        allow({ state, range }) {
          // editor.inlineAiCommand トグル。"/" 入力のたびに評価されるので
          // 実行時参照ならエディタ再生成なしで設定変更が効く。
          if (
            !useSettingsStore
              .getState()
              .getBoolean("editor.inlineAiCommand", true)
          ) {
            return false;
          }
          const $from = state.doc.resolve(range.from);
          const textBefore = $from.parent.textBetween(
            0,
            $from.parentOffset,
            undefined,
            "￼",
          );
          return textBefore.trim() === "" || $from.parentOffset === 0;
        },
        items({ query }: { query: string }) {
          return filterCommands(query);
        },
        render: () => {
          const store = useSlashCommandStore;
          let owner: symbol;
          return {
            onStart(props) {
              owner = Symbol();
              store.getState().open({
                owner,
                items: props.items as InlineAiCommand[],
                query: props.query ?? "",
                rect: toRect(props.clientRect),
                commandFn: props.command as (c: InlineAiCommand) => void,
              });
            },
            onUpdate(props) {
              store.getState().update({
                owner,
                commandFn: props.command,
                items: props.items as InlineAiCommand[],
                query: props.query ?? "",
                rect: toRect(props.clientRect),
              });
            },
            onKeyDown({ event }) {
              return store.getState().keyHandler?.(event) ?? false;
            },
            onExit() {
              store.getState().close();
            },
          };
        },
      },
    };
  },

  addProseMirrorPlugins() {
    const { getTreeNodeId } = this.options;
    let checking = false;
    return [
      Suggestion<InlineAiCommand>({
        editor: this.editor,
        async command({ editor, range, props }) {
          const id = getTreeNodeId?.();
          if (id && isAiGenerationCommand(props)) {
            if (checking) return;
            const { owner } = useSlashCommandStore.getState();
            const { from, to } = range;
            const text = editor.state.doc.textBetween(from, to);
            checking = true;
            try {
              if (await blockHiddenNote(id)) return;
            } finally {
              checking = false;
            }
            if (
              (owner && useSlashCommandStore.getState().owner !== owner) ||
              editor.isDestroyed ||
              !editor.isEditable ||
              id !== getTreeNodeId?.() ||
              isEditorBusyWithInlineAi(editor) ||
              editor.state.selection.from !== to ||
              editor.state.doc.textBetween(from, to) !== text
            )
              return;
          }
          editor.chain().focus().deleteRange(range).run();
          editor.view.dom.dispatchEvent(
            new CustomEvent("inlineai:slash-command", {
              detail: { command: props },
              bubbles: true,
            }),
          );
        },
        ...(this.options.suggestion as Omit<
          SuggestionOptions<InlineAiCommand>,
          "editor"
        >),
      }),
    ];
  },
});

export { getInlineAiCommands };
