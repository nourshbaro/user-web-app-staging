import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { toBackendPhoneDigits, updateNationalPhone } from "../lib/phoneNumber.ts";
import { registrationName } from "../lib/registrationName.ts";
import { createRegistrationDocuments } from "../lib/registrationDocuments.ts";
import {
  ExpoFormData,
  SyntheticExpoFile,
  expoSerialize,
  memoryUploadFiles,
  parseMultipart,
  syntheticJpeg,
} from "../lib/expoMultipart.harness.mjs";
import { en } from "../i18n/messages/en.ts";

function moduleUrl(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

/**
 * Loads the real `authService` with `apiRequest` replaced by a recorder that
 * answers `respond(path, body)`. `persistedUser` is what storage returns.
 */
async function loadAuthService({ respond = () => ({}), persistedUser = null, uploadFiles = memoryUploadFiles() } = {}) {
  // The registration transport the mocked apiRequest "sends" through: it
  // records the call and answers with headers only (`httpStatus`, default 200).
  const transport = {
    fetch: async (url) => {
      globalThis.__authTest.transportFetches.push(url);
      return { ok: true, status: globalThis.__authTest.httpStatus ?? 200 };
    },
    failedBeforeSending: () => false,
  };
  globalThis.__authTest = { calls: [], tokens: [], saved: [], transportFetches: [], respond, persistedUser, uploadFiles, transport };
  const apiSource = `
    export class ApiError extends Error {
      constructor(message, status, body) { super(message); this.status = status; this.body = body; }
    }
    export class ApiTransportError extends Error {
      constructor(message, category) { super(message); this.category = category; }
    }
    export class ApiRequestPreparationError extends Error {
      constructor(message, reason, originalError) { super(message); this.reason = reason; this.originalError = originalError; }
    }
    // Multipart bodies go through Expo's real serializer (what expo/fetch
    // runs before sending); a part it cannot encode fails here as on device.
    export async function apiRequest(path, init = {}) {
      const state = globalThis.__authTest;
      let body;
      if (typeof init.body === "string") body = JSON.parse(init.body);
      else if (init.body) {
        state.formParts = [...init.body.entries()];
        body = await state.serialize(init.body);
      }
      state.calls.push({ path, body, init });
      if (init.transport) await init.transport.fetch(path, init);
      if (state.duringRequest) await state.duringRequest();
      return state.respond(path, body);
    }
    export const activateMaintenance = () => {};
    export const beginAuthenticationLogout = async () => ({ token: null });
    export const captureAuthenticationSnapshot = async () => ({ generation: 0, token: null });
    export const clearAuthentication = async () => {};
    export const invalidateAuthentication = async () => {};
    export const restoreAuthentication = async () => ({ status: "unauthenticated", authentication: { generation: 0, token: null } });
    export const setToken = async (token) => { globalThis.__authTest.tokens.push(token); };
    export const unwrapData = (value) => value?.data ?? value;
  `;
  const stubs = {
    "react-native": 'export const Platform = { OS: "web" };',
    "expo-file-system": "export class File {}",
    "@/lib/config": "export const config = { timeoutMs: 15000, apiBaseUrl: '', apiPassword: 'public-credential-value' };",
    // Identical data: modules are cached, so the stub reads the current test's state per call.
    "@/lib/registrationUploadFiles": `
      const current = () => globalThis.__authTest;
      export const registrationUploadFiles = new Proxy({}, { get: (_, key) => (...args) => current().uploadFiles[key](...args) });
      export const registrationUploadTransport = {
        name: "registration-upload-transport",
        fetch: (...args) => current().transport.fetch(...args),
        failedBeforeSending: (error) => current().transport.failedBeforeSending(error),
      };
    `,
    "@/lib/storage": "export const storage = { get: async () => globalThis.__authTest.persistedUser, set: async (_key, body) => { globalThis.__authTest.saved.push(JSON.parse(body)); }, remove: async () => {} };",
    "@/lib/profilePortal": "export const normalizePaginatedProfileResult = (payload) => payload;",
    "@/services/api": apiSource,
  };
  globalThis.__authTest.serialize = async (form) => {
    const { parts, contentType } = parseMultipart(await expoSerialize(form));
    return { contentType, parts };
  };
  const source = await readFile(new URL("./auth.ts", import.meta.url), "utf8");
  let executable = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/from "(\.\.\/i18n\/[^"\n]+\.ts)"/g, (_, path) => `from ${JSON.stringify(new URL(path, import.meta.url).href)}`);
  // The real pure module (no imports), as the service uses it.
  executable = executable.replace('from "@/lib/authCredentialOutcome"', `from ${JSON.stringify(new URL("../lib/authCredentialOutcome.ts", import.meta.url).href)}`);
  executable = executable.replace('from "@/lib/registrationUpload"', `from ${JSON.stringify(new URL("../lib/registrationUpload.ts", import.meta.url).href)}`);
  // The real message filter, over the same mocked transport errors.
  stubs["@/lib/userFacingError"] = ts.transpileModule(await readFile(new URL("../lib/userFacingError.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
    .replace(/from "(\.\.\/i18n\/[^"\n]+\.ts)"/g, (_, path) => `from ${JSON.stringify(new URL(path, new URL("../lib/", import.meta.url)).href)}`)
    .replace('from "@/services/api"', `from ${JSON.stringify(moduleUrl(apiSource))}`);
  for (const [specifier, stub] of Object.entries(stubs)) {
    executable = executable.replace(`from "${specifier}"`, `from ${JSON.stringify(moduleUrl(stub))}`);
  }
  const { authService } = await import(moduleUrl(executable));
  const api = await import(moduleUrl(apiSource));
  const { userFacingError } = await import(moduleUrl(stubs["@/lib/userFacingError"]));
  return {
    authService, api, userFacingError, state: globalThis.__authTest,
    calls: globalThis.__authTest.calls, tokens: globalThis.__authTest.tokens, saved: globalThis.__authTest.saved,
  };
}

const SESSION = { token: "session-token", user: { id: 6, name: "Fan", email: null, phone: "96171123456" } };

test("login with email sends { email, password, remember } and no phone", async () => {
  const { authService, calls, tokens } = await loadAuthService({ respond: () => SESSION });
  const result = await authService.login({ email: "fan@example.com" }, "secret", true);
  assert.equal(result.status, "authenticated");
  assert.deepEqual(calls[0].path, "/auth/login");
  assert.deepEqual(calls[0].body, { email: "fan@example.com", password: "secret", remember: true });
  assert.deepEqual(tokens, ["session-token"]);
});

test("login with a phone sends the normalized digits as { phone } and no email", async () => {
  const phone = updateNationalPhone("71 123 456", "LB");
  assert.equal(phone.validation, "valid");
  const digits = toBackendPhoneDigits(phone.canonicalPhone);
  assert.equal(digits, "96171123456");

  const { authService, calls } = await loadAuthService({ respond: () => SESSION });
  await authService.login({ phone: digits }, "secret", false);
  assert.deepEqual(calls[0].body, { phone: "96171123456", password: "secret", remember: false });
  assert.equal("email" in calls[0].body, false);
  assert.equal(calls[0].init.skipUnauthenticatedNotify, true);
});

test("an invalid phone never yields an identifier", () => {
  const invalid = updateNationalPhone("71 12", "LB");
  assert.equal(invalid.validation, "invalid");
  assert.equal(toBackendPhoneDigits(invalid.canonicalPhone), "");
  // An excluded country is never accepted either.
  assert.equal(updateNationalPhone("+972501234567", "LB").validation, "excluded-country");
});

test("First + Last name reach the backend as exactly one trimmed `name` (no name-part fields)", async () => {
  const { authService, calls } = await loadAuthService({ respond: () => SESSION });
  const result = registrationName("  Nour ", " Shbaro  ");
  assert.equal(result.ok, true);
  const phone = toBackendPhoneDigits(updateNationalPhone("71 123 456", "LB").canonicalPhone);
  await authService.register(result.name, null, "Abcdef12!", "Abcdef12!", phone, "");
  // The existing payload shape, unchanged: optional email omitted when empty,
  // digits-only phone, confirmation still sent.
  assert.deepEqual(calls[0].body, {
    name: "Nour Shbaro",
    password: "Abcdef12!",
    password_confirmation: "Abcdef12!",
    phone: "96171123456",
    address: "",
  });
  for (const field of ["first_name", "last_name", "firstName", "lastName", "email"]) {
    assert.equal(field in calls[0].body, false, `${field} is not sent`);
  }
});

test("a supplied email is still sent alongside the combined name", async () => {
  const { authService, calls } = await loadAuthService({ respond: () => SESSION });
  const result = registrationName("نور", "شبارو");
  await authService.register(result.name, "fan@example.com", "Abcdef12!", "Abcdef12!", "96171123456", "");
  assert.deepEqual(calls[0].body, {
    name: "نور شبارو",
    email: "fan@example.com",
    password: "Abcdef12!",
    password_confirmation: "Abcdef12!",
    phone: "96171123456",
    address: "",
  });
});

test("registration with an email sends it", async () => {
  const { authService, calls } = await loadAuthService({ respond: () => SESSION });
  await authService.register("Fan", "fan@example.com", "Abcdef12!", "Abcdef12!", "96171123456", "");
  assert.deepEqual(calls[0].body, {
    name: "Fan",
    email: "fan@example.com",
    password: "Abcdef12!",
    password_confirmation: "Abcdef12!",
    phone: "96171123456",
    address: "",
  });
});

test("registration without an email omits the field (backend: name, phone, password required)", async () => {
  const { authService, calls, tokens } = await loadAuthService({ respond: () => SESSION });
  await authService.register("Fan", null, "Abcdef12!", "Abcdef12!", "96171123456", "");
  assert.deepEqual(calls[0].body, {
    name: "Fan",
    password: "Abcdef12!",
    password_confirmation: "Abcdef12!",
    phone: "96171123456",
    address: "",
  });
  assert.equal("email" in calls[0].body, false);
  assert.deepEqual(tokens, ["session-token"]);
});

test("forgot-password sends exactly one identifier field", async () => {
  const { authService, calls } = await loadAuthService({ respond: () => ({ message: "If that account is registered, a reset code has been sent." }) });
  await authService.forgotPassword({ email: "fan@example.com" });
  await authService.forgotPassword({ phone: "96171123456" });
  assert.deepEqual(calls.map(({ path, body }) => [path, body]), [
    ["/auth/forgot-password", { email: "fan@example.com" }],
    ["/auth/forgot-password", { phone: "96171123456" }],
  ]);
  assert.ok(calls.every(({ init }) => init.skipUnauthenticatedNotify === true));
});

test("forgot-password returns the backend answer unchanged for the recovery owner to read", async () => {
  const answer = { message: "Please add an email to your account to reset your password.", reason: "email_required" };
  const { authService } = await loadAuthService({ respond: () => answer });
  assert.deepEqual(await authService.forgotPassword({ phone: "96171123456" }), answer);
});

test("add-email posts the exact { email, phone } payload and saves no session", async () => {
  const { authService, calls, tokens } = await loadAuthService({ respond: () => ({ message: "If that account is registered, a reset code has been sent." }) });
  await authService.addRecoveryEmail("96171123456", "test2@example.com");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/auth/forgot-password/add-email");
  assert.deepEqual(calls[0].body, { email: "test2@example.com", phone: "96171123456" });
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.skipUnauthenticatedNotify, true);
  assert.deepEqual(tokens, []);
});

