# API Contract Migration (backend response envelope)

Last updated: 2026-12-01, second batch (documentation change authorized for this task). Intended contract: backend document **API-BREAKING-CHANGES** (Patterns 1–8), reconciled with **change-api-structure** and the staging observations of 2026-11-30. No auth, OTP, cart, checkout or payment request was sent anywhere for this batch. Nothing was run on a device or simulator.

## Evidence classes

STAGING-VERIFIED (observed raw on staging) · BACKEND-PROVIDED RESPONSE (exact body supplied by the backend team on 2026-12-01, not observed on staging) · BACKEND-DOCUMENTED (stated in API-BREAKING-CHANGES, not live-tested) · SOURCE-INSPECTED (this code's expectation) · UNVERIFIED (missing / ambiguous / conflicting).

STAGING-VERIFIED on 2026-11-30: `/matches/scheduled`, `/filters`, `/single/{id}`, `/competitions*` return `{ success: true, message: null, data }`; failures `{ success: false, message, errors? }`.

## Endpoint matrix

| Endpoint | Pattern | Previous expectation (SOURCE-INSPECTED) | New (BACKEND-DOCUMENTED) | Boundary / change | Legacy kept | Tests |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /auth/login`, `/auth/complete-phone`, `/auth/verify-otp`, `/auth/register` (token outcome) | 6 | `readToken` / `readUser` read top level and `data` | `data: { user, token }` | Already read `data`. `authService.saveSession` now refuses an explicit `success: false` before storing any token or user. | yes | `src/lib/apiContractMigration.test.mjs`, auth harness tests |
| `POST /auth/login` raw 403 `phone_required` / `email_unverified` | 6 exception | `phoneRequiredResult(error.body)`; otherwise the error propagates | unchanged | Unchanged (not enveloped; `statesFailure` is false for them). | — | same |
| `POST /auth/register` (OTP outcome) | 6 | `credentialOutcome` / `credentialUserId` (recurse into `data`); message from top-level `message` only | `data: { message, user_id, expires_at }` | `user_id` was already read. Message: `credentialMessage` now falls back to `data.message`, so the backend's "Code sent." is shown instead of the generic text. | yes | same |
| `POST /auth/resend-otp`, `/auth/forgot-password` | 6 | top-level message; `forgotPasswordOutcome` reads `reason` top level or in `data` | message / `{ reason: "email_required" }` | Message placement as above; `email_required` already compatible. | yes | same |
| `GET /auth/me` | 6 | `unwrapData` + `isUser` | `data: <user>` | Already compatible. Unchanged. | yes | existing |
| `POST /auth/profile-picture` | 6 | `response.avatar` (top level) | `data: { avatar }` | **Was a break** (avatar not updated, success toast still shown). `uploadedAvatar` reads both; no avatar / failure → error toast. | yes | same |
| `GET /cart`, `POST /cart/items` (201), `PATCH /cart/items/{lockKey}` | 7 | `unwrapData`, then `cart` + `checkout_session_id` required | `data: { ... }` | Already read `data`. Explicit or non-`true` `success` now throws (never a cart). | yes | same (transpiled service) |
| `POST /checkout/mobile/submit` (201) | 7 | `cardSubmitCompletion` / `freeSubmitCompletion` and BLUE URL read top-level fields | `data: <order result>` | **Was a break**: every card/free payment would be "unresolved" (checkout locked) and BLUE would not start. `checkoutService.submit` now normalizes with `src/lib/checkoutSubmitResponse.ts` (envelope → legacy shape; explicit failure → `{ success: false, message? }` with no data). Completion rules, BLUE validation, retry consent and cart clearing are unchanged. `src/app/checkout.tsx` was not edited. | yes | same, `src/services/checkout.test.mjs` |
| `GET /checkout/orders/{orderNumber}/status` | 7 | — | `data: {...}` | **No consumer** in this app. | — | — |
| `GET /portal/notifications` | 5 | `parseInboxNotifications`: `data` array | `data` + sibling `unread_count` | Already compatible; explicit failure now throws. | yes | same |
| `GET /portal/notifications/unread-count` | 5 | `parseUnreadCount`: `unread_count` or `data.unread_count`, non-negative integer, else throws | `data: { unread_count }` | Already compatible (zero kept); explicit failure now throws. | yes | same |
| `GET /portal/matches` | 2 and 4 | requires `{ data: [...] }` | `data: [...]` | Already compatible; explicit failure now rejected. | yes | existing `profilePortal` tests |
| `GET /portal/orders`, `/portal/tickets` | 4 | `normalizePaginatedProfileResult` (`data` + `meta`) | `data` + `meta` | Already compatible. Unchanged. | yes | existing |
| `GET /matches/{match}/zones/{zone}/seats` | 2 | `payload.data ?? payload`, then `seats ?? []` (malformed → empty map) | doc: `data: Seat[]` | `src/lib/zoneSeatsResponse.ts`: legacy `{ zone, seats }`, `{ data: { zone, seats } }`, documented `data: Seat[]`; failure / malformed → the seat map's error/retry state. `[]` valid. | yes | same, `matchesCache.test.mjs` |
| Maintenance | 8 | `apiRequest` 503 → `MaintenanceGuard`; probe is status-only | — | Not affected (no maintenance body read). | — | — |

Test harnesses that transpile `auth.ts`, `matches.ts` or `checkout.ts` into `data:` URLs were extended to map the new pure modules (`authIdentifiers`, `authSubmissionGuard`, `authSessionOwnership`, `matchesCache`, `checkout` tests). No assertion was weakened.

## Missing or contradictory contracts

1. **Zone seats**: legacy `{ zone, seats }` (docs/API_INTEGRATION.md) vs the document's "bare array". Both wrapped forms accepted; unverified.
2. **`/portal/matches`** in Pattern 2 and Pattern 4: this app has required `{ data: [...] }` since the endpoint was integrated, which matches Pattern 4 ("no meta, just data"). That is source evidence, not a staging observation.
3. **CheckoutSessionController**: no endpoint of it is called. `checkout_session_id` / `expires_at` come from cart responses (`src/services/cart.ts`, `src/lib/cartSession*.ts`).
4. **Tickets/LockController**: not called (seats are reserved through `POST /cart/items`).
5. **Raw 403 `email_unverified`**: handled as an ordinary login error (no code step), as before.

## Safeguards

Explicit failures never store a token/user, a cart, a completed payment or a new avatar. `success: true`, HTTP 201 or an order number are never payment proof; completion still requires the order `status: "paid"` without a payment URL. BLUE URL validation, payment retry consent, unknown-outcome locks, and the cart-clearing rule are unchanged. QR and ticket data still come only from the backend.

## Tests run (2026-12-01)

`node --test $(git ls-files --cached --others --exclude-standard '*.test.mjs')`: 1174/1174 pass (14 new in `src/lib/apiContractMigration.test.mjs`). `npx expo lint`: 0 errors, 2 warnings in code this batch did not change (`auth.tsx` `resendRecoveryCode`, `auth.ts` `fields`). `npx tsc --noEmit`: fails with React Native ref/navigation typing errors in 16 files (e.g. `src/components/ui.tsx`, `src/hooks/useOnboardingGate.ts`, `TextInput` refs in `src/app/auth.tsx`). None are on lines changed here; they are consistent with the pre-existing uncommitted `package.json` / `package-lock.json` changes. A clean baseline was not produced (no stash allowed). No native or device verification.

## Release compatibility and blockers (installed builds)

Updated code does not protect builds already on phones. From source, the earlier builds read the envelope for: login/register/verify/complete-phone tokens (`readToken` reads `data`), `me`, cart, notifications, portal lists, `email_required`. They do **not** read it for:

- `POST /checkout/mobile/submit`: card and free payments would be left unresolved with checkout locked, and BLUE could not start (fails safe, but blocks purchases);
- `POST /auth/profile-picture`: avatar not updated (success shown);
- seats `data: Seat[]` (if that is the shape): empty seat map instead of an error;
- OTP messages: generic text instead of the backend's (cosmetic).

**Blocker:** do not release the checkout envelope to production until either (a) the backend keeps the legacy checkout body for older app versions (versioned endpoint or app-version header), or (b) a forced update to a build containing these changes is in place (the app reads its update policy through `src/services/appUpdate.ts` / `src/lib/appUpdatePolicy.ts`; admin-dash manages app versions; the required minimum would have to be raised). Which builds are installed must be checked in store/EAS distribution.

## Outstanding staging verification

Authorized customer account: login, register (both outcomes), OTP, `me`, avatar, forgot-password, cart read, notifications and unread count, portal lists, a zone seats body. Checkout and payments need isolated inventory, CyberSource/BLUE sandbox and an agreed cleanup. Device checks: card, BLUE and free flows on iOS and Android against the envelope.

## Second batch (2026-12-01)

### Contracts

- **Staff login, staff me and admin maintenance** are backend-provided contracts. This customer app uses customer auth and the existing HTTP 503 maintenance signal.
- **CheckoutSessionController / LockController**: the backend states both follow Pattern 7. Neither is called directly; `checkout_session_id` / `expires_at` / lock keys come from cart answers, normalized by `src/services/cart.ts` (envelope-aware) before `CartContext` and `src/lib/cartSession*.ts` use them.

### Backend error messages (backend requirement)

Reused infrastructure: `apiRequest` throws `ApiError(status, body)`; screens show `userFacingError` / `reasonWithGuidance` / `backendProvidedError` (`src/lib/userFacingError.ts`), rendered as text.

- **Public-message filter** screens diagnostic and credential-like text. Safe 5xx messages are displayed. Missing or unsafe 5xx messages use a localized status fallback.
- **HTTP 2xx + `success: false`** now reaches the same presentation: `authService.saveSession` (login, register, verify-otp, complete-phone), avatar upload, cart reads/mutations and zone seats raise `ApiError(…, 200, body)`; nothing is stored. Test harnesses that stub `@/services/api` gained `ApiError` where needed.
- **Checkout**: a 2xx `success: false` remains unresolved in Card, BLUE and free checkout. Safe backend text accompanies existing recovery guidance. Completion, locks, cart clearing and retry eligibility still depend on the existing transaction checks.
- Raw 403 `phone_required` / `email_unverified`: unchanged (the structured reason decides the flow).

### TypeScript baseline (non-destructive)

`npx tsc --noEmit` reports 45 errors in 16 files (TS2322, TS2339, TS2345, TS2769, TS7006: React Native `TextInput` refs, navigation container refs, implicit `any`). Comparison in scratch copies with the same `node_modules` (installed react-native 0.88.1 / react 19.3.0, from the pre-existing uncommitted `package.json` upgrade; HEAD pins 0.86.3 / 19.2.3):

- A, HEAD source (`git archive`): the same 45 errors.
- B, current tree with only the migration files reverted to HEAD: the same 45 errors.
- C, current tree: the same 45 errors (identical file, code and message; line numbers aside).

Conclusion: **pre-existing**, caused by the installed dependency versions against HEAD source; not introduced or exposed by the migration. Not verified: HEAD source with HEAD dependencies (would need a reinstall). The two lint warnings (`resendRecoveryCode` in `src/app/auth.tsx`, `fields` in `src/services/auth.ts`) are present unchanged at HEAD.

### Tests (second batch)

`node --test $(git ls-files --cached --others --exclude-standard '*.test.mjs')`: 1176/1176 pass. `npx expo lint`: 0 errors, the 2 pre-existing warnings. Mobile backward-compatibility warning and release blocker above are unchanged.

## Independent verification scope

The supplied staff login, staff me and admin maintenance samples are backend-provided responses. The Word documents describe the intended envelope. Historical staging observations and offline fixture results have separate evidence. This review issued no backend requests. All 1,177 offline fixtures passed, and the Expo public config check succeeded. The current TypeScript run still has 45 errors across the same 16-file baseline. Checkout, payment-provider and device integration still require authorized verification.
