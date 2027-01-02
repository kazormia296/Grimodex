import { prosemirrorToText } from "./prosemirror.js";
import { isStoredBodyHtml } from "./storedBodyHtml.js";
import { htmlText } from "./storedHtmlText.js";

export { findTagEnd } from "./storedHtmlText.js";

export { isStoredBodyHtml, STORED_HTML_START } from "./storedBodyHtml.js";

/**
 * The text of a snippet body as the model is shown it (`search_snippets`' preview).
 *
 * `snippets.content` has three stored forms: a ProseMirror doc as JSON, a plain text (the
 * lines an AI wrote) and an HTML (the `getHTML()` that a person's detail field saves). The
 * renderer reads them with the editor's schema (`snippetBodyText`); this core cannot (it
 * imports no TipTap and no DOM), so the HTML is read here by one forward scan of the string.
 * The result is the raw text: the caller folds the white space and cuts the length.
 *
 * - empty, null, or "{}" (the renderer reads "{}" as an empty body): ""
 * - a doc JSON: exactly what `prosemirrorToText` gave before (ruby, hardBreak and mention
 *   have no text in a doc, and the text of a doc is never read as HTML)
 * - a stored HTML: its text (see `htmlText`)
 * - anything else, which includes a body that only looks like JSON ("2024", "true", "null",
 *   `{"a":1}`, `[1]`): the string itself
 */
export function storedBodyPreviewText(raw: string | null | undefined): string {
  if (raw == null || raw === "" || raw === "{}") return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && isDocJson(trimmed)) {
    return prosemirrorToText(raw);
  }
  return isStoredBodyHtml(raw) ? htmlText(raw) : raw;
}

function isDocJson(trimmed: string): boolean {
  try {
    const value: unknown = JSON.parse(trimmed);
    return (
      typeof value === "object" &&
      value !== null &&
      (value as { type?: unknown }).type === "doc"
    );
  } catch {
    return false;
  }
}
