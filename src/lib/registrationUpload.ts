import {
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_TOTAL_BYTES,
  type DocumentSide,
  type RegistrationDocument,
} from "./registrationDocuments.ts";

/**
 * Prepares a registration's confirmed document JPEGs for Expo's multipart
 * serializer (`expo/fetch`). Pure: the file system is injected, so the
 * checks, the size limits and the cleanup ownership are testable in Node.
 *
 * Expo's serializer accepts strings, Blobs, and file objects that expose
 * `bytes()` (expo-file-system `File`). It rejects React Native's
 * `{ uri, name, type }` objects. It takes the part filename from the file's
 * basename and the content type from its extension, so each photo is copied
 * into a fresh request-owned directory as `id-document-<side>.jpg`.
 *
 * Ownership: the source JPEGs belong to the form's `DocumentPhoto`s (and the
 * caller's lease); they are only read, never moved or deleted. The
 * request-owned directory belongs to the returned `dispose`, which the caller
 * runs once the request settles, whatever the outcome.
 */

export type RegistrationUploadFailure = "missing" | "unreadable" | "empty" | "tooLarge";

export class RegistrationUploadError extends Error {
  readonly reason: RegistrationUploadFailure;

  constructor(reason: RegistrationUploadFailure) {
    super(reason);
    this.name = "RegistrationUploadError";
    this.reason = reason;
  }
}

export interface RegistrationUploadFiles<Part> {
  /** Byte size of the local file, or null when it does not exist. */
  sizeOf(uri: string): number | null;
  /** Reads `length` bytes at `offset` (bounded; never the whole image). */
  readRange(uri: string, offset: number, length: number): Promise<Uint8Array>;
  /** Creates a new, uniquely named directory owned by one request. */
  createRequestDirectory(): string;
  /** Copies `uri` into `directory` as `name`; the copy is the multipart part. */
  copyInto(uri: string, directory: string, name: string): Promise<{ part: Part; size: number | null }>;
  /** Removes a request-owned directory and everything in it. */
  removeDirectory(directory: string): void;
}

export type RegistrationUploadPart<Part> = {
  field: `id_document_${DocumentSide}`;
  filename: `id-document-${DocumentSide}.jpg`;
  part: Part;
  size: number;
};

export type PreparedRegistrationUpload<Part> = {
  parts: RegistrationUploadPart<Part>[];
  /** Idempotent; never throws. Removes only the request-owned copies. */
  dispose(): void;
};

function documentPhotos(document: RegistrationDocument) {
  return document.type === "civil_id"
    ? [["front", document.front], ["back", document.back]] as const
    : [["front", document.front]] as const;
}

/** True for a complete baseline/progressive JPEG stream: SOI ... EOI. */
async function looksLikeCompleteJpeg<Part>(files: RegistrationUploadFiles<Part>, uri: string, size: number) {
  const head = await files.readRange(uri, 0, 3);
  const tail = await files.readRange(uri, size - 2, 2);
  return head.length === 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
    && tail.length === 2 && tail[0] === 0xff && tail[1] === 0xd9;
}

/** The documented limits; overridable only so tests can reach the total guard. */
export const REGISTRATION_UPLOAD_LIMITS = { perImage: MAX_DOCUMENT_BYTES, total: MAX_DOCUMENT_TOTAL_BYTES };

export async function prepareRegistrationUpload<Part>(
  document: RegistrationDocument,
  files: RegistrationUploadFiles<Part>,
  limits = REGISTRATION_UPLOAD_LIMITS,
): Promise<PreparedRegistrationUpload<Part>> {
  const sources: { side: DocumentSide; uri: string; size: number }[] = [];
  let total = 0;
  for (const [side, photo] of documentPhotos(document)) {
    let size: number | null;
    try {
      size = files.sizeOf(photo.uri);
    } catch {
      throw new RegistrationUploadError("unreadable");
    }
    if (size === null) throw new RegistrationUploadError("missing");
    if (!Number.isSafeInteger(size) || size < 0) throw new RegistrationUploadError("unreadable");
    if (size === 0) throw new RegistrationUploadError("empty");
    if (size > limits.perImage) throw new RegistrationUploadError("tooLarge");
    let complete: boolean;
    try {
      complete = size >= 5 && await looksLikeCompleteJpeg(files, photo.uri, size);
    } catch {
      throw new RegistrationUploadError("unreadable");
    }
    if (!complete) throw new RegistrationUploadError("unreadable");
    total += size;
    sources.push({ side, uri: photo.uri, size });
  }
  if (total > limits.total) throw new RegistrationUploadError("tooLarge");

  let directory: string;
  try {
    directory = files.createRequestDirectory();
  } catch {
    throw new RegistrationUploadError("unreadable");
  }
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      files.removeDirectory(directory);
    } catch {
      // Cache copies only; the OS may evict them. Never log their path.
    }
  };

  try {
    const parts: RegistrationUploadPart<Part>[] = [];
    for (const { side, uri, size } of sources) {
      const filename = `id-document-${side}.jpg` as const;
      const copy = await files.copyInto(uri, directory, filename);
      // The source may have changed or vanished during the copy.
      if (copy.size !== size) throw new RegistrationUploadError("unreadable");
      parts.push({ field: `id_document_${side}`, filename, part: copy.part, size });
    }
    return { parts, dispose };
  } catch (error) {
    dispose();
    throw error instanceof RegistrationUploadError ? error : new RegistrationUploadError("unreadable");
  }
}

/**
 * The exact errors `expo/fetch`'s body serializer (`normalizeBodyInitAsync`,
 * `convertFormDataAsync`) throws before `NativeRequest.start`. Only these are
 * concrete evidence that nothing was sent. Any other error, including a
 * `FetchError` ("fetch failed: …") and anything unrecognized, is never
 * reported as pre-send.
 */
const EXPO_SERIALIZATION_FAILURES: readonly (readonly [ErrorConstructor | TypeErrorConstructor, string])[] = [
  [Error, "Unsupported FormData implementation"],
  [Error, "Unsupported FormDataPart implementation"],
  [TypeError, "Unsupported BodyInit type"],
];

export function failedBeforeSending(error: unknown) {
  return EXPO_SERIALIZATION_FAILURES.some(([type, message]) =>
    error instanceof Error && Object.getPrototypeOf(error) === type.prototype && error.message === message);
}