test("add-email failure propagates (the screen keeps the step and the values)", async () => {
  const { authService } = await loadAuthService({
    respond: () => { throw Object.assign(new Error("Account not found."), { status: 422 }); },
  });
  await assert.rejects(authService.addRecoveryEmail("96171123456", "test2@example.com"), /Account not found/);
});

test("recovery OTP and reset send exactly the attempt's one recovery identity", async () => {
  const { authService, calls } = await loadAuthService({ respond: () => ({}) });
  await authService.verifyForgotPasswordOtp({ email: "fan@example.com" }, "123456");
  await authService.resetPassword({ email: "fan@example.com" }, "123456", "Newpass1!", "Newpass1!");
  await authService.verifyForgotPasswordOtp({ phone: "96171123456" }, "123456");
  await authService.resetPassword({ phone: "96171123456" }, "123456", "Newpass1!", "Newpass1!");
  assert.deepEqual(calls.map(({ path, body }) => [path, body]), [
    ["/auth/forgot-password/verify-otp", { email: "fan@example.com", code: "123456" }],
    ["/auth/reset-password", { email: "fan@example.com", code: "123456", password: "Newpass1!", password_confirmation: "Newpass1!" }],
    ["/auth/forgot-password/verify-otp", { phone: "96171123456", code: "123456" }],
    ["/auth/reset-password", { phone: "96171123456", code: "123456", password: "Newpass1!", password_confirmation: "Newpass1!" }],
  ]);
});

