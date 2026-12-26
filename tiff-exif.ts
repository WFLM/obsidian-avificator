// Makes an EXIF block out of a TIFF, which has the same structure but keeps the EXIF
// tags among its own, so its offsets count from the start of the whole file.
const EXIF_DIRECTORY = 34665;
const GPS_DIRECTORY = 34853;
const INTEROPERABILITY_DIRECTORY = 40965;
// Photoshop's own list of data, and what has the EXIF in it.
const PHOTOSHOP_RESOURCES = 34377;
const EXIF_RESOURCE = 1058;

// The tags of a TIFF that describe the picture. The others are about how the
// file stores it.
const DESCRIPTIVE_TAGS = [
  270, // Description
  271, // Make
  272, // Model
  282, // Horizontal resolution
  283, // Vertical resolution
  296, // Unit of resolution
  305, // Software
  306, // Date and time
  315, // Artist
  316, // Host computer
  18246, // Rating
  33432, // Copyright
  40091, // Title, comment, author, keywords, and subject, as Windows writes them
  40092,
  40093,
  40094,
  40095,
  EXIF_DIRECTORY,
  GPS_DIRECTORY,
];

// The directories that a directory refers to.
const SUBDIRECTORIES: Record<number, number[]> = {
  [EXIF_DIRECTORY]: [INTEROPERABILITY_DIRECTORY],
  [GPS_DIRECTORY]: [],
  [INTEROPERABILITY_DIRECTORY]: [],
};

const ORIENTATION = 274;
const UPRIGHT = 1;

const SHORT = 3;
const LONG = 4;
// As LONG, for the offset of a directory. EXIF doesn't know it, but libtiff
// writes it into TIFF files.
const IFD = 13;
const ASCII = 2;
// Text too, new in EXIF 3.0.
const UTF8 = 129;
// The bytes a value of each type takes.
const TYPE_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

interface Entry {
  tag: number;
  type: number;
  // Where the entry's 12 bytes are, and its value.
  offset: number;
  start: number;
  size: number;
}

export function viewOf(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

export function textAt(data: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...data.subarray(offset, offset + length));
}

function isLittleEndian(data: Uint8Array): boolean {
  return data[0] === 0x49;
}

export function startsWithTiffHeader(data: Uint8Array): boolean {
  return ["II*\0", "MM\0*"].includes(textAt(data, 0, 4));
}

// Leaves out entries whose value isn't in the file.
function entriesAt(data: Uint8Array, directory: number): Entry[] {
  if (directory + 2 > data.length) return [];
  const view = viewOf(data);
  const little = isLittleEndian(data);
  const entries: Entry[] = [];
  const count = view.getUint16(directory, little);
  const end = Math.min(directory + 2 + count * 12, data.length - 11);
  for (let offset = directory + 2; offset < end; offset += 12) {
    const type = view.getUint16(offset + 2, little);
    const typeSize = type === UTF8 ? 1 : TYPE_SIZES[type] ?? 0;
    const size = view.getUint32(offset + 4, little) * typeSize;
    const start = size <= 4 ? offset + 8 : view.getUint32(offset + 8, little);
    if (size === 0 || start + size > data.length) continue;
    entries.push({ tag: view.getUint16(offset, little), type, offset, start, size });
  }
  return entries;
}

