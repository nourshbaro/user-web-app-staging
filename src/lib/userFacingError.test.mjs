import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("./userFacingError.ts", import.meta.url), "utf8");
const apiMock = `data:text/javascript;base64,${Buffer.from(`
  export class ApiError extends Error {
    constructor(message, status, body) { super(message); this.status = status; this.body = body; }
  }
  export class ApiTransportError extends Error {}
  export class ApiRequestPreparationError extends Error {
    constructor(message, reason) { super(message); this.reason = reason; }
  }
`).toString("base64")}`;
const executable = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText.replace(/from "(\.\.\/i18n\/[^"\n]+\.ts)"/g, (_, path) => `from ${JSON.stringify(new URL(path, import.meta.url).href)}`).replace('from "@/services/api"', `from ${JSON.stringify(apiMock)}`);
const moduleUrl = `data:text/javascript;base64,${Buffer.from(executable).toString("base64")}`;
const { userFacingError, backendProvidedError, backendResponseMessage, failureReason, reasonWithGuidance, unresolvedCheckoutMessage, registrationBackendMessage } = await import(moduleUrl);
const { ApiError, ApiTransportError, ApiRequestPreparationError } = await import(apiMock);

test("mobile unresolved checkout keeps both safe failure text and recovery guidance", () => {
  const guidance = "Check My Tickets before trying again.";
  const message = "Your payment was not successful.";
  assert.equal(unresolvedCheckoutMessage({ success: false, message }, guidance), `${message} ${guidance}`);
  assert.equal(unresolvedCheckoutMessage({ success: false, message: "Payment successful." }, guidance), guidance);
  assert.equal(unresolvedCheckoutMessage({ success: false, message: "SQLSTATE /var/www/payment.php" }, guidance), guidance);
  assert.equal(unresolvedCheckoutMessage({ success: true, message }, guidance), guidance);
  assert.equal(userFacingError(new ApiError("request failed", 500, { message }), "fallback"), message);
});

test("userFacingError surfaces the backend message and only falls back when absent", () => {
  assert.equal(
    userFacingError(new ApiError("request failed", 400, { message: "Email already registered" }), "fallback"),
    "Email already registered",
  );
  assert.equal(
    userFacingError(new ApiError("request failed", 422, { errors: { email: ["The email field is required."] } }), "fallback"),
    "The email field is required.",
  );
  assert.equal(
    userFacingError(new ApiError("Request failed with 500", 500, null), "fallback"),
    "Server error (500)",
  );
  assert.equal(
    userFacingError(new ApiTransportError("Unable to reach the server."), "fallback"),
    "Unable to reach the server.",
  );
  assert.equal(userFacingError(new Error("internal detail"), "fallback"), "fallback");
});

test("failureReason is the backend's or the transport's own reason, never raw exception text", () => {
  assert.equal(
    failureReason(new ApiError("request failed", 422, { message: "The billing.email field is required." })),
    "The billing.email field is required.",
  );
  assert.equal(failureReason(new ApiTransportError("Request timed out.")), "Request timed out.");
  assert.equal(failureReason(new ApiError("Request failed with 500", 500, null)), "Server error (500)");
  assert.equal(failureReason(new Error("internal detail")), null);
  assert.equal(failureReason(undefined), null);
});

test("reasonWithGuidance keeps the guidance after the reason, or alone without one", () => {
  assert.equal(
    reasonWithGuidance(new ApiError("request failed", 500, { message: "Server Error" }), "Check My Tickets."),
    "Server error (500) Check My Tickets.",
  );
  assert.equal(reasonWithGuidance(new Error("internal detail"), "Check My Tickets."), "Check My Tickets.");
});

test("backend-provided errors prefer message, error, then validation text", () => {
  assert.equal(
    backendProvidedError(new ApiError("request failed", 400, { message: "Payment unavailable" }), "fallback"),
    "Payment unavailable",
  );
  assert.equal(
    backendProvidedError(new ApiError("request failed", 400, { error: "Order not found" }), "fallback"),
    "Order not found",
  );
  assert.equal(
    backendProvidedError(new ApiError("request failed", 422, { errors: { order: ["Order is invalid"] } }), "fallback"),
    "Order is invalid",
  );
});

test("a backend error without a message never shows the transport text", () => {
  assert.equal(backendProvidedError(new ApiError("Request failed with 500", 500, null), "fallback"), "Server error (500)");
  assert.equal(backendProvidedError(new ApiError("Request failed with 502", 502, { message: "  " }), "fallback"), "Server error (502)");
  assert.equal(userFacingError(new ApiError("Request failed with 500", 500, {}), "fallback"), "Server error (500)");
});

