// Tells a JPEG that may be cut off, as after a failed download, though some
// programs leave out the end marker. Judged by the content: a .png file may
// really be a JPEG. Thumbnails have an end marker too, so segments are skipped by
// their length.
export function isJpegWithoutEnd(data: Uint8Array): boolean {
  if (data[0] !== 0xff || data[1] !== 0xd8) return false;
  for (let offset = 2; offset + 1 < data.length; ) {
    const marker = data[offset + 1] ?? 0;
    // Pixel data has no markers but the restart ones; an FF in it is followed by 0.
    if (data[offset] !== 0xff || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset++;
      continue;
    }
    if (marker === 0xd9) return false;
    if (marker === 0xff) offset++;
    else offset += 2 + (((data[offset + 2] ?? 0) << 8) | (data[offset + 3] ?? 0));
  }
  return true;
}