// Copies a directory to be placed at the given offset, along with its values
// and the directories it refers to. null if it takes too much.
function copyDirectory(
  data: Uint8Array,
  directory: number,
  isWanted: (tag: number) => boolean,
  at: number
): Uint8Array | null {
  const little = isLittleEndian(data);
  // In a damaged file, many entries may share one value; copied each time, it
  // would fill the memory.
  const limit = data.length + 65_536;
  // Of several directories of a kind, only the first one is copied: thousands of
  // entries may refer to the same long one.
  const copied = new Set<number>();
  const entries = entriesAt(data, directory).filter(({ tag, type }) => {
    if (!isWanted(tag)) return false;
    if (!(tag in SUBDIRECTORIES)) return true;
    if ((type !== LONG && type !== IFD) || copied.has(tag)) return false;
    copied.add(tag);
    return true;
  });
  // How many entries, the entries, and the offset of the next directory: none.
  const table = new Uint8Array(2 + entries.length * 12 + 4);
  const view = viewOf(table);
  view.setUint16(0, entries.length, little);
  const parts: Uint8Array[] = [table];
  let end = at + table.length;
  for (const [index, { tag, type, offset, start, size }] of entries.entries()) {
    const row = 2 + index * 12;
    table.set(data.subarray(offset, offset + 12), row);
    // Programs that don't know the new type would drop the whole EXIF. Under the old
    // one they read UTF-8 all the same.
    if (type === UTF8) view.setUint16(row + 2, ASCII, little);
    const children = SUBDIRECTORIES[tag];
    let value: Uint8Array | null = null;
    if (children) {
      const child = viewOf(data).getUint32(start, little);
      const belongs = (other: number): boolean =>
        children.includes(other) || !(other in SUBDIRECTORIES);
      value = copyDirectory(data, child, belongs, end);
      if (!value) return null;
      view.setUint16(row + 2, LONG, little);
    } else if (size > 4) {
      value = data.subarray(start, start + size);
    }
    if (!value) continue;
    view.setUint32(row + 8, end, little);
    // Values start at even offsets.
    parts.push(value, new Uint8Array(value.length % 2));
    end += value.length + (value.length % 2);
    if (end > limit) return null;
  }
  return concat(parts);
}

// Each resource is a signature, its number, a name, a length, and the data. The name,
// with its own length, and the data take an even number of bytes.
function hasExifResource(resources: Uint8Array): boolean {
  const view = viewOf(resources);
  let offset = 0;
  while (offset + 12 <= resources.length && textAt(resources, offset, 4) === "8BIM") {
    const nameLength = 1 + view.getUint8(offset + 6);
    const start = offset + 6 + nameLength + (nameLength % 2) + 4;
    if (start > resources.length) return false;
    const length = view.getUint32(start - 4);
    if (view.getUint16(offset + 4) === EXIF_RESOURCE && length > 0) return true;
    offset = start + length + (length % 2);
  }
  return false;
}

// Whether the TIFF has no EXIF directory, and only the Photoshop resources have EXIF.
function hasOnlyPhotoshopExif(data: Uint8Array, directory: number): boolean {
  const entries = entriesAt(data, directory);
  if (entries.some(({ tag }) => tag === EXIF_DIRECTORY)) return false;
  // Only the first one: thousands of entries may refer to the same long list.
  const resources = entries.find(({ tag }) => tag === PHOTOSHOP_RESOURCES);
  if (!resources) return false;
  const { start, size } = resources;
  return hasExifResource(data.subarray(start, start + size));
}

// null if there is none, or if ImageMagick finds it itself: it reads the Photoshop
// resources. BigTIFF files, which are rare, aren't read.
export function tiffExif(data: Uint8Array): Uint8Array | null {
  if (!startsWithTiffHeader(data) || data.length < 8) return null;
  const little = isLittleEndian(data);
  const header = data.slice(0, 8);
  viewOf(header).setUint32(4, 8, little);
  const directory = viewOf(data).getUint32(4, little);
  if (hasOnlyPhotoshopExif(data, directory)) return null;
  const copy = copyDirectory(data, directory, (tag) => DESCRIPTIVE_TAGS.includes(tag), 8);
  // A table without entries takes 6 bytes.
  return copy && copy.length > 6 ? concat([header, copy]) : null;
}

// A copy of an EXIF block that says that the picture is upright, if it says
// anything about it.
export function uprightExif(exif: Uint8Array): Uint8Array {
  // Not slice(), which in a Node Buffer doesn't copy.
  const copy = new Uint8Array(exif);
  if (copy.length < 8) return copy;
  const view = viewOf(copy);
  const little = isLittleEndian(copy);
  for (const { tag, offset } of entriesAt(copy, view.getUint32(4, little))) {
    if (tag !== ORIENTATION) continue;
    view.setUint16(offset + 2, SHORT, little);
    view.setUint32(offset + 4, 1, little);
    view.setUint32(offset + 8, 0);
    view.setUint16(offset + 8, UPRIGHT, little);
  }
  return copy;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}
