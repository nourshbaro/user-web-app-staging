import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ar } from "../i18n/messages/ar.ts";
import { en } from "../i18n/messages/en.ts";

// v3 Register "Address (optional)": screen state sent as `address` with every
// registration ("" when empty, otherwise trimmed). Request shapes are
// behaviour-tested in src/services/authIdentifiers.test.mjs.

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("the address is screen state passed to authService.register, before the document", async () => {
  const screen = await read("../app/auth.tsx");
  assert.match(screen, /const \[address, setAddress\] = useState\(""\);/);
  const submit = screen.slice(screen.indexOf(`if (mode === "register") {`), screen.indexOf(`if (mode === "otp") {`));
  assert.match(submit, /toBackendPhoneDigits\(registrationPhone\.canonicalPhone\),\s*address,\s*lease\?\.document,/);
  // Optional: no validation or blocking rule refers to it.
  assert.doesNotMatch(strip(submit), /address\s*(?:\.trim\(\)\s*)?(?:===|!==|\.length|\)\s*\{)|!address/);
  // The pending-integration placeholder is gone.
  assert.doesNotMatch(screen, /PendingAddressField|PENDING BACKEND INTEGRATION|pendingAddress/);
});

test("the service always sends a trimmed address, and the request type declares it", async () => {
  const service = strip(await read("../services/auth.ts"));
  const register = service.slice(service.indexOf("async register("), service.indexOf("async me()"));
  assert.match(register, /phone: string,\s*address: string,\s*document\?: RegistrationDocument,/);
  assert.match(register, /address: address\.trim\(\),/);
  // Multipart copies every body field, so the address is a text part even when empty.
  assert.match(service, /for \(const \[key, value\] of Object\.entries\(body\)\) form\.append\(key, value\);/);
  const types = await read("../types.ts");
  const request = types.slice(types.indexOf("export type RegisterRequest"), types.indexOf("};", types.indexOf("export type RegisterRequest")));
  assert.match(request, /\baddress: string;/);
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
    `t("auth.field.addressOptional")`,
    `<RegistrationDocuments`,
  ].map((needle) => {
    const at = form.indexOf(needle);
    assert.ok(at >= 0, needle);
    return at;
  });
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Return-key chain follows the visible order; the multiline address keeps Return for new lines.
  assert.match(form, /onSubmitEditing=\{\(\) => phoneRef\.current\?\.focus\(\)\}/);
  assert.match(form, /onSubmitEditing=\{\(\) => emailRef\.current\?\.focus\(\)\}/);
  assert.match(form, /onSubmitEditing=\{\(\) => addressRef\.current\?\.focus\(\)\}/);
  const field = form.slice(form.indexOf(`ref={addressRef}`), form.indexOf(`<RegistrationDocuments`));
  assert.match(field, /value=\{address\}\s*onChangeText=\{setAddress\}/);
  assert.match(field, /\bmultiline\b/);
  assert.doesNotMatch(field, /onSubmitEditing|maxLength/);
});

test("the Mobile number label matches the other field labels", async () => {
  const screen = await read("../app/auth.tsx");
  const phone = await read("../components/InternationalPhoneInput.tsx");
  // The auth screen's labels: AppText meta + muted, 4pt start padding, weight 500.
  assert.match(screen, /<AppText variant="meta" tone="muted" style=\{local\.label\}>\{label\}<\/AppText>/);
  assert.match(screen, /label: \{ paddingStart: 4, fontWeight: "500" as const \}/);
  assert.match(phone, /<AppText variant="meta" tone="muted" style=\{styles\.label\}>\s*\{label\}\s*<\/AppText>/);
  assert.match(phone, /label: \{\s*paddingStart: 4,\s*fontWeight: "500",\s*\}/);
  // Neither carries a required asterisk.
  assert.doesNotMatch(en["auth.field.mobile"] + en["auth.field.firstName"], /\*/);
});

test("address and section copy exist in English and Arabic", () => {
  for (const key of ["auth.field.addressOptional", "auth.field.addressPlaceholder", "auth.register.additional", "auth.register.optional", "registrationDoc.addHint"]) {
    assert.equal(typeof en[key], "string", key);
    assert.equal(typeof ar[key], "string", key);
    assert.notEqual(ar[key], en[key], key);
  }
});
