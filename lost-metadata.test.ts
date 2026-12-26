import { strict as assert } from "node:assert";
import { test } from "node:test";
import { brotliCompressSync, constants } from "node:zlib";
import { lostMetadata } from "./lost-metadata";

const bytes = (...parts: (string | ArrayLike<number>)[]): Uint8Array =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === "string" ? Array.from(part, (char) => char.charCodeAt(0)) : Array.from(part)
    )
  );
const uint32 = (value: number): number[] => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255);
const box = (type: string, ...parts: (string | ArrayLike<number>)[]): Uint8Array => {
  const content = bytes(...parts);
  return bytes(uint32(content.length + 8), type, content);
};

// One entry: the camera, "AB".
const EXIF = bytes("II*\0", [8, 0, 0, 0, 1, 0, 0x10, 1, 2, 0, 3, 0, 0, 0], "AB\0\0", [0, 0, 0, 0]);
const XMP = "<x:xmpmeta/>";
const JXL = bytes(box("JXL ", "\r\n\x87\n"), box("ftyp", "jxl ", uint32(0), "jxl "));

const packed = (type: string, content: Uint8Array): Uint8Array =>
  box("brob", type, brotliCompressSync(content));

// What ImageMagick finds in the image it is given.
function profiles(miff: Uint8Array | null): Record<string, Uint8Array> {
  assert.ok(miff);
  const [header = ""] = String.fromCharCode(...miff.subarray(0, 200)).split("\x1a");
  assert.match(header, /^id=ImageMagick .*\ncolumns=1 +rows=1 +depth=8\n(profile=\w+\n)+\f\n:$/s);
  const view = new DataView(miff.buffer, miff.byteOffset);
  let offset = header.length + 1;
  const found: Record<string, Uint8Array> = {};
  for (const [, name = ""] of header.matchAll(/profile=(\w+)/g)) {
    const length = view.getUint32(offset);
    found[name] = miff.slice(offset + 4, offset + 4 + length);
    offset += 4 + length;
  }
  // The only pixel.
  assert.equal(miff.length - offset, 3);
  return found;
}

void test("passes on the EXIF of a TIFF", () => {
  // ImageMagick reads the XMP, tag 700, itself.
  const file = bytes(
    "II*\0", [8, 0, 0, 0, 2, 0],
    [0x10, 1, 2, 0, 3, 0, 0, 0], "AB\0\0",
    [0xbc, 2, 1, 0, 4, 0, 0, 0], "<x/>",
    [0, 0, 0, 0]
  );
  assert.deepEqual(profiles(lostMetadata(file)), { exif: bytes("Exif\0\0", EXIF) });
});

void test("doesn't stop the conversion of a TIFF whose metadata can't be read", (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const file = Object.assign(bytes(EXIF), {
    slice: (): never => {
      throw new RangeError("Too much");
    },
  });
  assert.equal(lostMetadata(file), null);
  assert.equal(warn.mock.callCount(), 1);
});

void test("passes on the EXIF and XMP of a JPEG XL, compressed or not", () => {
  const exif = bytes(uint32(0), EXIF);
  const long = box("xml ", XMP);
  for (const boxes of [
    [box("Exif", exif), box("xml ", XMP)],
    [packed("xml ", bytes(XMP)), packed("Exif", exif)],
    // How many bytes to skip before the EXIF, which some programs forget to write.
    [box("Exif", uint32(2), [0, 0], EXIF), box("xml ", XMP), box("xml ", "<another/>")],
    [box("Exif", EXIF), box("xml ", XMP)],
    // A 64-bit length, and a box that takes the rest of the file.
    [box("Exif", exif), bytes(uint32(1), "xml ", uint32(0), uint32(long.length + 8), XMP)],
    [box("Exif", exif), bytes(uint32(0), "xml ", XMP)],
  ]) {
    assert.deepEqual(profiles(lostMetadata(bytes(JXL, ...boxes))), {
      exif: bytes("Exif\0\0", EXIF),
      xmp: bytes(XMP),
    });
  }
  assert.deepEqual(profiles(lostMetadata(bytes(JXL, box("xml ", XMP)))), { xmp: bytes(XMP) });
});

