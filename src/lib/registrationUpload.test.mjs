import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import {
  ExpoFormData,
  FetchError,
  expoSerialize,
  memoryUploadFiles as memoryFiles,
  parseMultipart,
  syntheticJpeg,
} from "./expoMultipart.harness.mjs";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_TOTAL_BYTES } from "./registrationDocuments.ts";
import {
  failedBeforeSending,
  prepareRegistrationUpload,
  RegistrationUploadError,
  REGISTRATION_UPLOAD_LIMITS,
} from "./registrationUpload.ts";

const FRONT = "file:///cache/ImageManipulator/2b1f.jpg";
const BACK = "file:///cache/ImageManipulator/7c9a.jpg";
const photo = (uri) => ({ uri, dispose() { throw new Error("the upload must never dispose a confirmed photo"); } });
const civil = { type: "civil_id", front: photo(FRONT), back: photo(BACK) };
const passport = { type: "passport", front: photo(FRONT) };
const sources = () => ({ [FRONT]: syntheticJpeg("front-bytes"), [BACK]: syntheticJpeg("back-bytes") });

async function rejectsWith(promise, reason) {
  await assert.rejects(promise, (error) => error instanceof RegistrationUploadError && error.reason === reason);
}

// ---------------------------------------------------------------------------
// The actual installed Expo serializer (the device failure, reproduced).
// ---------------------------------------------------------------------------

test("Expo's real serializer rejects the former React Native URI-object part before anything is sent", async () => {
  const form = new ExpoFormData();
  form.append("id_document_type", "passport");
  form.append("id_document_front", { uri: FRONT, type: "image/jpeg", name: "id-document-front.jpg" });
  const error = await expoSerialize(form).then(() => null, (thrown) => thrown);
  assert.ok(error, "the URI object pattern must fail in expo/fetch's serializer");
  assert.match(error.message, /Unsupported FormDataPart implementation/);
  // Raised before NativeRequest.start: a local failure, never "unable to reach the server".
  assert.equal(failedBeforeSending(error), true);
});

test("only Expo's known serializer errors count as pre-send; FetchError and unrecognized errors never do", () => {
  assert.equal(failedBeforeSending(new TypeError("Unsupported BodyInit type")), true);
  assert.equal(failedBeforeSending(new Error("Unsupported FormData implementation")), true);
  assert.equal(failedBeforeSending(new Error("Unsupported FormDataPart implementation")), true);
  assert.equal(failedBeforeSending(new FetchError("Unable to resolve host")), false);
  assert.equal(failedBeforeSending(FetchError.createFromError(new Error("The operation was aborted."))), false);
  // No concrete evidence that transmission had not started.
  assert.equal(failedBeforeSending(new Error("maintenance listener failed")), false);
  assert.equal(failedBeforeSending(new TypeError("Unsupported BodyInit type (wrapped)")), false);
  assert.equal(failedBeforeSending(new RangeError("Unsupported FormData implementation")), false);
  assert.equal(failedBeforeSending("not an error"), false);
  assert.equal(failedBeforeSending(undefined), false);
});