test("a phone-keyed verify the backend rejects propagates its own message (staging 2026-10-07)", async () => {
  const { authService } = await loadAuthService({
    respond: () => { throw Object.assign(new Error("The email field is required."), { status: 422 }); },
  });
  await assert.rejects(authService.verifyForgotPasswordOtp({ phone: "96171123456" }, "123456"), /The email field is required\./);
});

test("a phone-only account (email: null) is a valid /auth/me user and a valid persisted user", async () => {
  const user = {
    id: 6, name: "Fan", email: null, phone: "96171123456", avatar: null, email_verified_at: null,
    created_at: "2026-10-06T12:32:36.000000Z", updated_at: "2026-10-06T12:32:36.000000Z", deleted_at: null,
  };
  const { authService } = await loadAuthService({ respond: () => ({ data: user }), persistedUser: JSON.stringify(user) });
  assert.deepEqual(await authService.me(), user);
  assert.deepEqual(await authService.currentUser(), user);
});

test("a non-string, non-null email is still rejected", async () => {
  const { authService } = await loadAuthService({ persistedUser: JSON.stringify({ id: 6, email: 42 }) });
  await assert.rejects(authService.currentUser(), /invalid/);
});

test("an HTTP 2xx login body stating success: false stores nothing and carries the backend message", async () => {
  const body = { success: false, message: "Your account is suspended.", data: { token: "should-not-store", user: SESSION.user } };
  const { authService, tokens } = await loadAuthService({ respond: () => body });
  await assert.rejects(
    () => authService.login({ email: "fan@example.com" }, "secret", true),
    (error) => error.status === 200 && error.body?.message === "Your account is suspended." && error.message === "Your account is suspended.",
  );
  assert.deepEqual(tokens, []);
});

