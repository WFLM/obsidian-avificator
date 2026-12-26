# AVIFicator

AVIFicator converts images you paste or drop into Obsidian notes to AVIF with
ImageMagick and renames them using a template. It converts PNG, JPEG, WEBP,
HEIC, GIF, BMP, TIFF, and JPEG XL images; AVIF images are only renamed.

There is also
[AVIFicator Standalone](https://community.obsidian.md/plugins/avificator-standalone),
which does the same on computers and phones without ImageMagick; see
[how they differ](#differences-from-avificator-standalone).

## Features

- Converts images right after you add them to a note, and updates the link,
  whether it is an Obsidian wiki embed or a Markdown image.
- Makes HEIC photos from iPhones visible in notes: Obsidian doesn't support HEIC,
  but it shows AVIF.
- Renames images using a template: the note title and a precise timestamp by
  default.
- Lets you set the quality and encoding speed, and can shrink large images.
- Keeps the EXIF and XMP metadata of images, such as the date, GPS location, and
  camera details, or removes it if you want.
- Keeps the original image if conversion or link replacement fails, and never
  converts animated or multi-page images, so no frames or pages are lost.
- Switches between converting, only renaming, and doing nothing from the
  status bar or the command palette.

## Differences from AVIFicator Standalone

Both plugins have the same modes, file name templates, and conversion settings,
and handle notes and links the same way. They differ in what converts the
images: AVIFicator starts ImageMagick, a separate program that you install
yourself, while AVIFicator Standalone has the converter inside.

Choose AVIFicator if you use only computers, and speed or exact colors matter to
you. Choose AVIFicator Standalone for phones, or if you don't want to install
anything else. Its README has a
[detailed comparison](https://community.obsidian.md/plugins/avificator-standalone#differences-from-avificator).

Use only one of the two plugins on a computer. If both are on, AVIFicator
handles new images and AVIFicator Standalone does nothing. AVIFicator doesn't
run on phones, so if you sync your plugins, you can have both: AVIFicator then
works on the computer and AVIFicator Standalone on the phone.

## Installation

The plugin requires Obsidian Desktop 1.13.0 or newer.

### 1. Install ImageMagick

ImageMagick 7 must be installed with the `magick` command available in `PATH`,
or with its full path set in the plugin settings. Its build must support
writing AVIF files and reading every input format you want to convert.

Check AVIF and HEIC support:

```bash
magick identify -list format | grep -Ei "AVIF|HEIC"
```

The `AVIF` entry must include write support. The `HEIC` entry must include read
support if you want to convert HEIC files. The plugin settings show the same
information under **ImageMagick path**.

If your ImageMagick build lacks AVIF or HEIC support on Debian or Ubuntu,
[IMEI — ImageMagick Easy Install](https://github.com/SoftCreatR/imei) builds
ImageMagick for supported releases with the required AVIF and HEIC delegate
libraries.

### 2. Install the plugin

In Obsidian, open **Settings → Community plugins → Browse**, search for
**AVIFicator**, then install and enable it.

To install it manually, download `main.js`, `manifest.json`, and `styles.css`
from the
[latest release](https://github.com/WFLM/obsidian-avificator/releases/latest)
into `.obsidian/plugins/avificator/` in your vault. Then enable **AVIFicator**
under **Settings → Community plugins**.

To build the plugin from source, see [CONTRIBUTING.md](CONTRIBUTING.md#development).

## Usage

- Drop or paste an image into an open Markdown note. All formats listed under
  [Input formats](#input-formats) are converted and renamed by default; you
  can choose which formats are renamed, converted, or both.
- The plugin will:
  - Convert it to `.avif` using the configured quality and encoding speed.
  - Remove its EXIF and XMP metadata, if you turn this on.
  - Shrink it to the maximum size, if you turn this on.
  - Rename it using the [file name template](#file-name-template), or keep
    its name if renaming is off for the format.
  - Replace the original image link with the new AVIF link.
  - Delete the original permanently, without moving it to the trash, only
    after the link is updated successfully, and only if nothing else links to
    it. The original is the file Obsidian created in the vault for the paste
    or drop; a file dragged from a folder stays where it is.
  - Preserve the original and notify you if conversion fails, or if the image
    is changed or moved while it is converted or renamed.
- Only images you paste or drop into a note are processed. Images that reach
  the vault in other ways, for example through sync while the note is open on
  another device or from other plugins, are left alone.
- Several images pasted or dropped at once into a quote or callout stay inside
  it: Obsidian separates them with a blank line, and the plugin adds the
  quote's `>` to it. This works in every mode.

### What a converted image loses

- **Rare kinds of metadata.** EXIF and XMP are kept unless you turn on **Remove
  metadata**. Other kinds, such as IPTC, and the EXIF of BigTIFF files aren't
  kept, and the camera maker's own notes in TIFF files may become unreadable.
- **The video of a motion photo.** Many Android phones can save a short video
  inside a photo. Only the photo itself is converted, and the original in the
  vault is deleted.

### Modes

The current mode is shown in the status bar as `AVIF: convert`,
`AVIF: rename`, or `AVIF: off`. Click it to switch modes. You can also switch
modes with the **Switch mode: …** commands in the command palette and assign
them hotkeys. The mode is saved and stays the same after restarting Obsidian.

- **Convert to AVIF** (default): converts and renames images as checked under
  [Input formats](#input-formats).
- **Rename only**: renames images of the formats with **Rename** checked and
  updates the link, without converting them. Metadata and size are kept.
- **Off**: leaves new images untouched.

### Animated and multi-page images

An AVIF file made from an animated GIF, WEBP, PNG, or JPEG XL image, or from a
multi-page TIFF, would show only the first frame or page. So in **Convert to
AVIF** mode the plugin checks every image first and never converts these. If
**Rename** is unchecked for the format, such an image is left as is. Otherwise,
by default, the plugin asks what to do:

- **Rename only**: renames the image and updates the link, keeping the
  animation or pages.
- **Leave as is**: doesn't touch the image or the link. Closing the window does
  the same.

In **Rename only** mode, and for formats with only **Rename** checked, these
images are renamed as usual.

### Images that can't be converted

Some images are renamed if **Rename** is checked for the format, and left as is
otherwise:

- Images ImageMagick can't open.
- JPEG files that are cut off, as after a failed download.
- Images with a side over 32,768 pixels, such as very long screenshots: Obsidian
  can't show AVIF images of this size. They are converted if **Limit image size**
  makes them smaller.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| **Mode** | Convert to AVIF | switches the [mode](#modes), as in the status bar |
| **Show mode in status bar** | on | shows `AVIF: …` in the status bar; without it, modes can still be switched here or with the commands |
| **Copy dragged images (file:/// links)** | on | copies a dragged image into the vault when Obsidian only pastes its address |

Obsidian sometimes pastes the `file:///` address of an image dragged from a file
manager as text instead of copying the image, for example on Linux with Wayland.
With **Copy dragged images** on, the plugin copies such images into the vault
itself, using Obsidian's attachment folder, and then converts or renames them as
set under [Input formats](#input-formats). This works in **Convert to AVIF** and
**Rename only** modes. Holding `Ctrl` (`Option` on macOS) while dropping still
inserts a link to the original file.

### File name template

The template sets how images are named in both modes. The extension is added
automatically. Type `{` in the field to pick a variable from a list; an example
name below the field shows the result as you type. Variables:

| Variable | Value |
| --- | --- |
| `{title}` | the note title |
| `{original}` | the original file name, without the extension |
| `{date:FORMAT}` | the date and time in [Moment.js format](https://momentjs.com/docs/#/displaying/format/), the same as in daily notes. `{date}` is `{date:YYYY-MM-DD}` |
| `{counter}` | `000`, or `001`, `002`, and so on if the vault already has a file with that name |

The default template is `{title}-{date:YYYYMMDDHHmmssSSS}{counter}`. Examples
for the note "Team meeting" and the image `IMG_1234.jpg`:

| Template | File name |
| --- | --- |
| `{title}-{date:YYYYMMDDHHmmssSSS}{counter}` | `Team_meeting-20261031143005123000.avif` |
| `{date:YYYY-MM-DD} {title}` | `2026-10-31_Team_meeting.avif` |
| `{title}-{original}` | `Team_meeting-IMG_1234.avif` |

If the template has no `{counter}` and the name is taken, a number is added to
the end: `Team_meeting_1.avif`, `Team_meeting_2.avif`, and so on.

In the note title and the original name, only letters, digits, `.`, `_`, and `-`
are kept; everything else, such as commas, brackets, and emoji, becomes a space.
In the rest of the template, characters that can't be used in file names or
links, such as `:` or `#`, are replaced with `-`.

Long note titles and original names are shortened if the file name would be
longer than 255 bytes, the most that disks usually allow; a character takes from
1 to 4 bytes. If the vault is in an encrypted folder that allows only 143 bytes,
as on Synology and QNAP, the plugin shortens them further. On Windows, it also
keeps the whole path under 260 characters, as Obsidian doesn't show images at
longer ones.

**Replace spaces with underscores** (on by default) puts `_` in place of every
space in the name. Turn it off to keep spaces:
`2026-10-31 Team meeting.avif`.

**Limit file names to 143 bytes** (off by default) is for a vault that syncs to
such an encrypted folder, or from another system to Windows: a path that is fine
on one device may be too long on the other.

### Conversion

These options apply only in **Convert to AVIF** mode, to formats with
**Convert** checked. Renamed images keep their metadata and size.

| Setting | Default | What it does |
| --- | --- | --- |
| **Image quality** | 80 | a whole number from 0 (lowest) to 100 (highest) |
| **Encoding speed** | Fast | **Fast**, **Normal**, or **Slow**; slower encoding makes files a little smaller |
| **Remove metadata** | off | removes EXIF and XMP data, including GPS location and camera details |
| **Limit image size** | off | shrinks images whose longer side exceeds **Maximum size**, keeping their proportions |
| **Maximum size** | 2000 | the longer side in pixels; shown when **Limit image size** is on |
| **When you add an animated or multi-page image** | Ask every time | **Ask every time**, **Rename only**, or **Leave as is**: such images [can't be converted](#animated-and-multi-page-images) |
| **ImageMagick path** | `magick` | the command name or full path of ImageMagick, see [below](#imagemagick-path) |

**Encoding speed:** Fast, Normal, and Slow are the AV1 encoder speeds 8, 6
(ImageMagick's own default), and 4. Normal and Slow make files 1 to 4% smaller
with the same quality to the eye, but encode about 2 to 3 and more than 10 times
slower than Fast.

**Remove metadata** first rotates the image according to its EXIF orientation,
so it stays upright, and keeps its color profile.

### ImageMagick path

By default, the plugin looks for `magick` in `PATH`. Set the full path if
Obsidian can't find it, for example `/opt/homebrew/bin/magick` on macOS with
Homebrew: apps started outside a terminal don't see the shell's `PATH`.

Below the field, the plugin shows what works in green and what doesn't in
orange:

- whether it found ImageMagick, and its version;
- whether ImageMagick can write AVIF;
- which of the plugin's input formats it can read, whether they are turned on
  or not.

ImageMagick is checked when you open the plugin settings and when you change
the path, so after installing or updating it, reopen the settings.

### Input formats

Each format has two checkboxes, both checked by default:

- **Rename** and **Convert**: the image is converted to AVIF and named using
  the template.
- **Rename** only: the image is renamed and keeps its format.
- **Convert** only: the image is converted to AVIF and keeps its name, for
  example `Pasted image 1.png` becomes `Pasted image 1.avif`.
- Neither: the plugin leaves images of this format alone.

AVIF images can only be renamed: converting AVIF to AVIF would only lose
quality, so AVIF has no **Convert** checkbox. AVIF files the plugin creates
itself are never renamed again.

In **Rename only** mode, the **Convert** column is ignored and dimmed; in
**Off** mode, both are. If ImageMagick can't read a format, its name is shown
in orange: such images can only be renamed.

| Format | Extensions |
| --- | --- |
| PNG | `.png` |
| JPEG | `.jpg`, `.jpeg`, `.jfif` |
| WEBP | `.webp` |
| HEIC | `.heic`, `.heif` |
| GIF | `.gif` |
| BMP | `.bmp` |
| TIFF | `.tif`, `.tiff` |
| JXL (JPEG XL) | `.jxl` |
| AVIF (rename only) | `.avif` |

## Privacy

- The plugin doesn't use the network and doesn't collect or send any data.
- The only program it starts is ImageMagick (the `magick` command, or the
  path set in the settings), directly and without a shell, to convert images
  and to check which formats it supports. Your images never leave your
  computer.
- It reads files outside the vault only when **Copy dragged images
  (file:/// links)** is on and you drag an image from a file manager: it reads
  that image to copy it into the vault. It never writes or deletes anything
  outside the vault.

## Troubleshooting

- Make sure the mode isn't **Off** and the format is checked under
  [Input formats](#input-formats).
- Open the plugin settings and read the line under **ImageMagick path**: it
  says whether ImageMagick was found and what it supports.
- Make sure `magick` is available in your system `PATH`, or set its full path
  in the plugin settings.
- Make sure ImageMagick has AVIF write support.
- For HEIC files, make sure ImageMagick has HEIC read support.
- Make sure the image is pasted or dropped into a Markdown note. Images added
  in other ways are left alone.
- If dragging an image from a file manager pastes a `file:///` address, make
  sure **Copy dragged images (file:/// links)** is on and the mode isn't
  **Off**.
- Check the Obsidian developer console (`Ctrl+Shift+I`) for detailed errors.
