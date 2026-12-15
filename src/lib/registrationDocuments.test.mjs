import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { chooseDocumentPictureSize, createDocumentCameraSession } from "./registrationCameraSession.ts";
import {
  createRegistrationDocuments,
  documentGuide,
  documentRequirement,
} from "./registrationDocuments.ts";
import {
  inspectDocumentImage,
  MAX_SOURCE_BYTES,
  checkDocumentDimensions,
} from "./registrationImagePolicy.ts";

function photo(uri) {
  return { uri, disposed: 0, dispose() { this.disposed++; } };
}

test("opening and clearing the optional section both permit ordinary registration", () => {
  const draft = createRegistrationDocuments();
  assert.equal(draft.snapshot().expanded, false);
  draft.open();
  assert.equal(draft.snapshot().expanded, true);
  assert.equal(documentRequirement(draft.snapshot()), null);
  assert.equal(draft.borrow(), null);
  draft.select("civil_id");
  assert.equal(documentRequirement(draft.snapshot()), "front");
  draft.finish(draft.begin("front"), photo("front"));
  assert.equal(documentRequirement(draft.snapshot()), "back");
  assert.equal(draft.borrow(), null);
  draft.clear();
  assert.equal(documentRequirement(draft.snapshot()), null);
});

test("same-type selection keeps pending ownership and failed replacement keeps the confirmed image", () => {
  const draft = createRegistrationDocuments();
  draft.select("passport");
  const original = photo("original");
  draft.finish(draft.begin("front"), original);
  const pending = draft.begin("front");
  const snapshot = draft.snapshot();
  draft.select("passport");
  assert.strictEqual(draft.snapshot(), snapshot);
  assert.equal(documentRequirement(snapshot), "pending");
  assert.equal(draft.borrow(), null);
  draft.finish(pending);
  assert.strictEqual(draft.snapshot().photos.front, original);
  assert.equal(original.disposed, 0);
  const replacement = photo("replacement");
  draft.finish(draft.begin("front"), replacement);
  assert.equal(original.disposed, 1);
  draft.remove("front");
  assert.equal(replacement.disposed, 1);
});

test("type change and removal reject and dispose late results without crossing slots", () => {
  const draft = createRegistrationDocuments();
  draft.select("civil_id");
  const front = photo("front");
  draft.finish(draft.begin("front"), front);
  const back = draft.begin("back");
  draft.select("passport");
  assert.equal(front.disposed, 1);
  const lateBack = photo("late back");
  assert.equal(draft.finish(back, lateBack), false);
  assert.equal(lateBack.disposed, 1);
  assert.equal(draft.begin("back"), null);
  const pending = draft.begin("front");
  draft.remove("front");
  const lateFront = photo("late front");
  assert.equal(draft.finish(pending, lateFront), false);
  assert.equal(lateFront.disposed, 1);
  assert.deepEqual(draft.snapshot().photos, { front: undefined });
});

test("the upload lease preserves files on failure and cleans them only after an active upload releases", () => {
  const draft = createRegistrationDocuments();
  const front = photo("front"), back = photo("back");
  draft.select("civil_id");
  draft.finish(draft.begin("front"), front);
  draft.finish(draft.begin("back"), back);
  const failed = draft.borrow();
  assert.deepEqual(failed.document, { type: "civil_id", front, back });
  assert.equal(draft.borrow(), null);
  failed.release();
  assert.equal(front.disposed + back.disposed, 0);
  const successful = draft.borrow();
  draft.clear();
  assert.equal(front.disposed + back.disposed, 0);
  successful.release();
  successful.release();
  assert.equal(front.disposed, 1);
  assert.equal(back.disposed, 1);
  assert.equal(draft.borrow(), null);
});

test("camera permission and capture generations are invalidated by close, background and failure", () => {
  const session = createDocumentCameraSession();
  const permission = session.next();
  assert.equal(session.beginCapture(), null);
  const retry = session.next(); // cancellation or navigation blur
  assert.equal(session.isCurrent(permission), false);
  session.ready();
  assert.equal(session.beginCapture(), retry);
  assert.equal(session.beginCapture(), null);
  const interrupted = session.next(); // background
  assert.equal(session.isCurrent(retry), false);
  assert.equal(session.beginCapture(), null);
  session.ready();
  assert.equal(session.beginCapture(), interrupted);
  session.next(); // native capture failed
  assert.equal(session.isCurrent(interrupted), false);
  assert.equal(session.beginCapture(), null);
});

