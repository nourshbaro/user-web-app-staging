// Backend response normalization (API-BREAKING-CHANGES; docs/API_CONTRACT_MIGRATION.md).
// Fixtures are sanitized shapes from the backend document and the legacy shapes this app
// already read. They are not staging observations, and nothing here runs on a device.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { normalizeCheckoutSubmitResponse } from "./checkoutSubmitResponse.ts";
import { cardSubmitCompletion, freeSubmitCompletion } from "./cardPaymentResult.ts";
import { credentialMessage, credentialOutcome, credentialUserId, statesFailure, uploadedAvatar } from "./authCredentialOutcome.ts";
import { parseInboxNotifications, parseUnreadCount } from "./notificationInbox.ts";
import { forgotPasswordOutcome } from "./passwordRecovery.ts";
import { readZoneSeatsResponse } from "./zoneSeatsResponse.ts";

const envelope = (data, message = null) => ({ success: true, message, data });

// --- Pattern 7: checkout -------------------------------------------------------------------

test("checkout: the documented envelope reads like the legacy body; completion rules unchanged", () => {
  const paid = { order_number: 100023, status: "paid" };
  assert.deepEqual(normalizeCheckoutSubmitResponse(paid), paid);
  const wrapped = normalizeCheckoutSubmitResponse(envelope(paid));
  assert.equal(wrapped.order_number, 100023);
  assert.equal(cardSubmitCompletion(wrapped), "complete");
  assert.equal(freeSubmitCompletion(wrapped), "complete");
});

test("checkout: success: true, 201 or an order number alone never completes", () => {
  for (const data of [{ order_number: 100023 }, { order_number: 100023, status: "pending_payment" }, {}]) {
    assert.equal(cardSubmitCompletion(normalizeCheckoutSubmitResponse(envelope(data))), "unresolved", JSON.stringify(data));
  }
});

test("checkout: BLUE payment URL inside the envelope reaches the existing validator unchanged", () => {
  const result = normalizeCheckoutSubmitResponse(envelope({ order_id: 7, payment: { payment_url: "https://blue.example/pay/7" } }));
  assert.equal(result.payment.payment_url, "https://blue.example/pay/7");
  assert.equal(result.order_id, 7);
  // A card answer with a payment URL is still not complete.
  assert.equal(cardSubmitCompletion(result), "unresolved");
});

test("checkout: an explicit failure carries nothing a classifier could read as paid or as a redirect", () => {
  for (const body of [
    { success: false, message: "Declined", data: { order_number: 1, status: "paid", payment: { payment_url: "https://blue.example/x" } } },
    { success: true, data: { success: false, order_number: 1, status: "paid" } },
  ]) {
    const result = normalizeCheckoutSubmitResponse(body);
    assert.equal(result.success, false);
    assert.equal(result.order_number, undefined);
    assert.equal(result.payment, undefined);
    assert.equal(cardSubmitCompletion(result), "unresolved");
  }
});

test("checkout: unreadable bodies pass through and stay unresolved", () => {
  assert.equal(normalizeCheckoutSubmitResponse(null), null);
  assert.equal(cardSubmitCompletion(normalizeCheckoutSubmitResponse({ success: "yes", data: { order_number: 1, status: "paid" } })), "unresolved");
});

// --- Pattern 6: auth -----------------------------------------------------------------------

test("auth: token-issuing envelope is a session; OTP-mode envelope is a code request with user_id and message", () => {
  assert.equal(credentialOutcome(envelope({ user: { id: 1, email: "a@b.com" }, token: "1|abc" })), "session");
  const otp = envelope({ message: "Code sent.", user_id: 1, expires_at: "2026-11-30T12:00:00Z" });
  assert.equal(credentialOutcome(otp), "verify");
  assert.equal(credentialUserId(otp), "1");
  assert.equal(credentialMessage(otp), "Code sent.");
  // Legacy OTP body.
  assert.equal(credentialMessage({ message: "Code sent.", user_id: 1 }), "Code sent.");
});

test("auth: resend-otp / forgot-password message at either level; email_required kept", () => {
  assert.equal(credentialMessage({ success: true, message: "Code resent.", data: null }), "Code resent.");
  assert.equal(credentialMessage(envelope({ message: "Code resent." })), "Code resent.");
  assert.equal(credentialMessage(envelope({})), null);
  assert.equal(forgotPasswordOutcome(envelope({ reason: "email_required" })), "emailRequired");
  assert.equal(forgotPasswordOutcome({ reason: "email_required" }), "emailRequired");
  assert.equal(forgotPasswordOutcome(envelope({ message: "Sent." })), "codeSent");
});

test("auth: explicit failures are detected at either level", () => {
  assert.equal(statesFailure({ success: false, data: { token: "x", user: { id: 1 } } }), true);
  assert.equal(statesFailure({ success: true, data: { success: false } }), true);
  assert.equal(statesFailure(envelope({ token: "x" })), false);
  // The raw 403 login exceptions carry no `success` key and are handled as ApiError bodies.
  assert.equal(statesFailure({ reason: "email_unverified" }), false);
});

