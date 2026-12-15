/**
 * Test harness (not a test): loads the multipart serialization actually
 * installed for the native app, so tests do not depend on a mocked FormData
 * that accepts arbitrary objects.
 *
 * - React Native's own `FormData` (node_modules/react-native, Flow stripped),
 * - with Expo's `installFormDataPatch` applied, as `expo/src/winter/runtime.native.ts` does,
 * - serialized by Expo's real `normalizeBodyInitAsync` → `convertFormDataAsync`
 *   (the step `expo/fetch` runs before `NativeRequest.start`),
 * - Expo's real `FetchError`.
 *
 * `SyntheticExpoFile` mirrors the members of expo-file-system's `File` that
 * the serializer reads (not a Blob; `name` = basename, `type` from the
 * extension, `bytes()`), over synthetic bytes. No native module, no network.
 */
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
const require = createRequire(new URL("package.json", root));
const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const expoSource = (path) => readFile(new URL(`node_modules/expo/src/${path}`, root), "utf8");

const blobUtilsUrl = moduleUrl(transpile(await expoSource("utils/blobUtils.ts")));
const convertFormDataUrl = moduleUrl(transpile(await expoSource("winter/fetch/convertFormData.ts"))
  .replace("from '../../utils/blobUtils'", `from ${JSON.stringify(blobUtilsUrl)}`));
const requestUtils = await import(moduleUrl(transpile(await expoSource("winter/fetch/RequestUtils.ts"))
  .replace("from '../../utils/blobUtils'", `from ${JSON.stringify(blobUtilsUrl)}`)
  .replace("from './convertFormData'", `from ${JSON.stringify(convertFormDataUrl)}`)));
const { installFormDataPatch } = await import(moduleUrl(transpile(await expoSource("winter/FormData.ts"))));
export const { FetchError } = await import(moduleUrl(transpile(await expoSource("winter/fetch/FetchErrors.ts"))));

const babel = require("@babel/core");
const reactNativeFormData = babel.transformSync(
  await readFile(new URL("node_modules/react-native/Libraries/Network/FormData.js", root), "utf8"),
  { babelrc: false, configFile: false, plugins: [require.resolve("@babel/plugin-transform-flow-strip-types")] },
).code;
/** React Native's FormData with Expo's runtime patch, as on device. */
export const ExpoFormData = (await import(moduleUrl(reactNativeFormData))).default;
installFormDataPatch(ExpoFormData);

const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };

export class SyntheticExpoFile {
  #bytes;
  constructor(uri, bytes) {
    this.uri = uri;
    this.#bytes = bytes;
  }
  get name() { return this.uri.split("/").pop(); }
  get type() { return MIME[this.name.split(".").pop().toLowerCase()] ?? null; }
  get size() { return this.#bytes.length; }
  async bytes() { return new Uint8Array(this.#bytes); }
  async arrayBuffer() { return (await this.bytes()).buffer; }
}

/** A small complete JPEG stream (SOI … EOI) with a recognizable payload. */
export function syntheticJpeg(label, size = 64) {
  const bytes = new Uint8Array(Math.max(size, 8));
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  bytes.set(Buffer.from(label).subarray(0, bytes.length - 6), 4);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes;
}

/**
 * Runs Expo's real request-body normalization on `body` with the patched
 * React Native FormData installed as the global, as `expo/fetch` does.
 */
export async function expoSerialize(body) {
  const actual = globalThis.FormData;
  globalThis.FormData = ExpoFormData;
  try {
    return await requestUtils.normalizeBodyInitAsync(body);
  } finally {
    globalThis.FormData = actual;
  }
}

/** Parses Expo's multipart output into { contentType, boundary, parts: [{ name, filename, type, bytes }] }. */
export function parseMultipart(result) {
  const contentType = Object.fromEntries(result.overriddenHeaders ?? [])["Content-Type"];
  const boundary = /boundary=(.+)$/.exec(contentType ?? "")?.[1];
  if (!boundary) throw new Error("no multipart boundary");
  const raw = Buffer.from(result.body).toString("latin1");
  const chunks = raw.split(`--${boundary}`);
  if (chunks.pop() !== "--\r\n") throw new Error("missing closing boundary");
  const parts = chunks.slice(1).map((chunk) => {
    const [head, ...rest] = chunk.slice(2).split("\r\n\r\n");
    const content = rest.join("\r\n\r\n").slice(0, -2);
    const headers = Object.fromEntries(head.split("\r\n").map((line) => {
      const index = line.indexOf(": ");
      return [line.slice(0, index), line.slice(index + 2)];
    }));
    const disposition = headers["content-disposition"];
    return {
      name: /name="([^"]*)"/.exec(disposition)[1],
      filename: /filename="([^"]*)"/.exec(disposition)?.[1] ?? null,
      type: headers["content-type"] ?? null,
      bytes: Buffer.from(content, "latin1"),
    };
  });
  return { contentType, boundary, parts };
}

/**
 * In-memory stand-in for the expo-file-system adapter. `files` maps URI →
 * bytes; parts are `SyntheticExpoFile`s, like the real adapter's `File`s.
 */
export function memoryUploadFiles(entries = {}, faults = {}) {
  const files = new Map(Object.entries(entries));
  const directories = new Set();
  const removed = [];
  let sequence = 0;
  return {
    files,
    directories,
    removed,
    sizeOf(uri) {
      if (faults.sizeOf?.(uri)) throw new Error("synthetic stat failure");
      return files.has(uri) ? files.get(uri).length : null;
    },
    async readRange(uri, offset, length) {
      if (faults.read?.(uri)) throw new Error("synthetic read failure");
      return files.get(uri).subarray(offset, offset + length);
    },
    createRequestDirectory() {
      const directory = `file:///cache/registration-upload/request-${++sequence}`;
      directories.add(directory);
      return directory;
    },
    async copyInto(uri, directory, name) {
      if (faults.copy?.(uri)) throw new Error("synthetic copy failure");
      const target = `${directory}/${name}`;
      if (files.has(target)) throw new Error("copy would overwrite");
      const bytes = faults.truncate?.(uri) ? files.get(uri).subarray(1) : files.get(uri);
      files.set(target, bytes);
      return { part: new SyntheticExpoFile(target, bytes), size: bytes.length };
    },
    removeDirectory(directory) {
      removed.push(directory);
      directories.delete(directory);
      for (const uri of [...files.keys()]) if (uri.startsWith(`${directory}/`)) files.delete(uri);
    },
  };
}
