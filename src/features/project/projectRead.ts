import { getProject, type Project } from "./api";
import { loadRegisteredEnglishPrompts } from "@/prompts/englishLoaderPort";

/**
 * 作品の行を読む。英語の作品は指示文も先に読む。読めなくても行は返す（送信・生成は読めるまで止まる）。
 * 作品を開く時と、前の作品へ戻す時に使う。
 */
export async function readProjectWithPrompts(
  id: string,
): Promise<Project | undefined> {
  const p = await getProject(id);
  if (p?.language === "en") {
    await loadRegisteredEnglishPrompts().catch((error: unknown) => {
      // 読めなくても開く。送信・生成の時に読み直すので、ここでは失敗だけを記録する。
      console.warn("[prompts] 英語の指示文の先読みに失敗した", error);
    });
  }
  return p;
}