// ---------------------------------------------------------------------------
// Registration with an identity document: multipart through Expo's real
// serializer, request-owned upload copies, safe backend messages.
// ---------------------------------------------------------------------------

const FRONT = "file:///cache/ImageManipulator/2b1f.jpg";
const BACK = "file:///cache/ImageManipulator/7c9a.jpg";
const PASSWORD = "Synthetic-Pass-91";
const DIGITS = "96171123456";

function documentFiles() {
  return memoryUploadFiles({ [FRONT]: syntheticJpeg("front-bytes"), [BACK]: syntheticJpeg("back-bytes") });
}
const confirmed = (uri) => ({ uri, dispose() { throw new Error("the service never disposes a confirmed photo"); } });
const PASSPORT = { type: "passport", front: confirmed(FRONT) };
const CIVIL_ID = { type: "civil_id", front: confirmed(FRONT), back: confirmed(BACK) };

async function withExpoFormData(run) {
  const actual = globalThis.FormData;
  globalThis.FormData = ExpoFormData;
  try {
    return await run();
  } finally {
    globalThis.FormData = actual;
  }
}

async function registerWithDocument(harness, document, email = null, name = "Fan", address = "") {
  return withExpoFormData(() => harness.authService.register(name, email, PASSWORD, PASSWORD, DIGITS, address, document));
}

function assertUploadCleaned(files) {
  assert.equal(files.directories.size, 0, "request-owned upload copies are removed");
  assert.ok(files.removed.length >= 1);
  assert.ok(files.files.has(FRONT), "the confirmed front photo is kept");
  assert.ok(files.files.has(BACK), "the confirmed back photo is kept");
  assert.equal(files.files.size, 2, "no upload copy is left behind");
}

const partsByName = (call) => Object.fromEntries(call.body.parts.map((part) => [part.name, part]));

test("passport registration serializes real File parts through Expo's encoder and preserves the OTP outcome", async () => {
  const answer = { success: true, data: { user_id: 123 } };
  const uploadFiles = documentFiles();
  const harness = await loadAuthService({ respond: () => answer, uploadFiles });
  const result = await registerWithDocument(harness, PASSPORT, "fan@example.com");

  assert.equal(harness.calls.length, 1);
  const [call] = harness.calls;
  assert.equal(call.path, "/auth/register");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.skipUnauthenticatedNotify, true);
  assert.deepEqual(harness.state.transportFetches, ["/auth/register"], "document registration sends through the expo/fetch transport");
  assert.equal(call.init.transport.failedBeforeSending(new Error("x")), false, "with that transport's pre-send classification");
  assert.equal(call.init.headers, undefined, "the runtime sets the multipart Content-Type");
  assert.match(call.body.contentType, /^multipart\/form-data; boundary=----ExpoFetchFormBoundary/);

  const parts = partsByName(call);
  assert.deepEqual(call.body.parts.map((part) => part.name), [
    "name", "email", "password", "password_confirmation", "phone", "address", "id_document_type", "id_document_front",
  ]);
  assert.equal(parts.email.bytes.toString(), "fan@example.com");
  assert.equal(parts.address.bytes.toString(), "", "an empty address is still sent as a text field");
  assert.equal(parts.address.filename, null);
  assert.equal(parts.id_document_type.bytes.toString(), "passport");
  assert.equal(parts.id_document_front.filename, "id-document-front.jpg");
  assert.equal(parts.id_document_front.type, "image/jpeg");
  assert.deepEqual(new Uint8Array(parts.id_document_front.bytes), syntheticJpeg("front-bytes"));
  assert.ok(!("id_document_back" in parts), "a passport never sends a back image");

  // The former React Native `{ uri, name, type }` object is gone: file parts are File objects.
  const fileParts = harness.state.formParts.filter(([, value]) => typeof value === "object");
  assert.equal(fileParts.length, 1);
  for (const [, value] of fileParts) {
    assert.ok(value instanceof SyntheticExpoFile);
    assert.notEqual(value.uri, FRONT, "the request-owned copy is sent, not the confirmed photo");
  }

  assert.deepEqual(result, answer);
  assert.deepEqual(harness.tokens, []);
  assertUploadCleaned(uploadFiles);
});