for (const [label, document, sides] of [["passport", passport, ["front"]], ["civil ID", civil, ["front", "back"]]]) {
  test(`${label}: prepared File parts serialize through Expo's real multipart encoder`, async () => {
    const fs = memoryFiles(sources());
    const upload = await prepareRegistrationUpload(document, fs);
    const form = new ExpoFormData();
    for (const [key, value] of Object.entries({ name: "Fan", password: "synthetic", password_confirmation: "synthetic", phone: "96171123456" })) {
      form.append(key, value);
    }
    form.append("id_document_type", document.type);
    for (const { field, part } of upload.parts) form.append(field, part);

    const first = parseMultipart(await expoSerialize(form));
    const second = parseMultipart(await expoSerialize(form));
    // Runtime-generated boundary, carried in the Content-Type header.
    assert.match(first.contentType, /^multipart\/form-data; boundary=----ExpoFetchFormBoundary[A-Za-z0-9]{16}$/);
    assert.notEqual(first.boundary, second.boundary);

    const byName = Object.fromEntries(first.parts.map((part) => [part.name, part]));
    assert.deepEqual(first.parts.map((part) => part.name), [
      "name", "password", "password_confirmation", "phone", "id_document_type", ...sides.map((side) => `id_document_${side}`),
    ]);
    assert.equal(byName.id_document_type.bytes.toString(), document.type);
    assert.equal(byName.id_document_type.filename, null);
    for (const side of sides) {
      const part = byName[`id_document_${side}`];
      assert.equal(part.filename, `id-document-${side}.jpg`);
      assert.equal(part.type, "image/jpeg");
      assert.deepEqual(new Uint8Array(part.bytes), sources()[side === "front" ? FRONT : BACK]);
    }
    if (document.type === "passport") assert.ok(!("id_document_back" in byName), "a passport never sends a back image");
    // No source filename or local path leaks into the body.
    const raw = first.parts.map((part) => `${part.filename}`).join(" ");
    assert.doesNotMatch(raw, /2b1f|7c9a|cache|file:/);
    upload.dispose();
  });
}

// ---------------------------------------------------------------------------
// File preparation and cleanup ownership.
// ---------------------------------------------------------------------------

test("each request copies into its own directory with generic names and never touches the sources", async () => {
  const fs = memoryFiles(sources());
  const [a, b] = await Promise.all([prepareRegistrationUpload(civil, fs), prepareRegistrationUpload(civil, fs)]);
  const dirOf = (upload) => upload.parts[0].part.uri.replace(/\/[^/]+$/, "");
  assert.notEqual(dirOf(a), dirOf(b), "simultaneous requests never share upload copies");
  assert.deepEqual(a.parts.map((part) => [part.field, part.filename, part.part.name, part.size]), [
    ["id_document_front", "id-document-front.jpg", "id-document-front.jpg", sources()[FRONT].length],
    ["id_document_back", "id-document-back.jpg", "id-document-back.jpg", sources()[BACK].length],
  ]);
  a.dispose();
  a.dispose();
  assert.deepEqual(fs.removed, [dirOf(a)], "dispose is idempotent and removes only its own directory");
  assert.ok(fs.files.has(b.parts[0].part.uri), "another request's copies survive");
  b.dispose();
  assert.ok(fs.files.has(FRONT) && fs.files.has(BACK), "confirmed source JPEGs are never deleted");
  assert.equal(fs.files.size, 2);
});

test("a passport prepares only the front", async () => {
  const fs = memoryFiles(sources());
  const upload = await prepareRegistrationUpload(passport, fs);
  assert.deepEqual(upload.parts.map((part) => part.field), ["id_document_front"]);
  upload.dispose();
});

test("missing, unreadable, empty, non-JPEG and truncated files are rejected before any copy", async () => {
  const cases = [
    ["missing", { [FRONT]: syntheticJpeg("f") }, {}],
    ["unreadable", sources(), { sizeOf: (uri) => uri === BACK }],
    ["unreadable", sources(), { read: (uri) => uri === BACK }],
    ["empty", { ...sources(), [BACK]: new Uint8Array(0) }, {}],
    ["unreadable", { ...sources(), [BACK]: Buffer.from("\x89PNG\r\n\x1a\n-not-a-jpeg") }, {}],
    ["unreadable", { ...sources(), [BACK]: syntheticJpeg("cut").subarray(0, 40) }, {}],
  ];
  for (const [reason, entries, faults] of cases) {
    const fs = memoryFiles(entries, faults);
    await rejectsWith(prepareRegistrationUpload(civil, fs), reason);
    assert.equal(fs.directories.size, 0, `${reason}: no request directory is left behind`);
    assert.equal(fs.removed.length, 0, "nothing was created, so nothing is removed");
  }
});

