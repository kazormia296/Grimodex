import { constants, copyFileSync, readFileSync } from "node:fs";
import path from "node:path";

// API キーは別の保管にある。鍵らしい欄や値が混ざった file は写さない。
const KEY_LIKE =
  /"[^"]*(api[-_]?key|secret|password|authorization|access[-_]?token)[^"]*"\s*:|"sk-/i;

/**
 * 設定の file が JSON として読めない時は true を返す（呼び手は画面の値をそのまま書く）。
 * 上書きで失わないように控えを 1 つだけ残す。控えがあれば、最初の中身を保つ。
 */
export function setAsideBrokenAiSettings(userDataDir: string): boolean {
  const file = path.join(userDataDir, "ai-settings.json");
  let text = "";
  try {
    text = readFileSync(file, "utf8");
    JSON.parse(text);
    return false;
  } catch (error) {
    // file が無い・開けない時は、壊れた扱いにしない。
    if (!(error instanceof SyntaxError)) return false;
  }
  try {
    if (!KEY_LIKE.test(text)) {
      copyFileSync(file, `${file}.broken`, constants.COPYFILE_EXCL);
      console.warn("[grimodex-electron] kept ai-settings.json.broken");
    }
  } catch {
    // 控えがもうある・作れない時も、保存は止めない。
  }
  return true;
}
