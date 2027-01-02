export class CodexContextReadError extends Error {
  readonly notified?: boolean;
}

export function isCodexContextReadError(error: unknown): boolean {
  return (
    error instanceof CodexContextReadError ||
    (typeof error === "object" &&
      error !== null &&
      "diagnostics" in error &&
      Array.isArray(error.diagnostics) &&
      error.diagnostics.some(
        (diagnostic) => diagnostic?.cause instanceof CodexContextReadError,
      ))
  );
}