test("auth: saveSession refuses an explicit failure before storing a token", async () => {
  const source = await readFile(new URL("../services/auth.ts", import.meta.url), "utf8");
  const saveSession = source.slice(source.indexOf("async saveSession("), source.indexOf("async login("));
  assert.ok(saveSession.indexOf("statesFailure(payload)") > -1);
  assert.ok(saveSession.indexOf("statesFailure(payload)") < saveSession.indexOf("setToken("));
});

test("profile picture: legacy { avatar } and documented { data: { avatar } }; anything else is null", () => {
  assert.equal(uploadedAvatar({ avatar: "https://cdn.example/a.jpg" }), "https://cdn.example/a.jpg");
  assert.equal(uploadedAvatar(envelope({ avatar: "https://cdn.example/a.jpg" })), "https://cdn.example/a.jpg");
  for (const body of [{ success: false, data: { avatar: "x" } }, envelope({}), envelope(null), { success: true, avatar: "x", data: { avatar: "y" } }, {}, null]) {
    assert.equal(uploadedAvatar(body), null, JSON.stringify(body));
  }
});

// --- Pattern 5: notifications --------------------------------------------------------------

test("notifications: dedicated unread count reads data.unread_count; 0 is valid; failure throws", () => {
  assert.equal(parseUnreadCount({ unread_count: 3 }), 3);
  assert.equal(parseUnreadCount(envelope({ unread_count: 3 })), 3);
  assert.equal(parseUnreadCount(envelope({ unread_count: 0 })), 0);
  for (const body of [{ success: false, data: { unread_count: 0 } }, envelope({}), envelope({ unread_count: -1 }), envelope({ unread_count: "2" }), null]) {
    assert.throws(() => parseUnreadCount(body), JSON.stringify(body));
  }
});

test("notifications: the list keeps data and its sibling unread_count shape; [] valid; failure throws", () => {
  const list = { success: true, message: null, data: [{ id: 1, title: "Kickoff", is_unread: true }], unread_count: 1 };
  assert.equal(parseInboxNotifications(list).length, 1);
  assert.deepEqual(parseInboxNotifications({ ...list, data: [] }), []);
  assert.throws(() => parseInboxNotifications({ success: false, data: [] }));
});

// --- Pattern 2: seats ----------------------------------------------------------------------

test("seats: legacy { zone, seats }, envelope { data: { zone, seats } } and documented { data: Seat[] }", () => {
  const zone = { id: 4, name: "North" };
  const seats = [{ id: 1, status: "available" }];
  assert.deepEqual(readZoneSeatsResponse({ zone, seats }), { zone, seats });
  assert.deepEqual(readZoneSeatsResponse({ data: { zone, seats } }), { zone, seats });
  assert.deepEqual(readZoneSeatsResponse(envelope({ zone, seats })), { zone, seats });
  assert.deepEqual(readZoneSeatsResponse(envelope(seats)), { zone: undefined, seats });
  assert.deepEqual(readZoneSeatsResponse(envelope([])).seats, []);
  for (const body of [{ success: false, data: seats }, envelope(null), envelope([{ status: "x" }]), { zone }, null]) {
    assert.throws(() => readZoneSeatsResponse(body), JSON.stringify(body));
  }
});

// --- Pattern 7: cart (service transpiled with its two imports mapped, like checkout.test.mjs) --

test("cart: legacy body and documented envelope normalize identically; failures and malformed bodies throw", async () => {
  const { default: ts } = await import("typescript");
  const { Buffer } = await import("node:buffer");
  const source = await readFile(new URL("../services/cart.ts", import.meta.url), "utf8");
  const apiMock = `export const apiRequest = async () => ({ checkout_session_id: "other-session", cart: { items: [] } }); export function unwrapData(p) { return p && typeof p === "object" && "data" in p ? p.data : p; } export class ApiError extends Error { constructor(m, s, b) { super(m); this.status = s; this.body = b; } }`;
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
    .replace('from "@/services/api"', `from ${JSON.stringify(`data:text/javascript;base64,${Buffer.from(apiMock).toString("base64")}`)}`)
    .replace('from "@/lib/cartTotal"', `from ${JSON.stringify(new URL("./cartTotal.ts", import.meta.url).href)}`);
  const { cartService, normalizeCartPayload } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

  const cart = {
    checkout_session_id: "sess-1",
    expires_at: "2030-01-01T00:00:00Z",
    cart: { items: [{ lock_key: "lk-1", match_id: "9", quantity: 1 }], total: 20, currency: "USD" },
  };
  await assert.rejects(() => cartService.get("sess-1"), /Unexpected cart session/);
  const legacy = normalizeCartPayload(cart);
  assert.deepEqual(normalizeCartPayload(envelope(cart)), legacy);
  assert.equal(legacy.checkout_session_id, "sess-1");
  assert.equal(legacy.expires_at, "2030-01-01T00:00:00Z");
  for (const body of [{ success: false, data: cart }, envelope({ ...cart, success: false }), { success: "true", data: cart }, envelope(null), envelope({ cart: cart.cart })]) {
    assert.throws(() => normalizeCartPayload(body), JSON.stringify(body));
  }
  // HTTP 2xx + success: false: an ApiError (status 200) carrying the body, so the existing
  // userFacingError presentation shows the backend's message.
  assert.throws(
    () => normalizeCartPayload({ success: false, message: "The selected seats are no longer available." }),
    (error) => error.status === 200 && error.body?.message === "The selected seats are no longer available.",
  );
});
