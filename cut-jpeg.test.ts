import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isJpegWithoutEnd } from "./cut-jpeg";

const bytes = (...parts: number[][]): Uint8Array => Uint8Array.from(parts.flat());

const START = [0xff, 0xd8];
const END = [0xff, 0xd9];
const SCAN = [0xff, 0xda, 0, 3, 9, 1, 2, 0xff, 0, 3, 0xff, 0xd0, 4];

void test("looks for the end of the JPEG itself, not of its thumbnail", () => {
  const thumbnail = [0xff, 0xe1, 0, 6, ...START, ...END];
  // Progressive files have tables between scans, whose bytes may look like the end.
  const table = [0xff, 0xc4, 0, 4, ...END];
  assert.equal(isJpegWithoutEnd(bytes(START, thumbnail, SCAN)), true);
  assert.equal(isJpegWithoutEnd(bytes(START, thumbnail, SCAN, table, SCAN)), true);
  assert.equal(isJpegWithoutEnd(bytes(START, thumbnail, SCAN, table, SCAN, END)), false);
  // Phones add data of their own at the end.
  assert.equal(isJpegWithoutEnd(bytes(START, thumbnail, SCAN, END, [1, 2, 3])), false);
});

void test("leaves other files to ImageMagick", () => {
  assert.equal(isJpegWithoutEnd(bytes([137, 80, 78, 71, 13, 10, 26, 10])), false);
  assert.equal(isJpegWithoutEnd(new Uint8Array(0)), false);
});
