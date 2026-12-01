import { parseCartTotal } from "@/lib/cartTotal";
import { ApiError, apiRequest, unwrapData } from "@/services/api";
import type { AddCartRequest, CartItem, CartResponse, UpdateCartRequest } from "@/types";

function titleFromMatch(match?: { home_team?: string; away_team?: string }) {
  return match?.home_team && match?.away_team ? `${match.home_team} vs ${match.away_team}` : undefined;
}

export function getCartItems(cart?: CartResponse["cart"]): CartItem[] {
  if (!cart) return [];
  if (Array.isArray(cart.items) && cart.items.length) return cart.items;
  return (cart.matches ?? []).flatMap((match) =>
    (match.items ?? []).map((item) => ({
      ...item,
      match_id: String(item.match_id ?? match.match_id),
      match_title: item.match_title ?? titleFromMatch(match.match_info),
    })),
  );
}

// Legacy `{ checkout_session_id, expires_at, cart }` or the documented
// envelope `{ success: true, message, data: { ...same } }` (Pattern 7). An
// explicit `success: false` is never a cart, whatever it carries.
export function normalizeCartPayload(payload: unknown): CartResponse {
  return normalize(payload);
}

function normalize(payload: unknown): CartResponse {
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const nested = record?.data && typeof record.data === "object" ? record.data as Record<string, unknown> : null;
  // HTTP 2xx carrying `success: false`: an ApiError with the body, so the
  // existing error presentation shows the backend's public message.
  if (record?.success === false || nested?.success === false) {
    throw new ApiError("Unexpected cart response.", 200, record);
  }
  if (record && "success" in record && record.success !== true) throw new Error("Unexpected cart response.");
  const candidate = unwrapData(payload as CartResponse | { data: CartResponse });
  if (!candidate?.cart || typeof candidate.cart !== "object" || Array.isArray(candidate.cart) ||
      typeof candidate.checkout_session_id !== "string" || !candidate.checkout_session_id.trim()) {
    throw new Error("Unexpected cart response.");
  }
  return {
    ...candidate,
    cart: {
      ...candidate.cart,
      // Unavailable stays NaN, never 0 (0 means a free order).
      total: parseCartTotal(candidate.cart.total),
      currency: candidate.cart.currency ?? "USD",
      items: getCartItems(candidate.cart),
    },
  };
}

export const cartService = {
  async add(data: AddCartRequest) {
    return normalize(await apiRequest("/cart/items", { method: "POST", body: JSON.stringify(data) }));
  },

  async get(sessionId: string) {
    const cart = normalize(await apiRequest(`/cart?checkout_session_id=${encodeURIComponent(sessionId)}`));
    if (cart.checkout_session_id !== sessionId) throw new Error("Unexpected cart session.");
    return cart;
  },

  async update(lockKey: string, payload: UpdateCartRequest) {
    return normalize(await apiRequest(`/cart/items/${encodeURIComponent(lockKey)}`, { method: "PATCH", body: JSON.stringify(payload) }));
  },

  async remove(lockKey: string) {
    await apiRequest(`/cart/items/${encodeURIComponent(lockKey)}`, { method: "DELETE" });
  },
};
