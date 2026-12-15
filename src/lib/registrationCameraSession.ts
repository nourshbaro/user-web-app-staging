/** One permission/capture generation at a time. Invalidated results cannot publish. */
export function createDocumentCameraSession() {
  let generation = 0;
  let ready = false;
  let capturing = false;
  return {
    next() {
      ready = false;
      capturing = false;
      return ++generation;
    },
    current: () => generation,
    isCurrent: (attempt: number) => generation === attempt,
    ready() { ready = true; },
    beginCapture() {
      if (!ready || capturing) return null;
      capturing = true;
      return generation;
    },
  };
}

export function chooseDocumentPictureSize(sizes: string[]) {
  let selected: string | undefined;
  let area = 0;
  for (const size of sizes) {
    const [width, height] = size.split("x").map(Number);
    if (!width || !height || Math.max(width, height) > 4096) continue;
    const pixels = width * height;
    if (pixels > area && pixels <= 8_500_000) {
      selected = size;
      area = pixels;
    }
  }
  return selected;
}
