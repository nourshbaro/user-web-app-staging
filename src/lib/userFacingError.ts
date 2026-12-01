import { translate } from "../i18n/runtime.ts";
import { ApiError, ApiTransportError } from "@/services/api";

/**
 * Why a request failed, as the backend (or the transport) put it: the
 * backend's `message` / `error` / first validation error, or the fixed
 * offline/timeout text. Null when neither gave a reason.
 */
export function failureReason(error: unknown): string | null {
  if (error instanceof ApiTransportError) return error.message;
  if (error instanceof ApiError) {
    return backendResponseMessage(error.body) ?? (error.status >= 500 ? translate("transport.serverError", { status: error.status }) : null);
  }
  return null;
}

export function userFacingError(error: unknown, fallback: string) {
  return failureReason(error) ?? fallback;
}

/**
 * The failure reason followed by guidance the user must still act on — e.g. a
 * payment whose outcome is unknown and may have gone through.
 */
export function reasonWithGuidance(error: unknown, guidance: string) {
  const reason = failureReason(error);
  return reason ? `${reason} ${guidance}` : guidance;
}

export function backendProvidedError(error: unknown, fallback: string) {
  if (error instanceof ApiTransportError) return error.message;
  if (!(error instanceof ApiError)) return fallback;

  // `ApiError.message` adds nothing beyond the body except the transport
  // text ("Request failed with 500"), which is never shown to users.
  return failureReason(error) ?? fallback;
}

/**
 * Text that looks like infrastructure detail rather than a public API message
 * (docs/API_CONTRACT_MIGRATION.md, "Backend error messages"): multi-line
 * dumps, markup, URLs, file paths, source files, SQL, exception class names,
 * PHP variables / namespaces, transport error codes, credential assignments.
 * Such text is never shown; the caller's fallback is used instead.
 */
const NON_PUBLIC_MESSAGE: readonly RegExp[] = [
  /[\u0000-\u001f\u007f]/,
  /<\s*\/?\s*[a-z!][^>]*>|^\s*(?:\{|\[\s*[{\"])/i,
  /\b[a-z][a-z0-9+.-]*:\/\//i,
  /(?:^|[\s("'])(?:[A-Za-z]:\\|\/(?:srv|var|usr|home|etc|opt|app|tmp|root|vendor|storage)\/)/,
  /\b[\w-]+\.(?:php|js|mjs|cjs|ts|tsx|py)\b/i,
  /\bSQLSTATE\b|\bSQL syntax\b|\bIntegrity constraint\b|\bPDOException\b/i,
  /\b[A-Z]\w+(?:Exception|Throwable|Error)\b|stack ?trace|traceback|\bat\s+[\w$.<>]+\s*\(/i,
  /\b(?:relation|column|table)\s+\"?[\w.]+\"?\s+does not exist\b/i,
  /\bBearer\s+\S+|\beyJ[\w-]{10,}|\b\d+\|[A-Za-z0-9]{16,}|\b[A-Z][A-Z0-9_]{2,}=\S/,
  /\$[a-z_][a-z0-9_]*/i,
  /\b[A-Z][A-Za-z0-9]*\\[A-Z][A-Za-z0-9\\]*/,
  /\bNo query results for model\b/i,
  /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH)\b/,
  /\b(?:bearer|password|secret|api[_-]?key|token)\s*[:=]/i,
];
const MAX_PUBLIC_MESSAGE_LENGTH = 500;

/** The trimmed text when it is a public backend message, else null. */
export function publicBackendMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > MAX_PUBLIC_MESSAGE_LENGTH || /^(?:internal )?server error\.?$/i.test(text)) return null;
  return NON_PUBLIC_MESSAGE.some((pattern) => pattern.test(text)) ? null : text;
}

export function backendResponseMessage(body: unknown) {
  if (!body || typeof body !== "object") return null;
  const structured = body as Record<string, unknown>;
  if ([structured, structured.data, structured.error].some((part) =>
    part && typeof part === "object" &&
      ("exception" in part || "trace" in part || ("file" in part && "line" in part)),
  )) return null;

  for (const value of [structured.message, structured.error]) {
    const message = publicBackendMessage(value);
    if (message) return message;
  }

  const validationErrors = structured.errors;
  if (validationErrors && typeof validationErrors === "object") {
    for (const value of Object.values(validationErrors)) {
      const single = publicBackendMessage(value);
      if (single) return single;
      if (Array.isArray(value)) {
        for (const item of value) {
          const message = publicBackendMessage(item);
          if (message) return message;
        }
      }
    }
  }

  return null;
}

export function unresolvedCheckoutMessage(body: unknown, guidance: string) {
  if (!body || typeof body !== "object" || !("success" in body) || body.success !== false) return guidance;
  const message = backendResponseMessage(body);
  const claims = message?.replace(/\b(?:not|never)\s+(?:(?:yet|been|be|successfully)\s+)*\w+\b|\b(?:did not|didn't|could not|couldn't|failed to)\s+\w+\b|(?:لم\s+يتم|لم\s+تتم|غير)\s+(?:الدفع|الشراء|بنجاح)/gi, "");
  if (claims && /\b(?:success\w*|succeeded|complete[ds]?|paid|approved|authori[sz]ed|captured|charged|issued|confirmed)\b|بنجاح|تم الدفع|تم الشراء/i.test(claims)) return guidance;
  return message ? `${message} ${guidance}` : guidance;
}

export function paymentError() {
  return translate("payment.generic");
}
