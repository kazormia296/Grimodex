/**
 * 段 2（SessionTasks）の手順を扱う道具の名前（DR-RB-4、ADR 008 の追補、問 471）。
 *
 * 道具は Mastra の経路だけで、main が実行する。renderer の executor、legacy の定義、
 * capability の発行、承認の経路、MCP の道具の一覧には出さない（静的試験で固定）。
 */

/** 今の手順を読む。manifest には入れない（read の派生集合に入らない。受入れ 10）。 */
export const SESSION_PLAN_READ_TOOL_NAME = "get_session_plan";

/** 手順の追加・並べ替え・状態の変更。manifest の effect `plan`（承認なし）。 */
export const SESSION_PLAN_UPDATE_TOOL_NAME = "update_session_plan";

/**
 * 手順の道具の名前の集合。manifest と legacy の名前の比較（parity）の除外に使う。
 * この 2 本ちょうどに保つ。3 本目が増えたら試験が赤になる（統合の条件 U3(1)）。
 */
export const SESSION_PLAN_TOOL_NAMES: readonly string[] = Object.freeze([
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
]);