test("the per-image limit and the combined limit are enforced on the actual byte sizes", async () => {
  assert.equal(REGISTRATION_UPLOAD_LIMITS.perImage, MAX_DOCUMENT_BYTES);
  assert.equal(REGISTRATION_UPLOAD_LIMITS.total, MAX_DOCUMENT_TOTAL_BYTES);
  assert.equal(MAX_DOCUMENT_BYTES, 3.5 * 1024 * 1024);
  assert.equal(MAX_DOCUMENT_TOTAL_BYTES, 7 * 1024 * 1024);

  const atLimit = memoryFiles({ [FRONT]: syntheticJpeg("f", MAX_DOCUMENT_BYTES), [BACK]: syntheticJpeg("b", MAX_DOCUMENT_BYTES) });
  const upload = await prepareRegistrationUpload(civil, atLimit);
  assert.deepEqual(upload.parts.map((part) => part.size), [MAX_DOCUMENT_BYTES, MAX_DOCUMENT_BYTES]);
  upload.dispose();

  await rejectsWith(prepareRegistrationUpload(civil, memoryFiles({
    [FRONT]: syntheticJpeg("f", MAX_DOCUMENT_BYTES + 1), [BACK]: syntheticJpeg("b"),
  })), "tooLarge");

  const combined = memoryFiles({ [FRONT]: syntheticJpeg("f", 600), [BACK]: syntheticJpeg("b", 600) });
  await rejectsWith(prepareRegistrationUpload(civil, combined, { perImage: 1000, total: 1000 }), "tooLarge");
  assert.equal(combined.directories.size, 0);
});

test("a partial preparation failure removes the copies already made", async () => {
  for (const faults of [{ copy: (uri) => uri === BACK }, { truncate: (uri) => uri === BACK }]) {
    const fs = memoryFiles(sources(), faults);
    await rejectsWith(prepareRegistrationUpload(civil, fs), "unreadable");
    assert.equal(fs.removed.length, 1);
    assert.equal(fs.directories.size, 0);
    assert.deepEqual([...fs.files.keys()].sort(), [BACK, FRONT].sort(), "only the confirmed sources remain");
  }
});

// ---------------------------------------------------------------------------
// apiRequest's narrow transport extension (real src/services/api.ts).
// ---------------------------------------------------------------------------

async function loadApi() {
  const key = `__apiTransportTest${Math.random().toString(36).slice(2)}`;
  globalThis[key] = { globalFetchCalls: 0 };
  const url = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const transpile = (source) => ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const here = (path) => new URL(path, import.meta.url);
  const source = transpile(await readFile(here("../services/api.ts"), "utf8"))
    .replace(/from "(\.\.\/i18n\/[^"\n]+\.ts)"/g, (_, path) => `from ${JSON.stringify(new URL(path, here("../services/api.ts")).href)}`)
    .replace('from "@/lib/config"', `from ${JSON.stringify(url("export const config = { timeoutMs: 40, apiBaseUrl: 'https://api.example.test', apiPassword: 'public-password' };"))}`)
    .replace('from "@/lib/authSessionOwnership"', `from ${JSON.stringify(url(transpile(await readFile(here("./authSessionOwnership.ts"), "utf8"))))}`)
    .replace('from "@/lib/maintenanceAuthority"', `from ${JSON.stringify(url(transpile(await readFile(here("./maintenanceAuthority.ts"), "utf8"))))}`)
    .replace('from "@/lib/authTokenStorage"', `from ${JSON.stringify(url("export const authTokenStorage = { get: async () => null, set: async () => {}, remove: async () => {} };"))}`)
    .replace('from "react-native"', `from ${JSON.stringify(url('export const Platform = { OS: "android" };'))}`)
    .replace("await fetch(", `await globalThis[${JSON.stringify(key)}].globalFetch(`);
  globalThis[key].globalFetch = async () => {
    globalThis[key].globalFetchCalls += 1;
    throw new Error("the global fetch must not be used when a transport is given");
  };
  const api = await import(url(source));
  return { api, state: globalThis[key] };
}