// ImageMagick turns the pixels, but leaves the orientation in EXIF that has types
// it doesn't know, such as UTF-8 text, 129.
void test("says that the picture of a JPEG XL is upright", () => {
  const camera = [0x0f, 1, 129, 0, 4, 0, 0, 0, 0x43, 0x61, 0x6d, 0];
  const turned = (...orientation: number[]): Uint8Array =>
    bytes("II*\0", [8, 0, 0, 0, 2, 0], camera, [0x12, 1], orientation, [0, 0, 0, 0]);
  const upright = turned(3, 0, 1, 0, 0, 0, 1, 0, 0, 0);
  for (const exif of [
    turned(3, 0, 1, 0, 0, 0, 6, 0, 0, 0),
    // As a 32-bit number, which isn't by the rules.
    turned(4, 0, 1, 0, 0, 0, 6, 0, 0, 0),
  ]) {
    const content = bytes(uint32(0), exif);
    for (const part of [packed("Exif", content), box("Exif", content)]) {
      const file = bytes(JXL, part);
      const original = Uint8Array.from(file);
      assert.deepEqual(profiles(lostMetadata(file)), { exif: bytes("Exif\0\0", upright) });
      // The image itself stays as it was.
      assert.deepEqual(file, original);
    }
  }
  const bigEndian = (value: number): Uint8Array =>
    bytes("MM\0*", [0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(profiles(lostMetadata(bytes(JXL, box("Exif", uint32(0), bigEndian(8))))), {
    exif: bytes("Exif\0\0", bigEndian(1)),
  });
});

void test("passes on nothing if there is nothing, or ImageMagick reads it itself", () => {
  for (const file of [
    bytes(""),
    JXL,
    bytes(JXL, box("jxlc", [0xff, 0x0a, 1])),
    // Without a container there is no place for metadata.
    bytes([0xff, 0x0a], new Uint8Array(20)),
    bytes([0xff, 0xd8, 0xff, 0xe1, 0, 40], "Exif\0\0", EXIF),
    box("ftyp", "heic", uint32(0), "heic", box("Exif", uint32(0), EXIF)),
  ]) {
    assert.equal(lostMetadata(file), null);
  }
});

void test("damaged metadata doesn't take the rest with it", (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const xmp = box("xml ", XMP);
  for (const [damaged, warnings] of [
    [box("brob", "Exif", [1, 2, 3]), 1],
    [box("Exif", uint32(0), "not EXIF"), 0],
    [box("Exif", uint32(5000), EXIF), 0],
    [box("Exif"), 0],
  ] as const) {
    warn.mock.resetCalls();
    assert.deepEqual(profiles(lostMetadata(bytes(JXL, damaged, xmp))), { xmp: bytes(XMP) });
    assert.equal(warn.mock.callCount(), warnings);
  }
  // Longer than the file, or shorter than its own header.
  for (const length of [5000, 3]) {
    const file = bytes(JXL, xmp, uint32(length), "Exif", EXIF);
    assert.deepEqual(profiles(lostMetadata(file)), { xmp: bytes(XMP) });
  }
});

void test("gives up on metadata that would fill the memory", (context) => {
  context.mock.method(console, "warn", () => {});
  const quality = { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } };
  const blank = brotliCompressSync(new Uint8Array(200_000_000), quality);
  assert.ok(blank.length < 1000);
  const file = bytes(JXL, box("brob", "xml ", blank), box("Exif", uint32(0), EXIF));
  assert.deepEqual(Object.keys(profiles(lostMetadata(file))), ["exif"]);
});

// The app would hang meanwhile.
void test("gives up on a file with too much compressed metadata", (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const damaged = box("brob", "Exif", [1, 2, 3]);
  const file = bytes(JXL, ...Array.from({ length: 1000 }, () => damaged), box("xml ", XMP));
  assert.deepEqual(profiles(lostMetadata(file)), { xmp: bytes(XMP) });
  assert.ok(warn.mock.callCount() <= 10);
});
