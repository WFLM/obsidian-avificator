import { strict as assert } from "node:assert";
import { test } from "node:test";
import { tiffExif } from "./tiff-exif";

const text = (value: string): Uint8Array => Uint8Array.from(value, (char) => char.charCodeAt(0));

type Entry = [tag: number, type: number, count: number, value: number];

const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const BYTES = 7;
const UTF8 = 129;

// How many entries there are, the entries, and the offset of the next directory.
function directory(entries: Entry[], little = true, next = 0): Uint8Array {
  const view = new DataView(new ArrayBuffer(2 + entries.length * 12 + 4));
  view.setUint16(0, entries.length, little);
  entries.forEach(([tag, type, count, value], index) => {
    const at = 2 + index * 12;
    view.setUint16(at, tag, little);
    view.setUint16(at + 2, type, little);
    view.setUint32(at + 4, count, little);
    if (type === SHORT && count === 1) view.setUint16(at + 8, value, little);
    else view.setUint32(at + 8, value, little);
  });
  view.setUint32(2 + entries.length * 12, next, little);
  return new Uint8Array(view.buffer);
}

// The main directory is at 8, and the other parts follow it.
function tiff(entries: Entry[], after: Uint8Array[] = [], little = true, next = 0): Uint8Array {
  const start = little ? [0x49, 0x49, 42, 0, 8, 0, 0, 0] : [0x4d, 0x4d, 0, 42, 0, 0, 0, 8];
  return Uint8Array.from([
    ...start,
    ...directory(entries, little, next),
    ...after.flatMap((part) => [...part]),
  ]);
}

// The entries of a directory: texts as they are, and other values as numbers.
function read(data: Uint8Array, offset = 8): Record<number, string | number> {
  const little = data[0] === 0x49;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found: Record<number, string | number> = {};
  for (let index = 0; index < view.getUint16(offset, little); index++) {
    const at = offset + 2 + index * 12;
    const type = view.getUint16(at + 2, little);
    const count = view.getUint32(at + 4, little);
    const value = type === SHORT ? view.getUint16(at + 8, little) : view.getUint32(at + 8, little);
    const start = count > 4 ? value : at + 8;
    found[view.getUint16(at, little)] =
      type === ASCII ? String.fromCharCode(...data.subarray(start, start + count)) : value;
  }
  return found;
}

void test("copies what describes the image, with the EXIF and GPS directories", () => {
  for (const little of [true, false]) {
    // Main directory: 8 to 98, camera: 98 to 105, EXIF: 105 to 135, date: 135 to 155.
    const file = tiff(
      [
        [256, SHORT, 1, 640],
        [272, ASCII, 7, 98],
        [273, LONG, 1, 5000],
        [274, SHORT, 1, 6],
        [700, 1, 3000, 0],
        [34665, LONG, 1, 105],
        [34853, LONG, 1, 155],
      ],
      [
        text("Camera\0"),
        directory([[36867, ASCII, 20, 135], [40961, SHORT, 1, 1]], little),
        text("2026:12:24 10:20:30\0"),
        directory([[1, ASCII, 2, little ? 0x4e : 0x4e000000]], little),
      ],
      little
    );
    const exif = tiffExif(file);
    assert.ok(exif);
    assert.deepEqual(exif.subarray(0, 4), file.subarray(0, 4));
    const main = read(exif);
    // The size, the pixels, the orientation, and the XMP are about the TIFF itself.
    assert.deepEqual(Object.keys(main), ["272", "34665", "34853"]);
    assert.equal(main[272], "Camera\0");
    assert.deepEqual(read(exif, Number(main[34665])), { 36867: "2026:12:24 10:20:30\0", 40961: 1 });
    assert.deepEqual(read(exif, Number(main[34853])), { 1: "N\0" });
  }
});

// libtiff marks the offset of a directory with a type of its own, which EXIF
// doesn't know.
void test("reads the EXIF directory of a TIFF written by libtiff", () => {
  const exif = tiffExif(tiff([[34665, 13, 1, 26]], [directory([[36867, ASCII, 3, 0x6b6f]])]));
  assert.ok(exif);
  assert.deepEqual([...exif.subarray(10, 14)], [0x69, 0x87, LONG, 0]);
  assert.deepEqual(read(exif, Number(read(exif)[34665])), { 36867: "ok\0" });
});

void test("puts values at even offsets, as EXIF requires", () => {
  const file = tiff([[271, ASCII, 5, 38], [272, ASCII, 7, 43]], [text("ACME\0"), text("Camera\0")]);
  const exif = tiffExif(file);
  assert.ok(exif);
  assert.deepEqual(read(exif), { 271: "ACME\0", 272: "Camera\0" });
  assert.deepEqual(exif.subarray(44, 51), text("Camera\0"));
});

// EXIF 3.0 has a type for it, but programs that don't know it drop the whole EXIF.
void test("marks text in UTF-8 as ordinary text", () => {
  const exif = tiffExif(tiff([[271, UTF8, 6, 38], [272, UTF8, 3, 0x4241]], [text("Caf\xc3\xa9\0")]));
  assert.ok(exif);
  assert.deepEqual(read(exif), { 271: "Caf\xc3\xa9\0", 272: "AB\0" });
});

