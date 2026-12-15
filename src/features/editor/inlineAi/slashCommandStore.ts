import { create } from "zustand";
import type { InlineAiCommand } from "./inlineAiTypes";

export interface SlashCommandRect {
  top: number;
  left: number;
  bottom: number;
}

interface SlashOpenParams {
  owner?: symbol;
  items: InlineAiCommand[];
  query: string;
  rect: SlashCommandRect | null;
  commandFn: (item: InlineAiCommand) => void;
}

type SlashUpdateParams = Omit<SlashOpenParams, "commandFn"> & {
  commandFn?: SlashOpenParams["commandFn"];
};

interface SlashCommandState {
  owner?: symbol;
  isOpen: boolean;
  selectedIndex: number;
  items: InlineAiCommand[];
  query: string;
  rect: SlashCommandRect | null;
  /**
   * Suggestion プラグインが発行する確定コールバック。
   * Popup の onSelect はこれを呼び、結果として Extension の
   * `command({ editor, range, props })` が起動する。
   */
  commandFn: ((item: InlineAiCommand) => void) | null;
  /**
   * Popup 側で設定するキーボードハンドラ。
   * Extension の Suggestion は onKeyDown でこれを呼び、true を返せば
   * エディタへの伝播を止める。
   */
  keyHandler: ((event: KeyboardEvent) => boolean) | null;

  open: (params: SlashOpenParams) => void;
  update: (params: SlashUpdateParams) => void;
  setKeyHandler: (handler: ((e: KeyboardEvent) => boolean) | null) => void;
  close: () => void;
}

export const useSlashCommandStore = create<SlashCommandState>()((set) => ({
  isOpen: false,
  selectedIndex: 0,
  items: [],
  query: "",
  rect: null,
  commandFn: null,
  keyHandler: null,

  open({ owner, items, query, rect, commandFn }) {
    set({
      isOpen: true,
      selectedIndex: 0,
      owner,
      items,
      query,
      rect,
      commandFn,
    });
  },

  update({ owner, items, query, rect, commandFn }) {
    set((state) =>
      owner !== state.owner
        ? state
        : {
            items,
            query,
            rect,
            selectedIndex: state.items === items ? state.selectedIndex : 0,
            commandFn: commandFn ?? state.commandFn,
          },
    );
  },

  setKeyHandler(handler) {
    set({ keyHandler: handler });
  },

  close() {
    set({
      isOpen: false,
      selectedIndex: 0,
      owner: undefined,
      items: [],
      query: "",
      rect: null,
      commandFn: null,
      keyHandler: null,
    });
  },
}));
