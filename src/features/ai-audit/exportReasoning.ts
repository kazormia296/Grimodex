import type { AiAuditJsonObject } from "./types";

export const REASONING_LIMITATION = "openai-reasoning-ciphertext-omitted";
const OMITTED = "[OMITTED:openai-reasoning-ciphertext]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 署名の場所だけを検査する。本文や tool_use.input は同じ形でも原文のまま残す。
function omitSignature(block: Record<string, unknown>): boolean {
  const { signature } = block;
  if (typeof signature !== "string" || !/"ec"|\\u/u.test(signature))
    return false;
  let meta: unknown;
  try {
    meta = JSON.parse(signature);
  } catch {
    // 途中で切れた継続項目を、そのまま診断用の写しに戻さない。
    block.signature = OMITTED;
    return true;
  }
  if (
    !isRecord(meta) ||
    typeof meta.id !== "string" ||
    typeof meta.ec !== "string" ||
    meta.ec === OMITTED
  ) {
    return false;
  }
  block.signature = JSON.stringify({ ...meta, ec: OMITTED });
  return true;
}

function omitSignatures(blocks: unknown, typed = false): boolean {
  if (!Array.isArray(blocks)) return false;
  let changed = false;
  for (const block of blocks) {
    if (isRecord(block) && (!typed || block.type === "thinking")) {
      if (omitSignature(block)) changed = true;
    }
  }
  return changed;
}

export function exportedChatMetadata(raw: unknown): unknown {
  if (!raw) return raw;
  let metadata: unknown;
  try {
    metadata = typeof raw === "string" ? JSON.parse(raw) : structuredClone(raw);
  } catch {
    // 壊れた JSON では欄の境界を復元できない。Unicode escape も生のまま出さない。
    return /thinking_blocks|signature|"ec|\\u/u.test(String(raw))
      ? OMITTED
      : raw;
  }
  if (!isRecord(metadata)) {
    return /thinking_blocks|signature|"ec/u.test(JSON.stringify(metadata))
      ? OMITTED
      : raw;
  }
  const blocks = metadata.thinking_blocks;
  if (blocks == null) return raw;
  if (
    !Array.isArray(blocks) ||
    blocks.some((block) => block != null && !isRecord(block))
  ) {
    if (!/"ec|\\u/u.test(JSON.stringify(blocks))) return raw;
    metadata.thinking_blocks = OMITTED;
  } else if (!omitSignatures(blocks)) {
    return raw;
  }
  return typeof raw === "string" ? JSON.stringify(metadata) : metadata;
}

function omitBodyReasoning(body: unknown): boolean {
  if (!isRecord(body)) return false;
  let changed = false;
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (
        isRecord(item) &&
        item.type === "reasoning" &&
        typeof item.encrypted_content === "string" &&
        item.encrypted_content !== OMITTED
      ) {
        item.encrypted_content = OMITTED;
        changed = true;
      }
    }
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (isRecord(message) && message.role === "assistant") {
        if (omitSignatures(message.content, true)) changed = true;
      }
    }
  }
  return changed;
}

// 保存時の省略より前の行にも、native 台帳と同じ位置の制限を適用する。
export function exportedAuditPayload(
  source: AiAuditJsonObject,
): AiAuditJsonObject {
  if (!source.request && !source.response) return source;
  const payload = structuredClone(source);
  const request: unknown = payload.request;
  const { response } = payload;
  let changed = isRecord(response) && omitSignatures(response.blocks, true);
  if (isRecord(request)) {
    if (Array.isArray(request.messages)) {
      for (const message of request.messages) {
        if (isRecord(message) && omitSignatures(message.thinkingBlocks))
          changed = true;
      }
    }
    const raw = request.body;
    if (typeof raw === "string") {
      try {
        const body: unknown = JSON.parse(raw);
        if (omitBodyReasoning(body)) {
          request.body = JSON.stringify(body);
          changed = true;
        }
      } catch {
        if (/encrypted_content|signature|\\u/u.test(raw)) {
          request.body = OMITTED;
          changed = true;
        }
      }
    } else if (omitBodyReasoning(request.body)) changed = true;
  }
  if (!changed) return source;
  const limitations = Array.isArray(payload.limitations)
    ? payload.limitations
    : [];
  return {
    ...payload,
    ...(payload.captureState === "complete" ? { captureState: "partial" } : {}),
    limitations: [...new Set([...limitations, REASONING_LIMITATION])],
  };
}