test("civil ID registration sends both sides and saves only the account shape of the returned session", async () => {
  const uploadFiles = documentFiles();
  const harness = await loadAuthService({
    respond: () => ({ ...SESSION, user: { ...SESSION.user, id_document_front: "synthetic echo" } }),
    uploadFiles,
  });
  await registerWithDocument(harness, CIVIL_ID);
  const parts = partsByName(harness.calls[0]);
  assert.equal(parts.id_document_type.bytes.toString(), "civil_id");
  assert.ok(!("email" in parts), "an omitted email stays omitted");
  assert.equal(parts.address.bytes.toString(), "", "an empty address is still sent");
  for (const side of ["front", "back"]) {
    assert.equal(parts[`id_document_${side}`].filename, `id-document-${side}.jpg`);
    assert.equal(parts[`id_document_${side}`].type, "image/jpeg");
    assert.deepEqual(new Uint8Array(parts[`id_document_${side}`].bytes), syntheticJpeg(`${side}-bytes`));
  }
  assert.deepEqual(harness.tokens, ["session-token"]);
  assert.deepEqual(harness.saved, [SESSION.user]);
  assertUploadCleaned(uploadFiles);
});

test("the form's document lease keeps the confirmed photos alive for the whole request", async () => {
  const uploadFiles = documentFiles();
  const harness = await loadAuthService({ respond: () => SESSION, uploadFiles });
  const controller = createRegistrationDocuments();
  const owned = (uri) => ({ uri, dispose: () => uploadFiles.files.delete(uri) });
  controller.select("civil_id");
  controller.finish(controller.begin("front"), owned(FRONT));
  controller.finish(controller.begin("back"), owned(BACK));

  // auth.tsx's flow: borrow → register → clear on success → release.
  const lease = controller.borrow();
  harness.state.duringRequest = async () => {
    controller.clear(); // e.g. the screen loses focus mid-request
    assert.ok(uploadFiles.files.has(FRONT) && uploadFiles.files.has(BACK), "borrowed photos survive until release");
  };
  try {
    await withExpoFormData(() => harness.authService.register("Fan", null, PASSWORD, PASSWORD, DIGITS, "", lease.document));
  } finally {
    lease.release();
  }
  assert.equal(uploadFiles.files.has(FRONT) || uploadFiles.files.has(BACK), false, "released photos are disposed afterwards");
  assert.equal(uploadFiles.directories.size, 0);
});

test("backend validation and business messages are shown as the backend wrote them, with the HTTP status", async () => {
  const cases = [
    ["Laravel 422 top-level message", 422, {
      message: "The phone has already been taken.",
      errors: { phone: ["The phone has already been taken."] },
    }, "The phone has already been taken."],
    ["field-specific error only", 422, { errors: { id_document_front: ["The document front field is required."] } },
      "The document front field is required."],
    ["field error as a plain string", 422, { errors: { email: "The email has already been taken." } },
      "The email has already been taken."],
    ["nested error envelope", 400, { success: false, error: { message: "The uploaded document is invalid." } },
      "The uploaded document is invalid."],
    ["data envelope", 413, { success: false, message: null, data: { message: "The document exceeds the maximum allowed size." } },
      "The document exceeds the maximum allowed size."],
    ["echoed personal identifiers are removed", 422, { message: `The phone ${DIGITS} has already been taken.` },
      "The phone has already been taken."],
    ["an echoed password is skipped for the next safe candidate", 422, {
      message: `The password ${PASSWORD} is too weak.`,
      errors: { password: [`Password "${PASSWORD}" was rejected.`], phone: ["The phone has already been taken."] },
    }, "The phone has already been taken."],
  ];
  for (const [label, status, body, expected] of cases) {
    const uploadFiles = documentFiles();
    const harness = await loadAuthService({ uploadFiles });
    harness.state.respond = () => { throw new harness.api.ApiError("Request failed", status, body); };
    const error = await registerWithDocument(harness, CIVIL_ID).catch((thrown) => thrown);
    assert.ok(error instanceof harness.api.ApiError, label);
    assert.equal(error.status, status, `${label}: status preserved`);
    assert.equal(error.message, expected, label);
    assert.deepEqual(error.body, { message: expected }, `${label}: only the safe message is kept`);
    assert.equal(harness.userFacingError(error, "fallback"), expected, `${label}: shown to the user`);
    assert.equal(harness.calls.length, 1, `${label}: never retried`);
    assert.deepEqual(harness.tokens, []);
    assertUploadCleaned(uploadFiles);
  }
});