test("PDF response extraction ignores blanks and supports validation text", () => {
  assert.equal(
    backendResponseMessage({ message: "", error: "PDF authorization failed" }),
    "PDF authorization failed",
  );
  assert.equal(
    backendResponseMessage({ errors: { order: ["PDF order is invalid"] } }),
    "PDF order is invalid",
  );
});

test("transport errors retain their stable message and unknown errors use fallback", () => {
  assert.equal(
    backendProvidedError(new ApiTransportError("Unable to reach the server."), "fallback"),
    "Unable to reach the server.",
  );
  assert.equal(backendProvidedError(new Error("internal detail"), "fallback"), "fallback");
});

// Backend error messages (docs/API_CONTRACT_MIGRATION.md): public messages are shown, infrastructure
// detail never is, and an HTTP 2xx body stating `success: false` (raised as ApiError with status 200)
// reaches the same presentation.
test("backend business messages are shown; diagnostics fall back", () => {
  const business = "The selected seats are no longer available.";
  assert.equal(userFacingError(new ApiError("x", 409, { success: false, message: business }), "fallback"), business);
  assert.equal(userFacingError(new ApiError("x", 200, { success: false, message: business }), "fallback"), business);
  assert.equal(userFacingError(new ApiError("x", 422, { message: "لم يتبقَّ سوى 3 تذاكر." }), "fallback"), "لم يتبقَّ سوى 3 تذاكر.");
  for (const unsafe of [
    "SQLSTATE[23000]: Integrity constraint violation",
    "Error in /var/www/app/Http/Controller.php",
    "<b>Server Error</b>",
    "line one\nline two",
    "ErrorException: Undefined index",
    "Undefined variable $user",
    "password=hunter2",
    "",
    "x".repeat(501),
  ]) {
    assert.equal(userFacingError(new ApiError("x", 500, { message: unsafe }), "fallback"), "Server error (500)", unsafe);
  }
  // An unsafe top-level message does not hide a safe field message.
  assert.equal(
    userFacingError(new ApiError("x", 422, { message: "SQLSTATE[1]", errors: { seat: ["Seat taken."] } }), "fallback"),
    "Seat taken.",
  );
  // A plain Error (not an API answer) never shows its text.
  assert.equal(userFacingError(new Error("connect ECONNREFUSED 10.0.0.5:443"), "fallback"), "fallback");
});

test("a local preparation failure shows its own message, never the backend or connectivity copy", () => {
  const error = new ApiRequestPreparationError("Your document photos could not be prepared.", "serialization");
  assert.equal(failureReason(error), "Your document photos could not be prepared.");
  assert.equal(userFacingError(error, "fallback"), "Your document photos could not be prepared.");
  assert.equal(backendProvidedError(error, "fallback"), "Your document photos could not be prepared.");
});

test("registration messages: first safe candidate across Laravel and envelope shapes", () => {
  const submitted = { secrets: ["Hunter-Pass-77", "Hunter-Pass-77", "api-credential"], personal: ["fan@example.com", "96171123456"] };
  const pick = (body) => registrationBackendMessage(body, submitted);
  assert.equal(pick({ message: "The phone has already been taken.", errors: { phone: ["x"] } }), "The phone has already been taken.");
  assert.equal(pick({ errors: { id_document_back: ["The document back field is required."] } }), "The document back field is required.");
  assert.equal(pick({ errors: ["The uploaded document is invalid."] }), "The uploaded document is invalid.");
  assert.equal(pick({ error: { message: "The uploaded document is invalid.", errors: {} } }), "The uploaded document is invalid.");
  assert.equal(pick({ success: false, data: { errors: { email: ["The email has already been taken."] } } }), "The email has already been taken.");
  assert.equal(pick({ message: "رقم الهاتف مستخدم بالفعل." }), "رقم الهاتف مستخدم بالفعل.");
  // Generic upload names are fine; device filenames, URIs, paths and base64 are not.
  assert.equal(pick({ message: "id-document-front.jpg must be a JPEG image." }), "id-document-front.jpg must be a JPEG image.");
  assert.equal(pick({ message: "IMG_2041.HEIC is not supported." }), null);
  assert.equal(pick({ message: "Saved to content://media/external/images/42" }), null);
  assert.equal(pick({ message: "Failed at /private/var/mobile/Containers/Data/x" }), null);
  assert.equal(pick({ message: "data:image/jpeg;base64,abc" }), null);
  // An echoed secret is skipped for the next safe candidate; personal identifiers are removed.
  assert.equal(pick({ message: "Hunter-Pass-77 is too weak.", errors: { password: ["The password must contain a symbol."] } }), "The password must contain a symbol.");
  assert.equal(pick({ message: "Credential api-credential rejected." }), null);
  assert.equal(pick({ message: "The email \"fan@example.com\" has already been taken." }), "The email has already been taken.");
  assert.equal(pick({ message: "fan@example.com" }), null);
  // Debug dumps are never used, and nothing usable yields null for the localized fallback.
  assert.equal(pick({ message: "The phone has already been taken.", trace: [] }), null);
  assert.equal(pick({ message: "Server Error" }), null);
  assert.equal(pick(null), null);
  assert.equal(pick("The phone has already been taken."), null);
});