function transport(fetchImpl) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return fetchImpl(init);
    },
    failedBeforeSending,
  };
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
});

test("a transport replaces only the fetch: same URL, credential, language and no forced JSON content type for FormData", async () => {
  const { api, state } = await loadApi();
  const send = transport(async () => jsonResponse(200, { ok: true }));
  const form = new ExpoFormData();
  form.append("id_document_type", "passport");
  globalThis.FormData = ExpoFormData;
  try {
    assert.deepEqual(await api.apiRequest("/auth/register", { method: "POST", body: form, transport: send }), { ok: true });
  } finally {
    delete globalThis.FormData;
  }
  assert.equal(state.globalFetchCalls, 0);
  assert.equal(send.calls[0].url, "https://api.example.test/auth/register");
  const headers = send.calls[0].init.headers;
  assert.equal(headers.password, "public-password");
  assert.equal(headers.Accept, "application/json");
  assert.ok(headers["Accept-Language"]);
  assert.ok(!Object.keys(headers).some((name) => name.toLowerCase() === "content-type"), "the runtime sets the multipart boundary header");
  assert.ok(!("transport" in send.calls[0].init));
  assert.ok(send.calls[0].init.signal instanceof AbortSignal);
});

test("a serialization failure is a preparation error, never a network error; HTTP, network and timeout stay distinct", async () => {
  const { api } = await loadApi();

  const serialization = await api.apiRequest("/auth/register", {
    method: "POST",
    transport: transport(async () => { throw new Error("Unsupported FormDataPart implementation"); }),
  }).catch((error) => error);
  assert.ok(serialization instanceof api.ApiRequestPreparationError);
  assert.ok(!(serialization instanceof api.ApiTransportError));
  assert.equal(serialization.reason, "serialization");
  assert.doesNotMatch(serialization.message, /reach the server|connection/i);

  const network = await api.apiRequest("/auth/register", {
    method: "POST",
    transport: transport(async () => { throw new FetchError("Unable to resolve host"); }),
  }).catch((error) => error);
  assert.ok(network instanceof api.ApiTransportError);
  assert.equal(network.category, "network");

  const timeout = await api.apiRequest("/auth/register", {
    method: "POST",
    transport: transport((init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new FetchError("The operation was aborted.")));
    })),
  }).catch((error) => error);
  assert.ok(timeout instanceof api.ApiTransportError);
  assert.equal(timeout.category, "timeout");

  // An HTTP error whose body is not JSON is still an HTTP error with its status.
  const html = await api.apiRequest("/auth/register", {
    method: "POST",
    transport: transport(async () => jsonResponse(502, "<html>Bad gateway</html>")),
  }).catch((error) => error);
  assert.ok(html instanceof api.ApiError);
  assert.equal(html.status, 502);
  assert.equal(html.body, null);
});

test("requests without a transport keep the existing global fetch and network classification", async () => {
  const { api, state } = await loadApi();
  const error = await api.apiRequest("/matches").catch((thrown) => thrown);
  assert.equal(state.globalFetchCalls, 1);
  assert.ok(error instanceof api.ApiTransportError);
  assert.equal(error.category, "network");
});

test("Codex probe 1: an HTTP 503 whose maintenance callback throws keeps its status and is never 'nothing was sent'", async () => {
  const { api } = await loadApi();
  const listenerFailure = new Error("maintenance listener failed");
  const unsubscribe = api.subscribeMaintenance(() => { throw listenerFailure; });
  try {
    const error = await api.apiRequest("/auth/register", {
      method: "POST",
      transport: transport(async () => jsonResponse(503, { message: "Down for maintenance." })),
    }).catch((thrown) => thrown);
    assert.ok(error instanceof api.ApiError, "the received response is reported, not a local failure");
    assert.ok(!(error instanceof api.ApiRequestPreparationError));
    assert.ok(!(error instanceof api.ApiTransportError));
    assert.equal(error.status, 503);
    assert.deepEqual(error.body, { message: "Down for maintenance." });
    assert.equal(error.cause, listenerFailure, "the side effect's failure is kept, not swallowed");
    assert.equal(api.getMaintenanceSnapshot(), true, "maintenance was still signalled");
  } finally {
    unsubscribe();
  }
});