test("an explicit HTTP 2xx failure shows its backend message and stores nothing", async () => {
  for (const [body, expected] of [
    [{ success: false, message: "Registration is closed for this event.", token: "unexpected" }, "Registration is closed for this event."],
    [{ success: true, data: { success: false, message: "The uploaded document is invalid." } }, "The uploaded document is invalid."],
    [null, en["registrationDoc.requestFailed"]],
  ]) {
    const uploadFiles = documentFiles();
    const harness = await loadAuthService({ respond: () => body, uploadFiles });
    const error = await registerWithDocument(harness, PASSPORT).catch((thrown) => thrown);
    assert.ok(error instanceof harness.api.ApiError);
    assert.equal(error.status, 200);
    assert.equal(harness.userFacingError(error, "fallback"), expected);
    assert.equal(harness.calls.length, 1);
    assert.deepEqual(harness.tokens, []);
    assertUploadCleaned(uploadFiles);
  }
});

test("unsafe backend text is never shown; localized copy is used only when no safe message exists", async () => {
  const unsafe = [
    { message: "Invalid credential public-credential-value for this client." },
    { message: "Could not read file:///data/user/0/com.lfaticketing.app/cache/IMG_20261215.jpg" },
    { message: "Stored /storage/emulated/0/DCIM/passport_scan.jpg" },
    { message: "Rejected /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDAoKCw4LCw==" },
    { message: "Bearer 12|abcdefghijklmnopqrstuvwxyz is not valid" },
    { message: "Server Error", exception: "ErrorException", file: "/var/www/app/Http/Controllers/AuthController.php", line: 88, trace: [] },
    { errors: { password_confirmation: [PASSWORD] } },
  ];
  for (const body of unsafe) {
    const harness = await loadAuthService({ uploadFiles: documentFiles() });
    harness.state.respond = () => { throw new harness.api.ApiError("Request failed", 422, body); };
    const error = await registerWithDocument(harness, PASSPORT).catch((thrown) => thrown);
    assert.equal(error.status, 422);
    const shown = harness.userFacingError(error, "fallback");
    assert.equal(shown, en["registrationDoc.requestFailed"], JSON.stringify(body));
    assert.doesNotMatch(JSON.stringify(error.body), /public-credential-value|file:|IMG_|passport_scan|9j\/4AAQ|Bearer|AuthController|Synthetic-Pass/);
  }

  const statusFallbacks = [
    [413, en["registrationDoc.tooLarge"]],
    [429, en["registrationDoc.rateLimited"]],
    [500, "Server error (500)"],
    [502, "Server error (502)"],
  ];
  for (const [status, expected] of statusFallbacks) {
    const harness = await loadAuthService({ uploadFiles: documentFiles() });
    harness.state.respond = () => { throw new harness.api.ApiError(`Request failed with ${status}`, status, null); };
    const error = await registerWithDocument(harness, PASSPORT).catch((thrown) => thrown);
    assert.equal(error.status, status);
    assert.equal(harness.userFacingError(error, "fallback"), expected);
  }
});

test("timeouts and genuine connectivity failures keep their own messages and still clean up", async () => {
  for (const category of ["timeout", "network"]) {
    const uploadFiles = documentFiles();
    const harness = await loadAuthService({ uploadFiles });
    const original = new harness.api.ApiTransportError(`synthetic ${category}`, category);
    harness.state.respond = () => { throw original; };
    const error = await registerWithDocument(harness, CIVIL_ID).catch((thrown) => thrown);
    assert.equal(error, original, `${category} passes through unchanged`);
    assert.equal(harness.userFacingError(error, "fallback"), `synthetic ${category}`);
    assertUploadCleaned(uploadFiles);
  }
});

test("a multipart serialization failure is reported as a local preparation failure, not a connectivity problem", async () => {
  const uploadFiles = documentFiles();
  const harness = await loadAuthService({ uploadFiles });
  harness.state.respond = () => {
    throw new harness.api.ApiRequestPreparationError("prepared", "serialization", new Error("Unsupported FormDataPart implementation"));
  };
  const error = await registerWithDocument(harness, CIVIL_ID).catch((thrown) => thrown);
  assert.ok(error instanceof harness.api.ApiRequestPreparationError);
  assert.equal(error.reason, "serialization");
  const shown = harness.userFacingError(error, "fallback");
  assert.equal(shown, en["registrationDoc.uploadFailed"]);
  assert.notEqual(shown, en["transport.network"]);
  assertUploadCleaned(uploadFiles);
});