void test("leaves the EXIF to ImageMagick if only the Photoshop resources have it", () => {
  // The name takes an even number of bytes with its length, and so does the content.
  const resource = (id: number, content: string, name = ""): number[] => [
    ...text("8BIM"), id >> 8, id & 255,
    name.length, ...text(name), ...(name.length % 2 ? [] : [0]),
    0, 0, 0, content.length, ...text(content), ...(content.length % 2 ? [0] : []),
  ];
  const withResources = (resources: number[], ...entries: Entry[]): Uint8Array =>
    tiff(
      [[296, SHORT, 1, 2], [34377, BYTES, resources.length, 38 + entries.length * 12], ...entries],
      [Uint8Array.from(resources)]
    );
  const EXIF = 1058;
  for (const before of [[], resource(1005, "odd"), resource(1005, "even", "a"), resource(2000, "x", "ab")]) {
    assert.equal(tiffExif(withResources([...before, ...resource(EXIF, "II*\0")])), null);
  }
  // The TIFF has its own, or there is none anywhere.
  assert.ok(tiffExif(withResources(resource(EXIF, "II*\0"), [34665, LONG, 1, 8])));
  assert.ok(tiffExif(withResources(resource(EXIF, ""))));
  assert.ok(tiffExif(withResources(resource(1005, "II*\0"))));
  // Only the first list counts: thousands of entries may refer to the same long one.
  const several: Entry[] = [[34377, BYTES, 1, 0], [34377, BYTES, 16, 50]];
  assert.ok(tiffExif(tiff([...several, [296, SHORT, 1, 2]], [Uint8Array.from(resource(EXIF, "II*\0"))])));
  // Damaged: the length goes past the end, or it isn't a list of resources.
  const damaged = resource(1005, "x");
  damaged[8] = 255;
  assert.ok(tiffExif(withResources([...damaged, ...resource(EXIF, "II*\0")])));
  assert.ok(tiffExif(withResources([...text("something else that is long enough")])));
});

// The next directory of a TIFF is its next page; in EXIF it would be a thumbnail.
void test("leaves out the next page", () => {
  const exif = tiffExif(tiff([[272, ASCII, 3, 0x4241]], [], true, 8));
  assert.deepEqual(exif?.subarray(-4), new Uint8Array(4));
});

void test("finds nothing if a TIFF has no EXIF, or the file isn't an ordinary TIFF", () => {
  assert.equal(tiffExif(tiff([[256, SHORT, 1, 640]])), null);
  assert.equal(tiffExif(tiff([])), null);
  assert.equal(tiffExif(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1])), null);
  assert.equal(tiffExif(new Uint8Array(0)), null);
  // Cut off, and with 64-bit offsets.
  assert.equal(tiffExif(text("II*\0\x08\0\0\0")), null);
  assert.equal(tiffExif(text("II+\0\x08\0\0\0\x10\0\0\0\0\0\0\0")), null);
});

void test("survives damaged directories", () => {
  // The EXIF directory is the main one again, and the maker's name is past the end.
  const loop = tiff([[271, ASCII, 100, 5000], [272, ASCII, 3, 0x4241], [34665, LONG, 1, 8]]);
  const exif = tiffExif(loop);
  assert.ok(exif && exif.length < 200);
  assert.equal(read(exif)[272], "AB\0");
  assert.equal(read(exif)[271], undefined);

  // Many entries that share one long value would fill the memory.
  const size = 100_000;
  const shared = Array.from({ length: 1000 }, (): Entry => [270, ASCII, size, 8 + 12_006]);
  const bomb = tiffExif(tiff(shared, [new Uint8Array(size)]));
  assert.ok((bomb?.length ?? 0) < 2 * size);
});

// Read again for each of thousands, a long directory would take minutes.
void test("copies only the first directory of a kind", () => {
  const file = tiff(
    [[34665, LONG, 1, 38], [34665, LONG, 1, 68]],
    [
      directory([[40965, LONG, 1, 68], [40965, LONG, 1, 38]]),
      directory([[1, ASCII, 4, 0x383952]]),
    ]
  );
  const exif = tiffExif(file);
  assert.ok(exif);
  const count = (offset: number): number => new DataView(exif.buffer).getUint16(offset, true);
  assert.equal(count(8), 1);
  const details = Number(read(exif)[34665]);
  assert.equal(count(details), 1);
  assert.deepEqual(read(exif, Number(read(exif, details)[40965])), { 1: "R98\0" });
});

void test("copies a directory with as many entries as it can have", () => {
  const entries = Array.from({ length: 65_535 }, (): Entry => [1, ASCII, 6, 0]);
  const file = tiff([[34665, LONG, 1, 26]], [directory(entries), new Uint8Array(500_000)]);
  const exif = tiffExif(file);
  assert.ok(exif);
  assert.equal(new DataView(exif.buffer).getUint16(Number(read(exif)[34665]), true), 65_535);
});
