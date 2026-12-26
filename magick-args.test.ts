import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildConvertArgs, buildDecodeArgs, buildImageInfoArgs, type ConvertOptions } from "./magick-args";

const BASE_OPTIONS: ConvertOptions = {
  quality: 80,
  encodingSpeed: 8,
  stripMetadata: false,
  limitImageSize: false,
  maxImageSize: 2000,
};

void test("removes metadata but keeps the color profile when asked", () => {
  assert.deepEqual(
    buildConvertArgs("/vault/in.jpg", {
      ...BASE_OPTIONS,
      stripMetadata: true,
    }),
    [
      "/vault/in.jpg",
      "-auto-orient",
      "+profile",
      "!icc,*",
      "-quality",
      "80",
      "-define",
      "heic:speed=8",
      "avif:-",
    ]
  );
});

void test("takes the pixels as they are if Obsidian ignores the orientation", () => {
  assert.deepEqual(buildConvertArgs("/vault/in.png", BASE_OPTIONS, false).slice(0, 4), [
    "/vault/in.png",
    "-orient",
    "TopLeft",
    "-quality",
  ]);
});

// After the image is upright, so that its orientation isn't taken from there.
void test("takes the metadata from the standard input if asked", () => {
  assert.deepEqual(buildConvertArgs("/vault/in.tif", BASE_OPTIONS, true, true).slice(0, 5), [
    "/vault/in.tif",
    "-auto-orient",
    "-profile",
    "miff:-",
    "-quality",
  ]);
  assert.ok(!buildConvertArgs("/vault/in.tif", BASE_OPTIONS).includes("-profile"));
});

// Older ImageMagick versions don't carry the EXIF orientation over to AVIF.
void test("keeps metadata and size when both options are off, but turns the image upright", () => {
  assert.deepEqual(
    buildConvertArgs("/vault/in.jpg", {
      ...BASE_OPTIONS,
      quality: 55,
    }),
    [
      "/vault/in.jpg",
      "-auto-orient",
      "-quality",
      "55",
      "-define",
      "heic:speed=8",
      "avif:-",
    ]
  );
});

void test("shrinks only images whose longer side exceeds the limit", () => {
  assert.deepEqual(
    buildConvertArgs("/vault/in.jpg", {
      ...BASE_OPTIONS,
      limitImageSize: true,
      maxImageSize: 1600,
    }),
    [
      "/vault/in.jpg",
      "-auto-orient",
      "-resize",
      "1600x1600>",
      "-quality",
      "80",
      "-define",
      "heic:speed=8",
      "avif:-",
    ]
  );
});

void test("passes the encoding speed to the AV1 encoder", () => {
  assert.deepEqual(buildConvertArgs("/vault/in.jpg", { ...BASE_OPTIONS, encodingSpeed: 4 }).slice(-3), [
    "-define",
    "heic:speed=4",
    "avif:-",
  ]);
});

// The plugin adds the AVIF to the vault itself.
void test("writes the AVIF to standard output", () => {
  assert.deepEqual(buildConvertArgs("/vault/growth%o.png", BASE_OPTIONS), [
    "/vault/growth%o.png",
    "-auto-orient",
    "-quality",
    "80",
    "-define",
    "heic:speed=8",
    "avif:-",
  ]);
});

void test("decodes an image without writing it", () => {
  assert.deepEqual(buildDecodeArgs("/vault/in.jpg"), ["/vault/in.jpg", "null:"]);
});

// ImageMagick 6 has no "magick identify", only "convert", and -format with
// info: would print the count once per frame.
void test("prints the frame count and size once, without the identify subcommand", () => {
  assert.deepEqual(buildImageInfoArgs("/vault/in.gif"), [
    "-ping",
    "/vault/in.gif",
    "-print",
    "%n %w %h\n",
    "null:",
  ]);
});
