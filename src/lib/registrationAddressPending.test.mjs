import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ar } from "../i18n/messages/ar.ts";
import { en } from "../i18n/messages/en.ts";

// v3 Register adds "Address (optional)" before its backend contract exists.
// It is presentation only: never sent, persisted, validated or required.

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

/** PendingAddressField with its docblock, up to the end of its forwardRef call. */
function pendingAddressComponent(screen) {
  const declaration = screen.indexOf("const PendingAddressField = forwardRef");
  assert.ok(declaration > 0, "PendingAddressField exists");
  const start = screen.lastIndexOf("/**", declaration);
  const end = screen.slice(declaration).search(/\r?\n\}\);/);
  assert.ok(end > 0);
  return screen.slice(start, declaration + end).concat("\n});");
}

test("the address value lives only inside PendingAddressField", async () => {
  const screen = await read("../app/auth.tsx");
  const component = pendingAddressComponent(screen);
  assert.match(component, /PENDING BACKEND INTEGRATION/);
  assert.match(component, /useState\(""\)/);
  // The component exposes no value or change callback to the screen.
  assert.match(component, /forwardRef<TextInputInstance, \{ editable: boolean \}>/);
  const outside = screen.slice(0, screen.indexOf(component.slice(0, 40))) + screen.slice(screen.indexOf(component.slice(0, 40)) + component.length);
  assert.doesNotMatch(outside, /pendingAddress|setPendingAddress/);
});

test("registration submission, validation and payload never include an address", async () => {
  const screen = await read("../app/auth.tsx");
  const submit = screen.slice(screen.indexOf(`if (mode === "register") {`), screen.indexOf(`if (mode === "otp") {`));
  assert.ok(submit.includes("authService.register("));
  // (The existing "a valid address" comment there is about the email.)
  assert.doesNotMatch(submit, /pendingAddress|addressRef|\baddress\s*[:,)]|street/i);
  const service = await read("../services/auth.ts");
  const register = service.slice(service.indexOf("async register("), service.indexOf("async register(") + 2500);
  assert.doesNotMatch(register, /address/i);
  const types = await read("../types.ts");
  const registerRequest = types.slice(types.indexOf("RegisterRequest"), types.indexOf("}", types.indexOf("RegisterRequest")));
  assert.ok(registerRequest.length > 0);
  assert.doesNotMatch(registerRequest, /address/i);
  // Nothing persists it.
  const code = pendingAddressComponent(screen).replace(/\/\*\*[\s\S]*?\*\//, "");
  assert.doesNotMatch(code, /AsyncStorage|SecureStore|storage|authService|apiRequest|fetch\(/);
});

test("v3 Register order: required fields, then Additional information with email, address and ID document", async () => {
  const screen = await read("../app/auth.tsx");
  const form = screen.slice(screen.indexOf(`) : mode === "register" ? (`), screen.indexOf(`) : mode === "complete-phone" ? (`));
  const order = [
    `t("auth.field.firstName")`,
    `t("auth.field.lastName")`,
    `label={t("auth.field.mobile")}`,
    `label={t("auth.field.password")}`,
    `t("auth.field.confirmPassword")`,
    `t("auth.register.additional")`,
    `t("auth.field.emailOptional")`,
    `<PendingAddressField`,
    `<RegistrationDocuments`,
  ].map((needle) => {
    const at = form.indexOf(needle);
    assert.ok(at >= 0, needle);
    return at;
  });
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Return-key chain follows the visible order; the address field ends it without submitting.
  assert.match(form, /onSubmitEditing=\{\(\) => phoneRef\.current\?\.focus\(\)\}/);
  assert.match(form, /onSubmitEditing=\{\(\) => emailRef\.current\?\.focus\(\)\}/);
  assert.match(form, /onSubmitEditing=\{\(\) => addressRef\.current\?\.focus\(\)\}/);
  assert.doesNotMatch(pendingAddressComponent(screen), /onSubmitEditing/);
});

test("address and section copy exist in English and Arabic", () => {
  for (const key of ["auth.field.addressOptional", "auth.field.addressPlaceholder", "auth.register.additional", "auth.register.optional", "registrationDoc.addHint"]) {
    assert.equal(typeof en[key], "string", key);
    assert.equal(typeof ar[key], "string", key);
    assert.notEqual(ar[key], en[key], key);
  }
  // No copy claims the address is saved.
  assert.doesNotMatch(en["auth.field.addressOptional"] + en["auth.field.addressPlaceholder"], /saved|stored/i);
});
