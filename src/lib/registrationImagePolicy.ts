export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
export const MAX_SOURCE_PIXELS = 16 * 1024 * 1024;
export const MAX_SOURCE_EDGE = 6144;
export const MAX_OUTPUT_EDGE = 2400;

type Dimensions = { width: number; height: number };
type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

export class DocumentImageError extends Error {
  readonly reason: "unsupported" | "unreadable" | "tooLarge" | "busy";

  constructor(reason: DocumentImageError["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

const unreadable = () => new DocumentImageError("unreadable");
const unsupported = () => new DocumentImageError("unsupported");
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const u16 = (b: Uint8Array, i: number) => b[i] * 256 + b[i + 1];
const u32 = (b: Uint8Array, i: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(i);
const tag = (b: Uint8Array, i: number) => String.fromCharCode(...b.subarray(i, i + 4));

export function checkDocumentDimensions({ width, height }: Dimensions) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw unreadable();
  if (Math.max(width, height) > MAX_SOURCE_EDGE || width * height > MAX_SOURCE_PIXELS) {
    throw new DocumentImageError("tooLarge");
  }
}

/** Inspect the primary image and all frame/chunk boundaries with at most a 32 KiB read window. */
export async function inspectDocumentImage(size: number, readAt: ReadAt): Promise<Dimensions> {
  if (!Number.isSafeInteger(size) || size < 1) throw unreadable();
  if (size > MAX_SOURCE_BYTES) throw new DocumentImageError("tooLarge");
  let base = 0;
  let window: Uint8Array = new Uint8Array(0);
  const read = async (offset: number, length: number) => {
    if (offset + length > size) throw unreadable();
    if (offset < base || offset + length > base + window.length) {
      window = await readAt(offset, Math.min(size - offset, 32 * 1024));
      base = offset;
    }
    if (offset + length > base + window.length) throw unreadable();
    return window.subarray(offset - base, offset - base + length);
  };

  const signature = await read(0, Math.min(8, size));
  if (signature[0] === 255 && signature[1] === 216) {
    let offset = 2;
    let dimensions: Dimensions | undefined;
    let scanning = false;
    let sawScan = false;
    let components = 0;
    // Scan markers without decoding entropy. A JPEG may have multiple scans of one frame.
    const nextMarker = async () => {
      let prefix = false;
      while (offset < size) {
        await read(offset, 1);
        let index = offset - base;
        while (index < window.length) {
          if (!prefix) {
            if (scanning) {
              index = window.indexOf(255, index);
              if (index < 0) break;
            } else if (window[index] !== 255) {
              throw unreadable();
            }
            prefix = true;
            index += 1;
            continue;
          }
          const marker = window[index++];
          if (marker === 255) continue;
          prefix = false;
          if (scanning && (marker === 0 || (marker >= 208 && marker <= 215))) continue;
          offset = base + index;
          return marker;
        }
        offset = base + window.length;
      }
      throw unreadable();
    };
    for (let segment = 0; segment < 512; segment += 1) {
      const marker = await nextMarker();
      scanning = false;
      if (marker === 217) {
        if (!dimensions || !sawScan) throw unreadable();
        if (offset !== size) throw unsupported();
        return dimensions;
      }
      const length = u16(await read(offset, 2), 0);
      if (length < 2 || offset + length > size) throw unreadable();
      const payload = offset + 2;
      if (marker === 192 || marker === 193 || marker === 194) {
        if (dimensions) throw unsupported();
        if (length < 8) throw unreadable();
        const frame = await read(payload, 6);
        components = frame[5];
        if (frame[0] !== 8 || components < 1 || components > 4 || length !== 8 + 3 * components) throw unreadable();
        dimensions = { width: u16(frame, 3), height: u16(frame, 1) };
        checkDocumentDimensions(dimensions);
      } else if (marker === 218) {
        if (!dimensions || length < 6) throw unreadable();
        const channels = (await read(payload, 1))[0];
        if (channels < 1 || channels > components || length !== 6 + channels * 2) throw unreadable();
        scanning = true;
        sawScan = true;
      } else if (marker >= 224 && marker <= 239) {
        if (marker === 226 && length >= 6 && tag(await read(payload, 4), 0) === "MPF\0") throw unsupported();
      } else if (![196, 219, 221, 254].includes(marker)) {
        throw unsupported();
      }
      offset += length;
    }
    throw unreadable();
  }

  if (pngSignature.every((byte, index) => signature[index] === byte)) {
    const header = await read(8, 25);
    if (u32(header, 0) !== 13 || tag(header, 4) !== "IHDR" || header[18] || header[19] || header[20] > 1) {
      throw unreadable();
    }
    const dimensions = { width: u32(header, 8), height: u32(header, 12) };
    checkDocumentDimensions(dimensions);
    let data = 0;
    let endedData = false;
    for (let offset = 33, count = 0; offset < size && count < 65536; count += 1) {
      const chunk = await read(offset, 8);
      const length = u32(chunk, 0);
      const type = tag(chunk, 4);
      offset += length + 12;
      if (offset > size || !/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type)) throw unreadable();
      if (type === "acTL" || type === "fcTL" || type === "fdAT") throw unsupported();
      if (type === "IEND") {
        if (!data || length || offset !== size) throw unreadable();
        return dimensions;
      }
      if (type === "IDAT") {
        if (endedData) throw unreadable();
        data += length;
      } else {
        if (data) endedData = true;
        if (type[0] === type[0].toUpperCase() && (type !== "PLTE" || endedData)) throw unreadable();
      }
    }
    throw unreadable();
  }

  throw unsupported();
}
