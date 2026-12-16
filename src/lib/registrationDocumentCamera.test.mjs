import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  clearIfEmpty,
  confirmCameraPhoto,
  createRegistrationDocuments,
  documentRequirement,
} from "./registrationDocuments.ts";

const photo = (name, disposed) => ({ uri: `file:///cache/${name}.jpg`, dispose: () => disposed?.push(name) });
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

test("Civil ID: confirming the front continues the same camera to the back, keeping the front", () => {
  const docs = createRegistrationDocuments();
  docs.select("civil_id");
  const front = docs.begin("front");
  const back = confirmCameraPhoto(docs, front, photo("front"), true);
  assert.deepEqual(back && { side: back.side }, { side: "back" });
  assert.equal(docs.snapshot().photos.front?.uri, "file:///cache/front.jpg");
  assert.equal(docs.snapshot().pending.back, back.id);
  assert.equal(docs.snapshot().pending.front, undefined);
  // Back confirmed: capture is finished and the document is complete.
  assert.equal(confirmCameraPhoto(docs, back, photo("back"), false), null);
  assert.equal(documentRequirement(docs.snapshot()), null);
  assert.ok(docs.borrow());
});

test("Passport finishes after its single photo, even in the camera flow", () => {
  const docs = createRegistrationDocuments();
  docs.select("passport");
  const front = docs.begin("front");
  assert.equal(confirmCameraPhoto(docs, front, photo("page"), true), null);
  assert.equal(documentRequirement(docs.snapshot()), null);
  assert.ok(Object.values(docs.snapshot().pending).every((id) => id === undefined));
});

test("cancelling back capture keeps the confirmed front and leaves no spinner", () => {
  const docs = createRegistrationDocuments();
  docs.select("civil_id");
  const back = confirmCameraPhoto(docs, docs.begin("front"), photo("front"), true);
  docs.finish(back); // the camera's Close / hardware Back
  clearIfEmpty(docs);
  const draft = docs.snapshot();
  assert.equal(draft.type, "civil_id");
  assert.equal(draft.photos.front?.uri, "file:///cache/front.jpg");
  assert.equal(draft.pending.back, undefined);
  assert.equal(documentRequirement(draft), "back"); // shown as an "Add Back photo" chip, not "pending"
});

test("a failed hand-off to the back recovers without a pending side", () => {
  // Front superseded while the camera was open: nothing is published or reserved.
  const disposed = [];
  const stale = createRegistrationDocuments();
  stale.select("civil_id");
  const front = stale.begin("front");
  stale.remove("front");
  assert.equal(confirmCameraPhoto(stale, front, photo("front", disposed), true), null);
  assert.deepEqual(disposed, ["front"]);
  assert.equal(documentRequirement(stale.snapshot()), "front");
  clearIfEmpty(stale);
  assert.equal(stale.snapshot().type, null);

  // Back already attached (e.g. retaking the front): capture ends after the front, nothing is reserved.
  const done = createRegistrationDocuments();
  done.select("civil_id");
  done.finish(done.begin("back"), photo("back"));
  assert.equal(confirmCameraPhoto(done, done.begin("front"), photo("front"), true), null);
  assert.ok(Object.values(done.snapshot().pending).every((id) => id === undefined));
  assert.equal(documentRequirement(done.snapshot()), null);
});

test("clearIfEmpty never removes a photo", () => {
  const docs = createRegistrationDocuments();
  docs.select("civil_id");
  docs.finish(docs.begin("back"), photo("back"));
  clearIfEmpty(docs);
  assert.equal(docs.snapshot().photos.back?.uri, "file:///cache/back.jpg");
  docs.remove("back");
  clearIfEmpty(docs);
  assert.equal(docs.snapshot().type, null);
});

test("Take photo opens the camera directly: no intermediate Open camera / Choose photo step", async () => {
  const camera = strip(await read("../components/account/RegistrationDocumentCamera.native.tsx"));
  // The camera starts itself (after the OS permission prompt), once per side.
  assert.match(camera, /useEffect\(\(\) => \{\s*if \(!active \|\| !focused \|\| startedFor\.current === side\) return;\s*startedFor\.current = side;\s*void start\(\);/);
  assert.doesNotMatch(camera, /registrationDoc\.openCamera|registrationDoc\.choose"/);
  // Its gallery control is the v3 icon button beside the shutter, not a second choice screen.
  assert.match(camera, /accessibilityLabel=\{t\("registrationDoc\.gallery"\)\}/);
  // Confirming hands the photo over and clears the preview so the next side can start.
  assert.match(camera, /photoRef\.current = null;\s*setPhoto\(null\);\s*onConfirm\(current\);/);

  const parent = strip(await read("../components/account/RegistrationDocuments.native.tsx"));
  assert.match(parent, /if \(source === "camera"\) openCamera\("front"\);/);
  // The back step reuses the open camera: no remount key, no dismiss-then-present hand-off.
  assert.doesNotMatch(parent, /key=\{camera\.id\}/);
  assert.doesNotMatch(parent, /requestAnimationFrame\(\(\) => openCamera/);
  assert.match(parent, /const next = confirmCameraPhoto\(controller, camera, photo, continueToBack\.current\);[\s\S]*?setCamera\(next\);/);
  // No action sheet is reopened from the camera flow.
  assert.doesNotMatch(parent.slice(parent.indexOf("<RegistrationDocumentCamera")), /setSheet\(/);
});

test("v3 camera presentation: header, steps, captured pill, hints, frame, shutter and preview choices", async () => {
  const camera = strip(await read("../components/account/RegistrationDocumentCamera.native.tsx"));
  for (const key of ["cameraFront", "cameraBack", "cameraPassport", "step", "frontCaptured", "hintFront", "hintBack",
    "hintPassport", "frameFront", "frameBack", "framePassport", "closeCamera", "usePhoto", "retake", "capture"]) {
    assert.match(camera, new RegExp(`registrationDoc\\.${key}`), key);
  }
  assert.match(camera, /frontCaptured && side === "back"/);
  assert.match(camera, /shutter: \{ width: 76, height: 76, borderRadius: 38, borderWidth: 4/);
  assert.match(camera, /gallery: \{ width: 48, height: 48, borderRadius: 12/);
  assert.match(camera, /round: \{ width: 44, height: 44, borderRadius: 22/);
  assert.match(camera, /const SCRIM = "rgba\(0,0,0,0\.66\)"/);
  // Production guide sizing and lifecycle remain.
  assert.match(camera, /documentGuide\(layout\.width, layout\.height, type\)/);
  assert.match(camera, /onRequestClose=\{close\}/);
});