test("an exception thrown after headers arrive is never classified as pre-send, even with a serializer-like message", async () => {
  const { api } = await loadApi();
  const error = await api.apiRequest("/auth/register", {
    method: "POST",
    transport: transport(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new Error("Unsupported FormDataPart implementation"); },
    })),
  }).catch((thrown) => thrown);
  // A 2xx whose body is unreadable for a non-timeout reason keeps the existing null-body result.
  assert.equal(error, null);
});

function stalledBody(status) {
  return (init) => ({
    ok: status >= 200 && status < 300,
    status,
    json: () => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new FetchError("The operation was aborted.")));
    }),
  });
}

test("Codex probe 2: HTTP 200 headers followed by a timeout while reading the body is a timeout, never a null success", async () => {
  const { api } = await loadApi();
  const error = await api.apiRequest("/auth/register", { method: "POST", transport: transport(stalledBody(200)) })
    .then((value) => ({ resolved: value }), (thrown) => thrown);
  assert.ok(error instanceof api.ApiTransportError, `expected a timeout, got ${JSON.stringify(error)}`);
  assert.equal(error.category, "timeout");
  assert.ok(!(error instanceof api.ApiRequestPreparationError));
});

test("a body-read timeout after a failed status keeps that status; callers without a transport are unchanged", async () => {
  const { api, state } = await loadApi();
  const rejected = await api.apiRequest("/auth/register", { method: "POST", transport: transport(stalledBody(422)) })
    .catch((thrown) => thrown);
  assert.ok(rejected instanceof api.ApiError);
  assert.equal(rejected.status, 422);
  assert.equal(rejected.body, null);

  // Checkout, cart and tickets keep their existing global-fetch body handling exactly.
  state.globalFetch = async (_url, init) => stalledBody(200)(init);
  assert.equal(await api.apiRequest("/matches"), null);
});

test("callers without a transport keep the existing classification when a maintenance callback throws", async () => {
  const { api, state } = await loadApi();
  state.globalFetch = async () => jsonResponse(503, { message: "Down for maintenance." });
  const unsubscribe = api.subscribeMaintenance(() => { throw new Error("maintenance listener failed"); });
  try {
    const error = await api.apiRequest("/matches").catch((thrown) => thrown);
    assert.ok(error instanceof api.ApiTransportError);
    assert.ok(!(error instanceof api.ApiRequestPreparationError));
  } finally {
    unsubscribe();
  }
});

test("a genuinely malformed or non-JSON body is still distinguished from an interrupted read", async () => {
  const { api, state } = await loadApi();
  state.globalFetch = async () => jsonResponse(200, "not json");
  assert.equal(await api.apiRequest("/matches"), null, "a 2xx with a malformed body keeps resolving to null");
  const sent = await api.apiRequest("/auth/register", { method: "POST", transport: transport(async () => jsonResponse(201, "<html>")) });
  assert.equal(sent, null);
  state.globalFetch = async () => jsonResponse(500, "<html>Oops</html>");
  const server = await api.apiRequest("/matches").catch((thrown) => thrown);
  assert.ok(server instanceof api.ApiError);
  assert.equal(server.status, 500);
});

test("an unrecognized exception before any response is a connectivity or timeout failure, never 'nothing was sent'", async () => {
  const { api } = await loadApi();
  const error = await api.apiRequest("/auth/register", {
    method: "POST",
    transport: transport(async () => { throw new Error("socket hang up"); }),
  }).catch((thrown) => thrown);
  assert.ok(error instanceof api.ApiTransportError);
  assert.equal(error.category, "network");
});
