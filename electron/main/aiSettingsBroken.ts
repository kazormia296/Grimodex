import { constants, copyFileSync, readFileSync } from "node:fs";
import path from "node:path";

// API キーは別の保管にある。鍵らしい欄や値、`\u` の escape が混ざった file は写さない。
const KEY_LIKE =
  /"[^"]*(api[-_]?key|secret|password|authorization|access[-_]?token)[^"]*"\s*:|\bsk-[\w-]{10,}|\\u/i;

/** file が JSON として読めなければ true。上書きの前に控えを 1 つだけ残す（あれば触らない）。 */
export function setAsideBrokenAiSettings(userDataDir: string): boolean {
  const file = path.join(userDataDir, "ai-settings.json");
  let text = "";
  try {
    const bytes = readFileSync(file);
    text = bytes.toString("utf8");
    // Native は不正な UTF-8 の file を既定値として読む。
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    JSON.parse(text);
    return false;
  } catch (error) {
    // file が無い・開けない時は、壊れた扱いにしない。
    if (!(error instanceof SyntaxError || error instanceof TypeError))
      return false;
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
