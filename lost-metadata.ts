// Finds the metadata that ImageMagick doesn't take from an image itself: the EXIF
// of a TIFF and, in 7.1.1 and older versions, the compressed metadata of a JPEG XL.
import { brotliDecompressSync } from "node:zlib";
import { concat, startsWithTiffHeader, textAt, tiffExif, uprightExif, viewOf } from "./tiff-exif";

const JXL_START = "\0\0\0\x0cJXL \r\n\x87\n";
// ImageMagick keeps EXIF with this prefix, as JPEG files do.
const EXIF_PREFIX = "Exif\0\0";
// More than any program writes. A small file may unpack to much more than the
// memory can hold.
const MAX_UNPACKED_BYTES = 16_000_000;
// Real files have one of each kind; unpacking thousands would take minutes.
const MAX_PACKED_BOXES = 10;

// By ImageMagick's names.
interface Profiles {
  exif?: Uint8Array;
  xmp?: Uint8Array;
}

// An image to hand to ImageMagick for its metadata, or null if there is nothing
// to add. Goes by the content, whatever the extension says.
export function lostMetadata(data: Uint8Array): Uint8Array | null {
  const { exif, xmp } = profilesOf(data);
  const profiles: [string, Uint8Array][] = [];
  if (exif) profiles.push(["exif", concat([toBytes(EXIF_PREFIX), exif])]);
  if (xmp) profiles.push(["xmp", xmp]);
  return profiles.length > 0 ? toMiff(profiles) : null;
}

function profilesOf(data: Uint8Array): Profiles {
  if (textAt(data, 0, JXL_START.length) === JXL_START) return jxlProfiles(data);
  // ImageMagick reads the XMP of a TIFF.
  try {
    const exif = tiffExif(data);
    return exif ? { exif } : {};
  } catch (error: unknown) {
    // No reason not to convert the image.
    console.warn("Could not read some of the image's metadata", { error });
    return {};
  }
}

// Of several boxes of a kind, takes the first one that can be read.
function jxlProfiles(data: Uint8Array): Profiles {
  const profiles: Profiles = {};
  let packedCount = 0;
  for (const box of boxesOf(data)) {
    const isPacked = box.type === "brob";
    const type = isPacked ? textAt(box.content, 0, 4) : box.type;
    if (type !== "Exif" && type !== "xml ") continue;
    if (isPacked && ++packedCount > MAX_PACKED_BOXES) continue;
    try {
      const content = isPacked
        ? brotliDecompressSync(box.content.subarray(4), { maxOutputLength: MAX_UNPACKED_BYTES })
        : box.content;
      if (type === "xml ") {
        if (content.length > 0) profiles.xmp ??= content;
      } else {
        const exif = afterOffset(content);
        // By then ImageMagick has turned the pixels, and it can't always change
        // the EXIF itself.
        if (startsWithTiffHeader(exif)) profiles.exif ??= uprightExif(exif);
      }
    } catch (error: unknown) {
      // No reason not to convert the image.
      console.warn("Could not read some of the image's metadata", { error });
    }
  }
  return profiles;
}

// JPEG XL puts before the EXIF how many bytes to skip; some programs forget to.
function afterOffset(content: Uint8Array): Uint8Array {
  if (startsWithTiffHeader(content) || content.length < 4) return content;
  return content.subarray(4 + uint32At(content, 0));
}

function* boxesOf(data: Uint8Array): Generator<{ type: string; content: Uint8Array }> {
  let offset = 0;
  while (offset + 8 <= data.length) {
    let size = uint32At(data, offset);
    let header = 8;
    if (size === 1 && offset + 16 <= data.length) {
      size = uint32At(data, offset + 8) * 2 ** 32 + uint32At(data, offset + 12);
      header = 16;
    } else if (size === 0) {
      size = data.length - offset;
    }
    if (size < header || offset + size > data.length) return;
    yield {
      type: textAt(data, offset + 4, 4),
      content: data.subarray(offset + header, offset + size),
    };
    offset += size;
  }
}

// ImageMagick's own format: every build reads it, and the metadata may be of any
// size, unlike in a JPEG. The image is a single pixel.
function toMiff(profiles: [name: string, content: Uint8Array][]): Uint8Array {
  const header = [
    "id=ImageMagick  version=1.0",
    "class=DirectClass",
    "columns=1  rows=1  depth=8",
    ...profiles.map(([name]) => `profile=${name}`),
    "\f",
    ":\x1a",
  ].join("\n");
  const contents = profiles.flatMap(([, content]) => {
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, content.length);
    return [length, content];
  });
  return concat([toBytes(header), ...contents, new Uint8Array(3)]);
}

function toBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function uint32At(data: Uint8Array, offset: number): number {
  return viewOf(data).getUint32(offset);
}
