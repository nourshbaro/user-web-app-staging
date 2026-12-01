/**
 * Reads a 2xx POST /checkout/mobile/submit answer into the legacy top-level
 * shape every consumer already reads (`order_id`, `order_number`, `status`,
 * `payment`, `reference`, ...). Pure module (docs/API_CONTRACT_MIGRATION.md).
 *
 * Accepted:
 * - legacy:   { order_id?, order_number?, status?, payment?, ... }
 * - envelope: { success: true, message, data: { ...same } }  (API-BREAKING-CHANGES, Pattern 7)
 *
 * This decides nothing about payment: `cardSubmitCompletion` /
 * `freeSubmitCompletion` (src/lib/cardPaymentResult.ts) and the BLUE redirect
 * validation stay the only completion rules. `success: true`, HTTP 201 or an
 * order number are never proof of a paid order by themselves.
 *
 * An explicit `success: false` (top level or inside `data`) becomes
 * `{ success: false, message? }` without any `data`, so no order, status or
 * payment URL inside it can reach a classifier. Anything unreadable is
 * returned as it came (the classifiers already treat it as unresolved).
 */
type Body = Record<string, unknown>;

const isRecord = (value: unknown): value is Body =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Fields that mark a legacy result carried at the top level. */
const LEGACY_RESULT_FIELDS = ["order_id", "order_number", "orders", "payment", "status", "reference", "payment_url"];

export function normalizeCheckoutSubmitResponse<T = unknown>(payload: unknown): T {
  if (!isRecord(payload)) return payload as T;

  if (payload.success === false || (isRecord(payload.data) && payload.data.success === false)) {
    const message = typeof payload.message === "string" ? payload.message : isRecord(payload.data) ? payload.data.message : undefined;
    return { success: false, ...(typeof message === "string" && message ? { message } : {}) } as T;
  }

  const hasLegacyFields = LEGACY_RESULT_FIELDS.some((field) => field in payload);
  if (payload.success === true && isRecord(payload.data) && !hasLegacyFields) {
    const { data, ...siblings } = payload;
    return { ...siblings, ...(data as Body) } as T;
  }

  return payload as T;
}
