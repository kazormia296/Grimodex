/**
 * 年表タブの「変化の履歴」節（I3-2）を製品に出すかどうか。
 *
 * `false` の間、年表タブは節を描かず、節を読みにも行かない（起動時の JS の graph は増えない）。
 * 閉じた build でも節の chunk ファイルは出力されるが、どこからも参照されず、起動時には読まれない。
 * 試験は `vi.mock` でこの module を差し替える。
 *
 * 開くのは製品の変更になる。文言（ja・en）、列の見出し、残る制限の一覧を統合が確認してから
 * 利用者の判断で開く（I3-2 の引き継ぎ）。
 */
export const CODEX_STATE_HISTORY_UI_ENABLED = false as const;
