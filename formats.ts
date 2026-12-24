// Format names match ImageMagick's, so they can be looked up in its format
// list as is.
export const IMAGE_FORMATS = [
  "PNG",
  "JPEG",
  "WEBP",
  "HEIC",
  "GIF",
  "BMP",
  "TIFF",
  "JXL",
  "AVIF",
] as const;
export type ImageFormat = (typeof IMAGE_FORMATS)[number];

export const FORMAT_EXTENSIONS: Record<ImageFormat, readonly string[]> = {
  PNG: ["png"],
  JPEG: ["jpg", "jpeg", "jfif"],
  WEBP: ["webp"],
  HEIC: ["heic", "heif"],
  GIF: ["gif"],
  BMP: ["bmp"],
  TIFF: ["tif", "tiff"],
  JXL: ["jxl"],
  AVIF: ["avif"],
};

// Converting AVIF to AVIF would only lose quality, so AVIF images are only
// renamed.
export function canConvert(format: ImageFormat): boolean {
  return format !== "AVIF";
}

export type MultiFrameKind = "animated" | "pages";

// Judges by ImageMagick's frame count, whatever the extension says: a .png
// file may really be an animated GIF or WebP.
export function multiFrameKind(
  format: ImageFormat,
  frameCount: number
): MultiFrameKind | null {
  if (frameCount <= 1) return null;
  return format === "TIFF" ? "pages" : "animated";
}

export function formatForExtension(extension: string): ImageFormat | null {
  const lowerCased = extension.toLowerCase();
  return (
    IMAGE_FORMATS.find((format) => FORMAT_EXTENSIONS[format].includes(lowerCased)) ??
    null
  );
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function isPng(bytes: Uint8Array): boolean {
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

// The type of the first chunk of a PNG that has one of these.
function firstPngChunk(bytes: Uint8Array, types: string[]): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= bytes.length) {
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (types.includes(type)) return type;
    // Chunk length, type, data, and CRC.
    offset += 4 + 4 + view.getUint32(offset) + 4;
  }
  return null;
}

// ImageMagick reads only the first frame of an animated PNG, so the animation
// is detected by the acTL chunk that must come before the image data.
export function isAnimatedPng(bytes: Uint8Array): boolean {
  return isPng(bytes) && firstPngChunk(bytes, ["acTL", "IDAT"]) === "acTL";
}

// Whether Obsidian turns the image as its EXIF says. In a PNG it goes only by
// the eXIf chunk, while ImageMagick also reads EXIF that older programs wrote as
// text.
export function isTurnedByExif(bytes: Uint8Array): boolean {
  return !isPng(bytes) || firstPngChunk(bytes, ["eXIf"]) !== null;
}