test("native camera guides fit and preserve the aspect ratio in portrait and short landscape", () => {
  for (const [width, height] of [[320, 500], [650, 144]]) {
    const civil = documentGuide(width, height, "civil_id");
    const passport = documentGuide(width, height, "passport");
    assert.ok(passport.height > civil.height);
    assert.ok(passport.width * passport.height > civil.width * civil.height);
    assert.ok(Math.abs(civil.width / civil.height - 1.59) < 0.001);
    assert.ok(Math.abs(passport.width / passport.height - 1.42) < 0.001);
    assert.ok(passport.height < height && passport.width < width);
  }
  assert.equal(chooseDocumentPictureSize(["480x640", "4096x3072", "3264x2448", "Photo"]), "3264x2448");
  assert.equal(chooseDocumentPictureSize(["Photo", "9000x7000"]), undefined);
});

function jpeg() {
  return Buffer.from([255,216,255,192,0,11,8,0,20,0,30,1,1,17,0,255,218,0,8,1,1,0,0,63,0,32,255,217]);
}
function pngChunk(type, length) {
  const chunk = Buffer.alloc(length + 12);
  chunk.writeUInt32BE(length);
  chunk.write(type, 4);
  return chunk;
}
function png(extra = []) {
  const header = pngChunk("IHDR", 13);
  header.writeUInt32BE(30, 8);
  header.writeUInt32BE(20, 12);
  header.set([8, 2], 16);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), header, ...extra, pngChunk("IDAT", 2), pngChunk("IEND", 0)]);
}
const inspect = (b) => inspectDocumentImage(b.length, async (offset, length) => b.subarray(offset, offset + length));
const reason = (expected) => (error) => error.reason === expected;

test("JPEG and static PNG dimensions are read from actual bytes", async () => {
  assert.deepEqual(await inspect(jpeg()), { width: 30, height: 20 });
  assert.deepEqual(await inspect(png()), { width: 30, height: 20 });
});

test("unsupported, animated, ambiguous and truncated media are rejected", async () => {
  const jpg = jpeg();
  const mpf = Buffer.concat([jpg.subarray(0, 2), Buffer.from([255,226,0,6,77,80,70,0]), jpg.subarray(2)]);
  for (const input of [mpf, Buffer.concat([jpg,jpg]), png([pngChunk("acTL", 8)]),
    Buffer.from("GIF89a"), Buffer.from("RIFF0000WEBP"), Buffer.from("0000ftypheic")]) {
    await assert.rejects(inspect(input), reason("unsupported"));
  }
  await assert.rejects(inspect(jpg.subarray(0, -2)), reason("unreadable"));
  await assert.rejects(inspect(png().subarray(0, -1)), reason("unreadable"));
});

test("source caps are inclusive and rejections occur before native manipulation", async () => {
  assert.doesNotThrow(() => checkDocumentDimensions({ width: 4096, height: 4096 }));
  assert.doesNotThrow(() => checkDocumentDimensions({ width: 6144, height: 1024 }));
  assert.throws(() => checkDocumentDimensions({ width: 4096, height: 4097 }), reason("tooLarge"));
  assert.throws(() => checkDocumentDimensions({ width: 6145, height: 1 }), reason("tooLarge"));
  await assert.rejects(inspectDocumentImage(MAX_SOURCE_BYTES + 1, () => assert.fail("read past compressed cap")), reason("tooLarge"));
});