test("missing, unreadable or oversized local photos fail before any request, without a network message", async () => {
  const cases = [
    ["file-missing", { [FRONT]: syntheticJpeg("f") }, en["registrationDoc.fileMissing"]],
    ["file-empty", { [FRONT]: syntheticJpeg("f"), [BACK]: new Uint8Array(0) }, en["registrationDoc.uploadFailed"]],
    ["file-unreadable", { [FRONT]: syntheticJpeg("f"), [BACK]: Buffer.from("not a jpeg at all") }, en["registrationDoc.uploadFailed"]],
    ["file-tooLarge", { [FRONT]: syntheticJpeg("f", 3.5 * 1024 * 1024 + 1), [BACK]: syntheticJpeg("b") }, en["registrationDoc.tooLarge"]],
  ];
  for (const [reason, entries, expected] of cases) {
    const uploadFiles = memoryUploadFiles(entries);
    const harness = await loadAuthService({ uploadFiles });
    const error = await registerWithDocument(harness, CIVIL_ID).catch((thrown) => thrown);
    assert.ok(error instanceof harness.api.ApiRequestPreparationError, reason);
    assert.equal(error.reason, reason);
    assert.equal(harness.userFacingError(error, "fallback"), expected);
    assert.equal(harness.calls.length, 0, `${reason}: nothing was sent`);
    assert.equal(uploadFiles.directories.size, 0);
    for (const uri of Object.keys(entries)) assert.ok(uploadFiles.files.has(uri), `${reason}: a confirmed photo is never deleted`);
  }
});

const ARABIC_ADDRESS = "شارع الحمرا، بناية ٣\nالطابق الثاني، بيروت";

test("address: JSON registration sends it trimmed, keeping Arabic text and line breaks", async () => {
  const harness = await loadAuthService({ respond: () => SESSION });
  await harness.authService.register("Fan", null, PASSWORD, PASSWORD, DIGITS, `  \n${ARABIC_ADDRESS}\n  `);
  assert.deepEqual(JSON.parse(harness.calls[0].init.body), {
    name: "Fan", password: PASSWORD, password_confirmation: PASSWORD, phone: DIGITS, address: ARABIC_ADDRESS,
  });
  // Whitespace only counts as empty.
  await harness.authService.register("Fan", null, PASSWORD, PASSWORD, DIGITS, " \n\t ");
  assert.equal(JSON.parse(harness.calls[1].init.body).address, "");
});

for (const [label, document] of [["civil ID", CIVIL_ID], ["passport", PASSPORT]]) {
  test(`address: ${label} multipart registration appends it as a trimmed text field`, async () => {
    const uploadFiles = documentFiles();
    const harness = await loadAuthService({ respond: () => SESSION, uploadFiles });
    await registerWithDocument(harness, document, null, "Fan", `  ${ARABIC_ADDRESS} `);
    const parts = partsByName(harness.calls[0]);
    assert.equal(Buffer.from(parts.address.bytes).toString("utf8"), ARABIC_ADDRESS);
    assert.equal(parts.address.filename, null, "a text field, not a file");
    const names = harness.calls[0].body.parts.map((part) => part.name);
    assert.ok(names.indexOf("address") < names.indexOf("id_document_type"));
    assert.deepEqual(names.filter((name) => name.startsWith("id_document_")),
      document.type === "civil_id" ? ["id_document_type", "id_document_front", "id_document_back"] : ["id_document_type", "id_document_front"]);
    assertUploadCleaned(uploadFiles);
  });
}

test("registration without a document keeps the exact JSON request and no transport override", async () => {
  const harness = await loadAuthService({ respond: () => SESSION });
  await harness.authService.register("Fan", null, PASSWORD, PASSWORD, DIGITS, "");
  assert.equal(typeof harness.calls[0].init.body, "string");
  assert.deepEqual(JSON.parse(harness.calls[0].init.body), {
    name: "Fan", password: PASSWORD, password_confirmation: PASSWORD, phone: DIGITS, address: "",
  });
  assert.ok(!("transport" in harness.calls[0].init));
  assert.equal(harness.state.uploadFiles.directories.size, 0);
  assert.deepEqual(harness.tokens, ["session-token"]);
});

