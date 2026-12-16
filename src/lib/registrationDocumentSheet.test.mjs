import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { en } from "../i18n/messages/en.ts";
import { ar } from "../i18n/messages/ar.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("v3 document sheet: Cancel, backdrop and Android Back only close it", async () => {
  const sheet = strip(await read("../components/account/DocumentActionSheet.tsx"));
  assert.match(sheet, /onRequestClose=\{onClose\}/);
  assert.match(sheet, /style=\{local\.backdrop\} onPress=\{onClose\}/);
  assert.match(sheet, /onPress=\{onClose\}\s*accessibilityRole="button"\s*accessibilityLabel=\{t\("common\.cancel"\)\}/);
  // Presentation only: it never reaches the document draft or files.
  assert.doesNotMatch(sheet, /controller\.|createRegistrationDocuments|ImagePicker|dispose\(|\.(clear|remove|select|begin|finish)\(/);
  // iOS: the chosen action waits for the sheet to finish dismissing.
  assert.match(sheet, /Platform\.OS === "ios"[\s\S]*pending\.current = run;[\s\S]*onDismiss=/);
});

test("closing a document sheet never removes a confirmed photo", async () => {
  const source = strip(await read("../components/account/RegistrationDocuments.native.tsx"));
  assert.match(source, /onClose=\{\(\) => setSheet\(null\)\}/);
  // Only an explicit "Remove document" clears a draft here; the automatic
  // return to the add card is clearIfEmpty (behaviour-tested in registrationDocumentCamera.test.mjs).
  assert.equal(source.match(/controller\.clear\(\)/g)?.length, 1);
  assert.match(source, /const settle = \(\) => clearIfEmpty\(controller\);/);
  assert.match(source, /const removeDocument = \(\) => \{[\s\S]*?controller\.clear\(\);/);
  assert.match(source, /onPress=\{removeDocument\}[\s\S]*?accessibilityLabel=\{t\("registrationDoc\.removeDocument"\)\}/);
});

test("the selected document shows one control per production-required side", async () => {
  const source = strip(await read("../components/account/RegistrationDocuments.native.tsx"));
  assert.match(source, /DOCUMENT_SIDES\[type\]\.map\(\(side\) =>/);
  assert.match(source, /type === "passport" \? "registrationDoc\.chipPage" : side === "front" \? "registrationDoc\.chipFront" : "registrationDoc\.chipBack"/);
  // Civil ID camera flow continues to the back (behaviour in registrationDocumentCamera.test.mjs).
  assert.match(source, /continueToBack\.current = source === "camera" && addType === "civil_id";/);
  // The type picked in the add sheet reaches the controller only when an action starts.
  assert.equal(source.match(/controller\.select\(/g)?.length, 1);
  assert.match(source, /const start = [\s\S]*?controller\.select\(addType\);/);
});

test("v3 document sheet strings exist in English and Arabic", () => {
  for (const key of [
    "registrationDoc.sheetTitle", "registrationDoc.typeLabel", "registrationDoc.civilIdMeta", "registrationDoc.passportMeta",
    "registrationDoc.gallery", "registrationDoc.view", "registrationDoc.removeDocument", "registrationDoc.chipFront",
    "registrationDoc.chipBack", "registrationDoc.chipPage", "registrationDoc.addSide", "registrationDoc.preparingShort",
  ]) {
    assert.ok(en[key], key);
    assert.ok(ar[key], key);
    assert.notEqual(ar[key], en[key], key);
  }
  assert.match(en["registrationDoc.addSide"], /\{side\}/);
  assert.match(ar["registrationDoc.addSide"], /\{side\}/);
});