test("native integration orders image inspection before downsampling, and keeps photos out of persistence", async () => {
  const native = await readFile(new URL("./registrationImage.native.ts", import.meta.url), "utf8");
  const camera = await readFile(new URL("../components/account/RegistrationDocumentCamera.native.tsx", import.meta.url), "utf8");
  const picker = await readFile(new URL("../components/account/RegistrationDocuments.native.tsx", import.meta.url), "utf8");
  const screen = await readFile(new URL("../app/auth.tsx", import.meta.url), "utf8");
  assert.ok(native.indexOf("await inspectDocumentImage") < native.indexOf("ImageManipulator.manipulate(uri"));
  assert.match(native, /maxWidth: MAX_OUTPUT_EDGE, maxHeight: MAX_OUTPUT_EDGE/);
  assert.match(native, /format: SaveFormat\.JPEG/);
  assert.match(native, /result\.uri, dispose: \(\) => deleteTemporaryFile/);
  assert.match(native, /if \(!uri\.startsWith\(cache\)\) return/);
  assert.match(camera, /AppState\.addEventListener\("change"/);
  assert.match(camera, /active && focused &&/);
  assert.match(camera, /if \(!permission\.granted\) \{[\s\S]*permission\.canAskAgain \? "denied" : "settings"/);
  assert.match(camera, /if \(!session\.isCurrent\(id\)\) \{[\s\S]*discardDocumentSource\(result\.uri, "camera"\)/);
  assert.match(picker, /quality: 1, base64: false, exif: false/);
  assert.match(picker, /cachePolicy="none"/);
  assert.doesNotMatch(native + camera + picker, /AsyncStorage|SecureStore|console\.|navigate\(|router\./);
  assert.match(screen, /registrationDocuments\.clear\(\);\s*} finally \{\s*lease\?\.release\(\)/);
});


test("native pipeline saves bounded JPEGs, removes generated intermediates and keeps originals", async () => {
  const camera = "file:///cache/Camera/00000000-0000-0000-0000-000000000002.jpg";
  const picker = "file:///cache/ImagePicker/00000000-0000-0000-0000-000000000003.jpg";
  const original = "file:///photos/original.jpg";
  const tooLarge = "file:///cache/processed-large.jpg";
  const normalized = "file:///cache/processed.jpg";
  const malformed = "file:///cache/ImagePicker/00000000-0000-0000-0000-000000000004.png";
  const content = new Map([[camera, jpeg()], [picker, jpeg()], [original, jpeg()], [malformed, Buffer.from("GIF89a")]]);
  const calls = [];
  globalThis.__registrationImageFixture = { content, calls, tooLarge, normalized };
  const moduleUrl = (s) => "data:text/javascript;base64," + Buffer.from(s).toString("base64");
  const fsStub = moduleUrl(`
    const fixture = globalThis.__registrationImageFixture;
    export const Paths = { cache: { uri: "file:///cache/" } };
    export const FileMode = { ReadOnly: "readOnly" };
    export class File {
      constructor(uri) { this.uri = uri; }
      get exists() { return fixture.content.has(this.uri); }
      get size() { return fixture.content.get(this.uri)?.length ?? 0; }
      delete() { fixture.calls.push(["delete", this.uri]); fixture.content.delete(this.uri); }
      open(mode) {
        fixture.calls.push(["open", this.uri, mode]);
        const bytes = fixture.content.get(this.uri);
        return { offset: 0, async readBytes(n) { return bytes.subarray(this.offset, this.offset + n); }, close() {} };
      }
    }
  `);
  const imageStub = moduleUrl(`
    const fixture = globalThis.__registrationImageFixture;
    export const SaveFormat = { JPEG: "jpeg" };
    export const ImageManipulator = {
      manipulate(uri, limits) {
        fixture.calls.push(["decode", uri, limits]);
        let attempt = 0;
        return {
          release() { fixture.calls.push(["release context"]); },
          async renderAsync() {
            return {
              width: 30, height: 20,
              release() { fixture.calls.push(["release image"]); },
              async saveAsync(options) {
                const location = attempt++ === 0 ? fixture.tooLarge : fixture.normalized;
                fixture.calls.push(["encode", options]);
                fixture.content.set(location, { length: location === fixture.tooLarge ? 4 * 1024 * 1024 : 1024 });
                return { uri: location };
              },
            };
          },
        };
      },
    };
  `);
  const source = await readFile(new URL("./registrationImage.native.ts", import.meta.url), "utf8");
  const executable = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace('"expo-file-system"', JSON.stringify(fsStub))
    .replace('"expo-image-manipulator"', JSON.stringify(imageStub))
    .replace('"@/lib/registrationImagePolicy"', JSON.stringify(new URL("./registrationImagePolicy.ts", import.meta.url).href))
    .replace('"@/lib/registrationDocuments"', JSON.stringify(new URL("./registrationDocuments.ts", import.meta.url).href));
  try {
    const { prepareDocumentPhoto, discardDocumentSource } = await import(moduleUrl(executable));
    await assert.rejects(prepareDocumentPhoto(malformed, "picker"), reason("unsupported"));
    assert.equal(calls.some(([action]) => action === "decode"), false);
    assert.equal(content.has(malformed), false);
    const output = await prepareDocumentPhoto(camera, "camera");
    assert.equal(output.uri, normalized);
    assert.equal(content.has(camera), false);
    assert.equal(content.has(tooLarge), false);
    assert.deepEqual(calls.find(([action]) => action === "decode")[2], { maxWidth: 2400, maxHeight: 2400 });
    assert.deepEqual(calls.filter(([action]) => action === "encode").map(([, opts]) => opts.format), ["jpeg", "jpeg"]);
    assert.ok(calls.some(([action]) => action === "release context"));
    assert.ok(calls.some(([action]) => action === "release image"));
    output.dispose();
    assert.equal(content.has(normalized), false);
    discardDocumentSource(original, "picker");
    assert.equal(content.has(original), true);
    discardDocumentSource(picker, "picker");
    assert.equal(content.has(picker), false);
  } finally {
    delete globalThis.__registrationImageFixture;
  }
});
