import { File, FileMode, Paths, type FileHandle } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import {
  checkDocumentDimensions,
  DocumentImageError,
  inspectDocumentImage,
  MAX_OUTPUT_EDGE,
} from "@/lib/registrationImagePolicy";
import { MAX_DOCUMENT_BYTES, type DocumentPhoto } from "@/lib/registrationDocuments";

type Source = "camera" | "picker";
let processing = false;

// SDK 58 declares these members on the native base class, but TypeScript
// loses the inherited members when resolving this package in this project.
function localFile(uri: string) {
  return new File(uri) as File & { exists: boolean; size: number; delete(): void; open(mode: FileMode): FileHandle };
}

export function discardDocumentSource(uri: string, source: Source) {
  // The SDK returns actual copies under this app's cache. Unknown picker paths
  // can be OS- or user-owned and must never be deleted.
  const cache = (Paths.cache as unknown as { uri: string }).uri.replace(/\/$/, "") + "/";
  if (!uri.startsWith(cache)) return;
  const relative = uri.slice(cache.length);
  if (!/^(?:[A-Za-z]+\/)?[a-f0-9-]{36}\.[a-z0-9]+$/i.test(relative)) return;
  if (source === "camera" ? !relative.startsWith("Camera/") : !relative.startsWith("ImagePicker/") && relative.includes("/")) return;
  deleteTemporaryFile(uri);
}

function deleteTemporaryFile(uri: string) {
  try {
    const file = localFile(uri);
    if (file.exists) file.delete();
  } catch {
    // A managed cache copy may already be gone. Never log its path.
  }
}

export async function prepareDocumentPhoto(uri: string, source: Source): Promise<DocumentPhoto> {
  try {
    if (processing) throw new DocumentImageError("busy");
    processing = true;
    try {
      const input = localFile(uri);
      const size = input.size;
      const handle = input.open(FileMode.ReadOnly);
      try {
        await inspectDocumentImage(size, async (offset, length) => {
          handle.offset = offset;
          return handle.readBytes(length);
        });
      } finally {
        handle.close();
      }

      const context = ImageManipulator.manipulate(uri, { maxWidth: MAX_OUTPUT_EDGE, maxHeight: MAX_OUTPUT_EDGE });
      try {
        const image = await context.renderAsync();
        try {
          checkDocumentDimensions(image);
          if (Math.max(image.width, image.height) > MAX_OUTPUT_EDGE) throw new DocumentImageError("tooLarge");
          // Reuse the downsampled oriented bitmap for the bounded encoding attempts.
          for (const compress of [0.9, 0.78, 0.64]) {
            const result = await image.saveAsync({ format: SaveFormat.JPEG, compress });
            const output = localFile(result.uri);
            if (output.size > 0 && output.size <= MAX_DOCUMENT_BYTES) {
              return { uri: result.uri, dispose: () => deleteTemporaryFile(result.uri) };
            }
            deleteTemporaryFile(result.uri);
          }
          throw new DocumentImageError("tooLarge");
        } finally {
          image.release();
        }
      } finally {
        context.release();
      }
    } finally {
      processing = false;
    }
  } finally {
    discardDocumentSource(uri, source);
  }
}
