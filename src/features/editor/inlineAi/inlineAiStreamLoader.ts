type InlineAiStreamingModule = typeof import("./inlineAiTransport");

export const loadInlineAiTransport = () => import("./inlineAiTransport");

/**
 * Keep the audit-heavy streaming transport out of the startup graph. The
 * transport module is awaited before it can begin or dispatch an execution,
 * so its fail-closed audit ordering remains unchanged.
 */
export const sendInlineAiStream: InlineAiStreamingModule["sendInlineAiStream"] =
  async (...args) => {
    const { sendInlineAiStream: send } = await loadInlineAiTransport();
    return send(...args);
  };