test("registration messages: submitted names, Unicode filenames and device paths never reach the user", () => {
  const submitted = {
    secrets: ["Hunter-Pass-77"],
    personal: ["Layla Haddad", "layla@example.com", "96171123456"],
  };
  const pick = (body) => registrationBackendMessage(body, submitted);
  // The submitted name (whole or in part) is removed from an otherwise useful message.
  assert.equal(pick({ message: "The name Layla Haddad has already been registered." }), "The name has already been registered.");
  assert.equal(pick({ message: "An account for Haddad already exists." }), "An account for already exists.");
  const arabic = { secrets: [], personal: ["ليلى حداد"] };
  assert.equal(registrationBackendMessage({ message: "الاسم ليلى حداد مسجل بالفعل." }, arabic), "الاسم مسجل بالفعل.");
  // A name made of an ordinary word removes only that exact word, not lowercase prose.
  assert.equal(registrationBackendMessage({ message: "The phone will be verified by SMS. Will Smith" }, { secrets: [], personal: ["Will Smith"] }),
    "The phone will be verified by SMS.");
  // Arabic and other Unicode image filenames are detail, not a message; the next safe candidate is used.
  for (const name of ["صورة_جواز.jpg", "جواز السفر.JPEG", "护照.png", "pàssport-scan.heic", "Ñame.jfif"]) {
    assert.equal(pick({ message: `${name} could not be processed.` }), null, name);
    assert.equal(pick({ message: `File ${name} rejected.`, errors: { id_document_front: ["The document front must be a JPEG image."] } }),
      "The document front must be a JPEG image.", name);
  }
  // Sensitive file paths in any script.
  for (const message of [
    "Saved at /sdcard/DCIM/Camera/x",
    "Stored /storage/emulated/0/صور/x",
    "Path ~/Documents/scans was rejected",
    "Read C:\\Users\\fan\\passport failed",
    "Read C:/uploads/tmp failed",
    "Share \\\\fileserver\\docs\\ failed",
    "Missing /data/data/com.lfaticketing.app/cache/x",
  ]) {
    assert.equal(pick({ message }), null, message);
  }
  // Legitimate validation messages that mention formats remain visible.
  for (const message of [
    "The id document front must be a file of type: jpg, jpeg, png.",
    "The id document front must be a JPEG image.",
    "id-document-back.jpg must not be larger than 3.5 MB.",
    "يجب أن تكون صورة الوثيقة بصيغة jpg.",
    "Use letters/digits only.",
  ]) {
    assert.equal(pick({ message }), message, message);
  }
});

test("registration messages: actionable field errors win over generic summaries; specific business messages are kept", () => {
  const submitted = { secrets: ["Hunter-Pass-77"], personal: ["96171123456"] };
  const pick = (body) => registrationBackendMessage(body, submitted);
  // A recognized generic summary yields to the specific field error.
  for (const summary of ["The given data was invalid.", "The given data was invalid", "Validation failed", "Unprocessable Entity", "البيانات المعطاة غير صالحة."]) {
    assert.equal(pick({ message: summary, errors: { phone: ["The phone has already been taken."] } }), "The phone has already been taken.", summary);
  }
  // Specific top-level business messages are kept as written, ahead of field errors.
  assert.equal(pick({ message: "Registration is closed for this event.", errors: { phone: ["The phone has already been taken."] } }),
    "Registration is closed for this event.");
  assert.equal(pick({ message: "The phone has already been taken. (and 1 more error)", errors: { phone: ["The phone has already been taken."] } }),
    "The phone has already been taken. (and 1 more error)");
  // An unsafe field error is skipped for the next safe one; the summary is still last.
  assert.equal(pick({
    message: "The given data was invalid.",
    errors: { password: ["Hunter-Pass-77 is too common."], id_document_front: ["صورة_جواز.jpg is unreadable."], phone: ["The phone format is invalid."] },
  }), "The phone format is invalid.");
  // With no specific safe message, the backend's own summary is used rather than inventing one.
  assert.equal(pick({ message: "The given data was invalid.", errors: { password: ["Hunter-Pass-77 is too common."] } }), "The given data was invalid.");
  // Nested envelopes keep the same preference.
  assert.equal(pick({ success: false, data: { message: "Validation failed", errors: { email: ["The email has already been taken."] } } }),
    "The email has already been taken.");
});
