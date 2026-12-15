import { fetch as expoFetch } from "expo/fetch";
import { Directory, File, FileMode, Paths, type FileHandle } from "expo-file-system";
import type { ApiTransport } from "@/services/api";
import { failedBeforeSending, type RegistrationUploadFiles } from "@/lib/registrationUpload";

// SDK 58 declares these members on the native base classes, but TypeScript
// loses the inherited members when resolving this package in this project.
type NativeFile = File & { uri: string; exists: boolean; size: number; open(mode: FileMode): FileHandle; copy(to: File): Promise<void> };
type NativeDirectory = Directory & {
  uri: string;
  exists: boolean;
  create(options?: { intermediates?: boolean; idempotent?: boolean }): void;
  delete(): void;
};

const nativeFile = (...uris: (string | Directory)[]) => new File(...uris) as NativeFile;
const nativeDirectory = (...uris: (string | Directory)[]) => new Directory(...uris) as NativeDirectory;

/** Parent of every request-owned upload directory, inside the app cache. */
const UPLOAD_ROOT = "registration-upload";
const active = new Set<string>();
let sequence = 0;

function removeQuietly(entry: { delete(): void; exists: boolean }) {
  try {
    if (entry.exists) entry.delete();
  } catch {
    // Cache only; the OS may evict it. Never log its path.
  }
}

/**
 * expo-file-system adapter for `prepareRegistrationUpload`. Parts are real
 * `File` objects, which `expo/fetch` serializes through `File.bytes()`.
 */
export const registrationUploadFiles: RegistrationUploadFiles<File> = {
  sizeOf(uri) {
    const file = nativeFile(uri);
    return file.exists ? file.size : null;
  },
  async readRange(uri, offset, length) {
    const handle = nativeFile(uri).open(FileMode.ReadOnly);
    try {
      handle.offset = offset;
      return await handle.readBytes(length);
    } finally {
      handle.close();
    }
  },
  createRequestDirectory() {
    const root = nativeDirectory(Paths.cache, UPLOAD_ROOT);
    root.create({ intermediates: true, idempotent: true });
    // Leftovers of a request this process no longer owns (e.g. the app was
    // killed mid-upload). Directories of in-flight requests are kept.
    for (const entry of root.list() as unknown as { uri: string; exists: boolean; delete(): void }[]) {
      if (!active.has(entry.uri)) removeQuietly(entry);
    }
    sequence += 1;
    const name = `${Date.now().toString(36)}-${sequence}-${Math.random().toString(36).slice(2, 10)}`;
    const directory = nativeDirectory(root, name);
    // Not idempotent: an existing directory with this name is never shared.
    directory.create({ idempotent: false });
    active.add(directory.uri);
    return directory.uri;
  },
  async copyInto(uri, directory, name) {
    const copy = nativeFile(nativeDirectory(directory), name);
    await nativeFile(uri).copy(copy);
    const part = nativeFile(copy.uri);
    return { part, size: part.exists ? part.size : null };
  },
  removeDirectory(directory) {
    active.delete(directory);
    removeQuietly(nativeDirectory(directory));
  },
};

/**
 * Document registration sends through `expo/fetch` explicitly, whatever the
 * global `fetch` is (EXPO_PUBLIC_USE_RN_FETCH), because its multipart
 * serializer is the one these `File` parts are built for.
 */
export const registrationUploadTransport: ApiTransport = {
  fetch: expoFetch as unknown as ApiTransport["fetch"],
  failedBeforeSending,
};