test("explicit business failures keep the actual successful HTTP status (200, 201, 202)", async () => {
  for (const status of [200, 201, 202]) {
    const uploadFiles = documentFiles();
    const harness = await loadAuthService({ respond: () => ({ success: false, message: "Registration is closed for this event." }), uploadFiles });
    harness.state.httpStatus = status;
    const error = await registerWithDocument(harness, CIVIL_ID).catch((thrown) => thrown);
    assert.ok(error instanceof harness.api.ApiError);
    assert.equal(error.status, status, `success:false with HTTP ${status}`);
    assert.equal(harness.userFacingError(error, "fallback"), "Registration is closed for this event.");
    assert.deepEqual(harness.tokens, []);
    assertUploadCleaned(uploadFiles);
  }
});

test("registration shows the actionable field error over a generic summary, never the submitted name or device filenames", async () => {
  const cases = [
    ["generic summary with a specific field error", {
      message: "The given data was invalid.", errors: { phone: ["The phone has already been taken."] },
    }, "The phone has already been taken."],
    ["specific top-level business message", {
      message: "Registrations are paused until tomorrow.", errors: { phone: ["The phone has already been taken."] },
    }, "Registrations are paused until tomorrow."],
    ["unsafe field error with a safe alternative", {
      message: "The given data was invalid.",
      errors: { id_document_front: ["صورة_جواز.jpg could not be decoded."], id_document_back: ["The document back must be a JPEG image."] },
    }, "The document back must be a JPEG image."],
    ["submitted name is removed", { message: "The name Layla Haddad is already registered with this phone." },
      "The name is already registered with this phone."],
    ["Arabic filename is never shown", { message: "Could not read جواز_ليلى.jpg" }, en["registrationDoc.requestFailed"]],
    ["sensitive file path is never shown", { message: "Stored in /storage/emulated/0/DCIM/Camera" }, en["registrationDoc.requestFailed"]],
  ];
  for (const [label, body, expected] of cases) {
    const harness = await loadAuthService({ uploadFiles: documentFiles() });
    harness.state.respond = () => { throw new harness.api.ApiError("Request failed", 422, body); };
    const error = await registerWithDocument(harness, CIVIL_ID, null, "Layla Haddad").catch((thrown) => thrown);
    assert.equal(error.status, 422, label);
    assert.equal(harness.userFacingError(error, "fallback"), expected, label);
    assert.doesNotMatch(JSON.stringify(error.body ?? {}), /Layla|Haddad|جواز|storage\/emulated/, label);
  }
});

test("development diagnostics never contain backend prose, names, filenames or values", async () => {
  const source = await readFile(new URL("./auth.ts", import.meta.url), "utf8");
  const block = source.slice(source.indexOf("type RegistrationDiagnostics"), source.indexOf("async function registerWithDocument"));
  assert.ok(block.length > 0);
  assert.doesNotMatch(block, /\bmessage\b\s*[:?]/, "the diagnostics record has no message field");
  assert.doesNotMatch(source, /facts\.message/, "no backend message is ever recorded for diagnostics");
  // Only the permitted structured keys appear in the diagnostics record.
  const keys = [...block.matchAll(/^\s*(?:\/\/\s*)?(\w+):/gm)].map((match) => match[1]);
  for (const key of keys) {
    assert.ok([
      "classification", "status", "attachmentBytes", "durationMs", "documentType", "attachmentCount", "filesExist", "filesReadable",
    ].includes(key), `unexpected diagnostics key ${key}`);
  }

  // At runtime in a development build, nothing logged carries the backend's words or the user's values.
  const logged = [];
  const originals = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((level) => [level, console[level]]));
  const hadDev = "__DEV__" in globalThis;
  const previousDev = globalThis.__DEV__;
  globalThis.__DEV__ = true;
  for (const level of Object.keys(originals)) console[level] = (...args) => { logged.push(JSON.stringify(args)); };
  try {
    const harness = await loadAuthService({ uploadFiles: documentFiles() });
    harness.state.respond = () => {
      throw new harness.api.ApiError("Request failed", 422, { message: "Distinctive-Backend-Prose for Layla Haddad in جواز.jpg" });
    };
    await registerWithDocument(harness, CIVIL_ID, "layla@example.com", "Layla Haddad").catch(() => {});
  } finally {
    Object.assign(console, originals);
    if (hadDev) globalThis.__DEV__ = previousDev;
    else delete globalThis.__DEV__;
  }
  for (const entry of logged) {
    assert.doesNotMatch(entry, /Distinctive-Backend-Prose|Layla|Haddad|layla@example|جواز|Synthetic-Pass|public-credential|96171123456|file:\/\//);
  }
});
