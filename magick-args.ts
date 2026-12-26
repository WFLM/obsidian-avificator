export interface ConvertOptions {
  quality: number;
  encodingSpeed: number;
  stripMetadata: boolean;
  limitImageSize: boolean;
  maxImageSize: number;
}

// The AVIF goes to standard output, so the plugin can add it to the vault.
// Without autoOrient, the pixels are upright as they are, whatever the metadata says.
// With hasMetadata, an image whose metadata is to be added comes to standard input.
export function buildConvertArgs(
  inputPath: string,
  options: ConvertOptions,
  autoOrient = true,
  hasMetadata = false
): string[] {
  // -strip would also drop the ICC profile and shift colors of wide-gamut
  // photos, so remove every profile except ICC instead.
  const metadataArgs = options.stripMetadata ? ["+profile", "!icc,*"] : [];
  // The ">" flag only shrinks images larger than the box, never enlarges.
  const sizeArgs = options.limitImageSize
    ? ["-resize", `${options.maxImageSize}x${options.maxImageSize}>`]
    : [];

  return [
    inputPath,
    // Rotates the pixels as the EXIF orientation says, so the image stays
    // upright without it: older ImageMagick versions don't carry it over to
    // AVIF, and removing metadata drops it.
    ...(autoOrient ? ["-auto-orient"] : ["-orient", "TopLeft"]),
    ...(hasMetadata ? ["-profile", "miff:-"] : []),
    ...metadataArgs,
    ...sizeArgs,
    "-quality",
    options.quality.toString(),
    // The AV1 encoder's speed, 6 by default in ImageMagick.
    "-define",
    `heic:speed=${options.encodingSpeed}`,
    "avif:-",
  ];
}

// "magick identify" exists only in ImageMagick 7, while this also works with
// ImageMagick 6's convert. -print writes the frame count and the size once, not
// per frame.
export function buildImageInfoArgs(inputPath: string): string[] {
  return ["-ping", inputPath, "-print", "%n %w %h\n", "null:"];
}

// Shows the warnings that -ping doesn't.
export function buildDecodeArgs(inputPath: string): string[] {
  return [inputPath, "null:"];
}
