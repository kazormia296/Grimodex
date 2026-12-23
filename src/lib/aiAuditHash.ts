export function compareUtf8(left: string, right: string): number {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index] - rightBytes[index];
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

export function canonicalizeAiAuditJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeAiAuditJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => compareUtf8(left, right))
        .map(([key, child]) => [key, canonicalizeAiAuditJson(child)]),
    );
  }
  return value;
}

export async function sha256AuditHex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

interface AiAuditHashInput {
  scopeId: string;
  projectId: string | null;
  sequence: number;
  eventId: string;
  executionId: string;
  operationId: string;
  parentExecutionId: string | null;
  pathId: string;
  eventType: string;
  timestamp: number;
  recordedAt: number;
  payloadSha256: string;
  prevHash: string;
}

export async function aiAuditEventHash(
  input: AiAuditHashInput,
): Promise<string> {
  // Preserve the Rust HashInput field order exactly; JSON object insertion
  // order is part of this private cross-runtime hash contract.
  return sha256AuditHex(
    JSON.stringify({
      scopeId: input.scopeId,
      projectId: input.projectId,
      sequence: input.sequence,
      eventId: input.eventId,
      executionId: input.executionId,
      operationId: input.operationId,
      parentExecutionId: input.parentExecutionId,
      pathId: input.pathId,
      eventType: input.eventType,
      timestamp: input.timestamp,
      recordedAt: input.recordedAt,
      payloadSha256: input.payloadSha256,
      prevHash: input.prevHash,
    }),
  );
}
