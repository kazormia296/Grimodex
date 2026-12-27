/**
 * The start of a stored HTML: a tag the schema puts at the top of a body, followed by a
 * white space, "/" or ">". It is a copy of `STORED_HTML_START` of the renderer's
 * `readStoredBody.ts` (the core cannot import it); `snippetPreviewParity.test.ts` fixes
 * the two to the same text and the same answers. It is tested on the body as it is stored
 * (not trimmed), as the renderer does.
 */
export const STORED_HTML_START =
  /^<(?:p|h[1-6]|blockquote|ul|ol|pre|table|div|hr)[ \t\r\n\f/>]/;

export const isStoredBodyHtml = (text: string): boolean =>
  STORED_HTML_START.test(text);
