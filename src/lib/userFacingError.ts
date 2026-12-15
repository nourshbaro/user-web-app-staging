import { translate } from "../i18n/runtime.ts";
import { ApiError, ApiRequestPreparationError, ApiTransportError } from "@/services/api";

/**
 * Why a request failed, as the backend (or the transport) put it: the
 * backend's `message` / `error` / first validation error, or the fixed
 * offline/timeout text. Null when neither gave a reason.
 */
export function failureReason(error: unknown): string | null {
  if (error instanceof ApiTransportError || error instanceof ApiRequestPreparationError) return error.message;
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
  if (error instanceof ApiTransportError || error instanceof ApiRequestPreparationError) return error.message;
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

/** Values a registration request submitted, for the echo filter below. */
export type SubmittedValues = {
  /** Never shown in any form: a candidate containing one is rejected. */
  secrets: readonly (string | null | undefined)[];
  /** The user's own identifiers: removed from an otherwise useful message. */
  personal: readonly (string | null | undefined)[];
};

/** The generic upload names, the only filenames a registration message may carry. */
const GENERIC_UPLOAD_NAME = /id-document-(?:front|back)\.jpg/gi;

/**
 * Identity-document and device detail a registration message must never
 * carry: base64 runs, local URIs, absolute paths, and any image filename in
 * any script (Arabic or other Unicode names included) other than the generic
 * upload names. Tested after the generic names are removed.
 */
const DOCUMENT_DETAIL: readonly RegExp[] = [
  /[A-Za-z0-9+/]{32,}={0,2}/,
  /\b(?:file|content|ph|assets-library|blob):\/|\bdata:[\w.+-]+\/[\w.+-]+[;,]/i,
  /(?:^|[\s("'«“=:])~?\/[\p{L}\p{N}._-]+\/|\\\\[\p{L}\p{N}._-]+\\|\b[A-Za-z]:[\\/]/u,
  /[^\s.,;:!?،"'«“(]\.(?:jpe?g|jfif|png|heic|heif|webp|gif|bmp|tiff?|dng|raw)(?![\p{L}\p{N}_])/iu,
];

/**
 * Recognized generic validation summaries (Laravel's default and close
 * variants). They are shown only when no specific safe message exists.
 */
const GENERIC_SUMMARY = /^(?:the given data (?:was|is) invalid|validation (?:failed|errors?)|(?:invalid|bad) (?:data|input|request)|unprocessable (?:entity|content)|the request is invalid|البيانات المعطاة غير صالحة|البيانات المدخلة غير صالحة|خطأ في التحقق)[.!]?$/iu;

/** Each candidate string in the backend's existing envelopes, most specific first. */
function messageCandidates(body: Record<string, unknown>): unknown[] {
  const candidates: unknown[] = [];
  const fieldErrors = (errors: unknown) => {
    if (typeof errors === "string") candidates.push(errors);
    else if (Array.isArray(errors)) candidates.push(...errors.flat());
    else if (errors && typeof errors === "object") {
      for (const value of Object.values(errors)) candidates.push(...[value].flat());
    }
  };
  const envelope = (part: unknown) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return;
    const record = part as Record<string, unknown>;
    candidates.push(record.message);
    if (typeof record.error === "string") candidates.push(record.error);
    fieldErrors(record.errors);
  };
  envelope(body);
  if (body.error && typeof body.error === "object") envelope(body.error);
  envelope(body.data);
  return candidates;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Patterns for the user's own submitted values, as whole words in any
 * script: each whole value (any case), then each word of a multi-word value
 * such as a name's parts (exact case, so a name like "Will" leaves the
 * ordinary word "will" alone). Longest first.
 */
function personalPatterns(personal: readonly string[]): RegExp[] {
  const pattern = (value: string, flags: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(value)}(?![\\p{L}\\p{N}])`, flags);
  const words = [...new Set(personal.flatMap((value) => value.split(/\s+/)))]
    .filter((word) => word.length >= 3 && !personal.includes(word));
  return [
    ...[...personal].sort((a, b) => b.length - a.length).map((value) => pattern(value, "giu")),
    ...words.sort((a, b) => b.length - a.length).map((word) => pattern(word, "gu")),
  ];
}

function withoutPersonalValues(text: string, personal: readonly RegExp[]) {
  let result = text;
  for (const pattern of personal) result = result.replace(pattern, "");
  if (result === text) return text;
  return result
    .replace(/"\s*"|'\s*'|“\s*”|«\s*»|\(\s*\)|\[\s*\]/g, "")
    .replace(/\s+([.,;:!?،])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * The first safe backend message of a registration failure: the top-level
 * `message`/`error`, Laravel `errors` (field → string | string[]), the
 * `error` and `data` envelopes. Each candidate must be a public message
 * (`publicBackendMessage`), must not echo a submitted secret or identity
 * document detail, and has the user's own submitted values (name, email,
 * phone) removed. An unsafe candidate is skipped for the next one. A
 * recognized generic summary ("The given data was invalid.") yields to any
 * specific safe message and is used only when there is none; null when no
 * candidate is usable.
 */
export function registrationBackendMessage(body: unknown, submitted: SubmittedValues): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const structured = body as Record<string, unknown>;
  if ([structured, structured.data, structured.error].some((part) =>
    part && typeof part === "object" &&
      ("exception" in part || "trace" in part || ("file" in part && "line" in part)),
  )) return null;
  const secrets = submitted.secrets.filter((value): value is string => typeof value === "string" && value.length >= 3);
  const personal = personalPatterns(submitted.personal
    .filter((value): value is string => typeof value === "string" && value.trim().length >= 3)
    .map((value) => value.trim()));

  let summary: string | null = null;
  for (const candidate of messageCandidates(structured)) {
    const text = publicBackendMessage(candidate);
    if (!text) continue;
    if (secrets.some((secret) => text.includes(secret))) continue;
    const withoutGenericNames = text.replace(GENERIC_UPLOAD_NAME, "");
    if (DOCUMENT_DETAIL.some((pattern) => pattern.test(withoutGenericNames))) continue;
    const message = withoutPersonalValues(text, personal);
    if (!/[\p{L}]{2,}/u.test(message)) continue;
    if (!GENERIC_SUMMARY.test(message)) return message;
    summary ??= message;
  }
  return summary;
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
