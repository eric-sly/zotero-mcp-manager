/**
 * M03b-FIX2 · controlled error boundary for the typeChangePreview path.
 *
 * Only errors constructed by preview code are marked as safe to expose or
 * log. Native exceptions, non-Error throws, cause/stack and arbitrary strings
 * are never treated as safe even when their text mimics a known prefix.
 */
export type PreviewErrorCode =
  | "preview_invalid_request"
  | "preview_unsupported_properties"
  | "preview_unknown_target_type"
  | "preview_rule_verification"
  | "preview_error";

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.-]{1,32}$/;
const MAX_LISTED_IDENTIFIERS = 8;
const INVALID_IDENTIFIER = "[invalid]";

export class PreviewSafeError extends Error {
  readonly code: PreviewErrorCode;

  constructor(message: string, code: PreviewErrorCode = "preview_error") {
    super(message);
    this.name = "PreviewError";
    this.code = code;
  }
}

export function previewError(
  message: string,
  code: PreviewErrorCode = "preview_invalid_request",
): Error {
  return new PreviewSafeError(message, code);
}

export function isPreviewSafeError(error: unknown): error is PreviewSafeError {
  return error instanceof PreviewSafeError;
}

/**
 * Only short technical identifiers may appear in a response. Anything outside
 * the strict pattern or length is replaced by a fixed placeholder, so arbitrary
 * caller text is never echoed back.
 */
export function previewSafeIdentifier(value: unknown): string {
  if (typeof value === "string" && SAFE_IDENTIFIER.test(value)) return value;
  return INVALID_IDENTIFIER;
}

/**
 * Formats a bounded list of sanitized identifiers. Extra items are summarized
 * by count only and the raw list is never joined back together.
 */
export function previewSafeIdentifierList(values: string[]): string {
  const sorted = [...values].sort();
  const listed = sorted
    .slice(0, MAX_LISTED_IDENTIFIERS)
    .map((value) => previewSafeIdentifier(value));
  const hidden = sorted.length - listed.length;
  const suffix = hidden > 0 ? ` (+${hidden} more)` : "";
  return listed.join(", ") + suffix;
}
