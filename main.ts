import {
  AbstractInputSuggest,
  Plugin,
  TFile,
  Notice,
  App,
  Editor,
  MarkdownFileInfo,
  MarkdownView,
  Menu,
  Modal,
  Platform,
  PluginSettingTab,
  Setting,
  FileSystemAdapter,
  TAbstractFile,
  debounce,
  getLinkpath,
  moment,
  normalizePath,
  setTooltip,
  type DataWriteOptions,
  type Debouncer,
  type FileStats,
  type ToggleComponent,
} from "obsidian";
import { isolateHistory, undo } from "@codemirror/commands";
import { Transaction, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { promisify } from "node:util";
import { isJpegWithoutEnd } from "./cut-jpeg";
import {
  dropInsertsAddresses,
  parseFileUriList,
  vaultRelativePath,
} from "./dropped-files";
import { InsertWindow, dropFileCount, pasteFileCount } from "./insert-window";
import {
  buildFileStem,
  isShortFileName,
  filterTemplateSuggestions,
  findPartialVariable,
  findUnknownVariable,
  insertVariable,
  keepFileStem,
  templateSuggestions,
  type FileNameValues,
  type TemplateSuggestion,
} from "./file-name";
import {
  applyChanges,
  differingPart,
  findImageEmbedTargets,
  findLinkTargets,
  imageEmbedChanges,
  isFileNameTaken,
  type TextChange,
} from "./link-utils";
import {
  FORMAT_EXTENSIONS,
  IMAGE_FORMATS,
  canConvert,
  formatForExtension,
  isAnimatedPng,
  isTurnedByExif,
  multiFrameKind,
  type ImageFormat,
  type MultiFrameKind,
} from "./formats";
import {
  buildConvertArgs,
  buildDecodeArgs,
  buildImageInfoArgs,
  type ConvertOptions,
} from "./magick-args";
import { lostMetadata } from "./lost-metadata";
import { keepEmbedsInQuotes } from "./quote-embeds";
import {
  describeMagickError,
  describeMagickSupport,
  isMagickReadError,
  isMissingPixels,
  parseFormatList,
  parseImageInfo,
  type ImageInfo,
  type FormatSupport,
  type MagickStatus,
} from "./magick-support";
import {
  DEFAULT_SETTINGS,
  MODES,
  effectiveActions,
  isAnimatedImageAction,
  isMode,
  normalizeFileNameTemplate,
  normalizeMagickPath,
  ENCODING_SPEEDS,
  isEncodingSpeed,
  parseSettings,
  validateMaxImageSize,
  validateQuality,
  type AVIFicatorSettings,
  type AnimatedImageAction,
  type EncodingSpeed,
  type FormatActions,
  type Mode,
} from "./settings";

const execFileAsync = promisify(execFile);
// Only for a hung ImageMagick: at the Slow speed a large photo takes minutes.
const CONVERSION_TIMEOUT_MS = 600_000;
const MAGICK_CHECK_TIMEOUT_MS = 10_000;
const MAGICK_CHECK_DELAY_MS = 500;
const MOMENT_FORMAT_URL = "https://momentjs.com/docs/#/displaying/format/";
// Obsidian links a new image right after saving it; the wait allows for a
// slow disk.
const LINK_RETRY_COUNT = 20;
const LINK_RETRY_DELAY_MS = 250;
// Obsidian saves a note 2 seconds after an edit; this leaves some time to spare.
const NOTE_SAVE_MS = 3_000;
// By then Obsidian surely has read the links of an edited note.
const NOTE_INDEX_MS = 30_000;
// Obsidian passes a change in a table cell on to the cell's editor a moment later,
// and loses it if the user types in that moment.
const CELL_EDIT_MS = 100;
const CELL_EDIT_ATTEMPTS = 5;
// How long to wait for the next pasted or dropped image, and for all of them.
const INSERT_WINDOW_MS = 10_000;
const INSERT_WINDOW_MAX_MS = 60_000;

// The most that AVIF can hold. Obsidian may show less.
const MAX_AVIF_SIDE = 65_536;

// On Windows, Obsidian can write files at longer paths, but doesn't show the images.
const MAX_WINDOWS_PATH_LENGTH = 259;

const ORIGINAL_KEPT_FOR_LINKS = "The original was kept: it is still linked.";

// AVIF is only renamed, so ImageMagick never reads it.
const CONVERTIBLE_FORMATS = IMAGE_FORMATS.filter(canConvert);

const MODE_LABELS: Record<Mode, string> = {
  convert: "Convert to AVIF",
  rename: "Rename only",
  off: "Off",
};

const ENCODING_SPEED_LABELS: Record<EncodingSpeed, string> = {
  8: "Fast",
  6: "Normal",
  4: "Slow",
};

const ANIMATED_IMAGE_ACTION_LABELS: Record<AnimatedImageAction, string> = {
  ask: "Ask every time",
  rename: "Rename only",
  skip: "Leave as is",
};

// Why an image can't be converted, for the notices.
const OBSTACLE_TEXT = {
  unreadable: "ImageMagick couldn't open it",
  incomplete: "the file is cut off",
  unshowable: "it is too large for Obsidian to show it as AVIF",
};
type ConversionObstacle = MultiFrameKind | keyof typeof OBSTACLE_TEXT;

const FORMAT_ACTION_LABELS: Record<keyof FormatActions, string> = {
  rename: "Rename",
  convert: "Convert",
};

const MULTI_FRAME_TEXT: Record<
  MultiFrameKind,
  { title: string; state: string; loss: string }
> = {
  animated: {
    title: "Animated image",
    state: "is animated",
    loss: "Converting it to AVIF would lose the animation.",
  },
  pages: {
    title: "Multi-page image",
    state: "has several pages",
    loss: "Converting it to AVIF would lose all pages but the first.",
  },
};

interface OutputTarget {
  fileName: string;
  vaultPath: string;
  // Changes the name to a shorter one. Missing if this one is short enough for
  // every disk.
  shorten?: () => Promise<void>;
}

// How to name an image, as set when it was added.
interface Naming {
  template: string;
  replaceSpaces: boolean;
  shortFileNames: boolean;
  date: Date;
  // Whether to rename an animated one.
  animatedImageAction: AnimatedImageAction;
}

// The CodeMirror view in Obsidian's Editor. It has the whole note, even while a
// table cell is edited.
function codeMirrorOf(editor: Editor | undefined): EditorView | undefined {
  return (editor as (Editor & { cm?: EditorView }) | undefined)?.cm;
}

// Obsidian's Editor can't map screen coordinates to text, but CodeMirror can. As
// in its own drop handling, the nearest position is taken, so no selected text
// is replaced.
function moveCursorToDrop(evt: DragEvent, editor: Editor): void {
  const view = codeMirrorOf(editor);
  if (!view) return;
  const offset = view.posAtCoords({ x: evt.clientX, y: evt.clientY }, false);
  editor.setCursor(editor.offsetToPos(offset));
}

// Also in a quote.
function hasOnlyEmbeds(text: string): boolean {
  const lines = text.split("\n").map((line) => line.replace(/^[\s>]+/, "").trimEnd());
  const embeds = lines.filter((line) => line !== "");
  return embeds.length > 0 && embeds.every((line) => /^!\[.*[\])]$/.test(line));
}

// Whether undo would remove the embeds before anything else but images.
function wereAddedLast(start: EditorState, embeds: TextChange[]): boolean {
  let state = start;
  let ranges = embeds.map(({ from, to }) => ({ from, to }));
  for (;;) {
    const steps: Transaction[] = [];
    // Only tells what it would do.
    undo({ state, dispatch: (step) => steps.push(step) });
    const [step] = steps;
    if (!step) return false;
    const { changes } = step;
    let isOnlyEmbeds = true;
    changes.iterChanges((from, to, _fromB, _toB, inserted) => {
      ranges = ranges.filter((range) => range.from < from || range.to > to);
      const removed = state.sliceDoc(from, to);
      if (inserted.length > 0 || !hasOnlyEmbeds(removed)) isOnlyEmbeds = false;
    });
    if (ranges.length === 0) return true;
    if (!isOnlyEmbeds) return false;
    ranges = ranges.map(({ from, to }) => ({ from: changes.mapPos(from), to: changes.mapPos(to) }));
    state = step.state;
  }
}

// Changes embeds so that undo never brings back the link to the deleted original:
// past the undo history. If the user has added nothing after the images, the new
// embeds are a step of their own, and undo removes them first. Otherwise it goes
// on with what was typed last, and the image stays. Each embed is changed as a
// whole, or undoing its insertion would leave the new file name as text. The
// cursor stays where it is even inside an embed, where the user may be typing a
// width. Returns whether there was something to change, and all of it is changed.
async function changeEmbeds(
  view: EditorView,
  findChanges: (content: string) => TextChange[]
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const { state } = view;
    const content = state.doc.toString();
    const changes = findChanges(content);
    if (changes.length === 0) return attempt > 0;
    if (attempt === CELL_EDIT_ATTEMPTS) return false;
    const differences = state.changes(changes.map((change) => differingPart(content, change)));
    const selection = state.selection.map(differences);
    const pastHistory = Transaction.addToHistory.of(false);
    // Obsidian passes the change on to a table cell that is being edited, an editor
    // of its own in this one, and loses the second of two.
    const isCellOpen = view.contentDOM.querySelector(".cm-editor") !== null;
    if (isCellOpen || !wereAddedLast(state, changes)) {
      view.dispatch([state.update({ changes, selection, annotations: pastHistory })]);
      await sleep(CELL_EDIT_MS);
      continue;
    }
    const removal = state.update({
      changes: changes.map(({ from, to }) => ({ from, to })),
      annotations: pastHistory,
    });
    const insertion = removal.state.update({
      changes: changes.map(({ from, insert }) => ({ from: removal.changes.mapPos(from), insert })),
      selection,
      annotations: isolateHistory.of("full"),
    });
    // At once, so that nothing sees the text without the image.
    view.dispatch([removal, insertion]);
    await sleep(CELL_EDIT_MS);
  }
}

// Chromium shows no AVIF with a side over 32,768 pixels, though it shows such PNG
// and JPEG images. The bitmap is tiny to save memory; the image is decoded all
// the same.
async function canShowAvif(avif: ArrayBuffer): Promise<boolean> {
  try {
    const blob = new Blob([avif], { type: "image/avif" });
    (await createImageBitmap(blob, { resizeWidth: 1, resizeHeight: 1 })).close();
    return true;
  } catch (error: unknown) {
    console.warn("The AVIF can't be shown", { error });
    return false;
  }
}

// Obsidian types moment as a namespace, which TypeScript 7 won't call, but at
// runtime it is the moment function.
const momentFromDate = moment as unknown as (date: Date) => {
  format(format: string): string;
};

function fileNameValues(title: string, original: string, date: Date): FileNameValues {
  return {
    title,
    original,
    formatDate: (format) => momentFromDate(date).format(format),
  };
}

// One block per line, so that sentences don't run together.
function descLines(...lines: string[]): DocumentFragment {
  return createFragment((fragment) => {
    for (const line of lines) fragment.createDiv({ text: line });
  });
}

export default class AVIFicatorPlugin extends Plugin {
  settings: AVIFicatorSettings = { ...DEFAULT_SETTINGS };
  private readonly noteQueues = new Map<string, Promise<void>>();
  private readonly reservedOutputPaths = new Set<string>();
  // When each note was last edited in a canvas card, a page preview, or a
  // footnote in the sidebar.
  private readonly lastEditsOutsidePanes = new WeakMap<TFile, number>();

  // Notes with links that Obsidian may not know of yet.
  private readonly recentTexts = new Map<TFile, { text: string; time: number }>();

  private readonly insertWindow = new InsertWindow(INSERT_WINDOW_MS, INSERT_WINDOW_MAX_MS);
  private statusBarItem: HTMLElement | null = null;

  // One operation per note at a time, so that images dropped together don't
  // overwrite each other's link changes.
  private queueNoteOperation<T>(notePath: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.noteQueues.get(notePath) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.noteQueues.set(notePath, settled);
    void settled.then(() => {
      if (this.noteQueues.get(notePath) === settled) {
        this.noteQueues.delete(notePath);
      }
    });
    return run;
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addSettingTab(new AVIFicatorSettingTab(this.app, this));

    this.statusBarItem = this.addStatusBarItem();
    this.statusBarItem.addClass("mod-clickable");
    this.statusBarItem.setAttribute("aria-label", "AVIFicator mode");
    this.statusBarItem.setAttribute("data-tooltip-position", "top");
    this.registerDomEvent(this.statusBarItem, "click", (evt) => this.showModeMenu(evt));
    this.updateStatusBar();

    // The status bar can be hidden, so commands can switch modes too.
    for (const mode of MODES) {
      this.addCommand({
        id: `switch-mode-${mode}`,
        name: `Switch mode: ${MODE_LABELS[mode]}`,
        callback: async () => {
          await this.setMode(mode);
          new Notice(`AVIFicator mode: ${MODE_LABELS[mode]}`);
        },
      });
    }

    this.registerEditorExtension(keepEmbedsInQuotes);

    this.registerEvent(
      this.app.workspace.on("editor-paste", (evt, _editor, info) => {
        // Another plugin has already handled this paste.
        if (evt.defaultPrevented) return;
        // No preventDefault(): Obsidian still pastes the files itself.
        const fileCount = evt.clipboardData ? pasteFileCount(evt.clipboardData) : 1;
        if (info.file && fileCount > 0) {
          this.insertWindow.open(info.file.path, fileCount, Date.now());
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("quick-preview", (note, text) => this.handleEditedNote(note, text))
    );
    this.registerEvent(
      this.app.workspace.on("editor-drop", (evt, editor, info) =>
        this.handleEditorDrop(evt, editor, info)
      )
    );

    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          void this.handleCreatedFile(file).catch((error: unknown) => {
            console.error("AVIF create handler failed", {
              error,
              filePath: file.path,
            });
          });
        })
      );
    });
  }

  async setMode(mode: Mode): Promise<void> {
    this.settings.mode = mode;
    this.updateStatusBar();
    await this.saveSettings();
  }

  private showModeMenu(evt: MouseEvent): void {
    const menu = new Menu();
    for (const mode of MODES) {
      menu.addItem((item) =>
        item
          .setTitle(MODE_LABELS[mode])
          .setChecked(this.settings.mode === mode)
          .onClick(() => this.setMode(mode))
      );
    }
    menu.showAtMouseEvent(evt);
  }

  updateStatusBar(): void {
    this.statusBarItem?.setText(`AVIF: ${this.settings.mode}`);
    this.statusBarItem?.toggle(this.settings.showStatusBar);
  }

  private async handleCreatedFile(file: TAbstractFile): Promise<void> {
    if (!(file instanceof TFile)) return;
    // The plugin's own AVIF output, which it would otherwise rename.
    if (this.reservedOutputPaths.has(file.path)) return;
    // Every new image, even one left alone, takes the place of a pasted or
    // dropped file; other files, such as synced notes, don't.
    if (!formatForExtension(file.extension)) return;
    const notePath = this.insertWindow.take(Date.now());
    // Read now, so changes don't affect queued images. While a new size is
    // typed, for example, it is 1 for a moment.
    const plan = this.planImage(file.extension);
    const options: ConvertOptions = { ...this.settings };
    const { fileNameTemplate: template, replaceSpaces, shortFileNames, animatedImageAction } =
      this.settings;
    const naming = {
      template, replaceSpaces, shortFileNames, date: new Date(), animatedImageAction,
    };
    if (!notePath || !plan) return;
    const sourceNote = this.app.vault.getFileByPath(notePath);
    if (!sourceNote || sourceNote.extension !== "md") return;

    const { format, actions } = plan;
    await this.queueNoteOperation(sourceNote.path, () =>
      actions.convert
        ? this.convertLinkedImage(file, sourceNote, format, actions.rename, options, naming)
        : this.renameLinkedImage(file, sourceNote, naming)
    );
  }

  private planImage(
    extension: string
  ): { format: ImageFormat; actions: FormatActions } | null {
    const format = formatForExtension(extension);
    if (!format) return null;
    const actions = effectiveActions(this.settings.mode, this.settings.formats[format]);
    return actions.rename || actions.convert ? { format, actions } : null;
  }

  // On Linux with Wayland, Obsidian may insert the file:/// addresses of
  // dragged files as text instead of copying them. Only then does the plugin
  // copy them itself.
  private handleEditorDrop(
    evt: DragEvent,
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo
  ): void {
    const dataTransfer = evt.dataTransfer;
    const note = info.file;
    // Another plugin has handled this drop, so Obsidian adds no files.
    if (evt.defaultPrevented || !dataTransfer || !note) return;

    const filePaths = this.droppedImagesToCopy(evt, dataTransfer);
    if (filePaths) {
      evt.preventDefault();
      moveCursorToDrop(evt, editor);
      void this.importDroppedImages(filePaths, editor, info, note);
      return;
    }
    const fileCount = dropFileCount(dataTransfer);
    if (fileCount > 0) {
      this.insertWindow.open(note.path, fileCount, Date.now());
    }
  }

  // The images to copy into the vault, or null if Obsidian should handle the
  // drop itself.
  private droppedImagesToCopy(evt: DragEvent, dataTransfer: DataTransfer): string[] | null {
    if (
      !this.settings.importDroppedFileLinks ||
      this.settings.mode === "off" ||
      // With this key held, Obsidian links to files instead of copying them.
      (Platform.isMacOS ? evt.altKey : evt.ctrlKey)
    ) {
      return null;
    }

    const uriList = dataTransfer.getData("text/uri-list");
    if (!dropInsertsAddresses(uriList, dataTransfer.getData("text/plain"))) return null;
    // Unchecked formats are copied too, as Obsidian would, and left alone.
    const filePaths = parseFileUriList(uriList);
    return filePaths?.every((filePath) => formatForExtension(extname(filePath).slice(1)))
      ? filePaths
      : null;
  }

  private async importDroppedImages(
    filePaths: string[],
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo,
    note: TFile
  ): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;

    for (const [index, filePath] of filePaths.entries()) {
      try {
        const file = await this.importDroppedImage(adapter, filePath, info, note);
        // Copying takes a moment, and the editor may show another note by now.
        if (!file || info.file !== note) {
          new Notice(
            `${note.basename} is no longer open, so the dropped images weren't added to it`
          );
          return;
        }
        const link = this.app.fileManager.generateMarkdownLink(file, note.path);
        // Obsidian puts a blank line between dropped files.
        const separator = index < filePaths.length - 1 ? "\n\n" : "";
        editor.replaceSelection(`!${link}${separator}`);
      } catch (error: unknown) {
        console.error("Could not copy the dropped image", { error, filePath });
        new Notice(`Could not copy ${basename(filePath)} into the vault`);
      }
    }
  }

  // An image already in the vault is only linked, as Obsidian does. A copy
  // made after the editor switched notes is removed, so none is left unlinked.
  private async importDroppedImage(
    adapter: FileSystemAdapter,
    filePath: string,
    info: MarkdownView | MarkdownFileInfo,
    note: TFile
  ): Promise<TFile | null> {
    const vaultPath = vaultRelativePath(adapter.getBasePath(), filePath);
    // Vault paths have the same Unicode form and spaces as Obsidian gives them.
    const existing =
      vaultPath === null ? null : this.app.vault.getAbstractFileByPath(normalizePath(vaultPath));
    if (existing instanceof TFile) return existing;

    const data = await readFile(filePath);
    const attachmentPath = await this.app.fileManager.getAvailablePathForAttachment(
      basename(filePath),
      note.path
    );
    if (info.file !== note) return null;
    // Reading a large file may take a while, so the wait starts only now.
    this.insertWindow.open(note.path, 1, Date.now());
    const copy = await this.app.vault.createBinary(attachmentPath, new Uint8Array(data).buffer);
    if (info.file === note) return copy;
    // Nothing links to this fresh copy, so it isn't trashed. The dragged file
    // itself stays where it was.
    await this.app.vault.delete(copy);
    return null;
  }

  private async convertLinkedImage(
    file: TFile,
    sourceNote: TFile,
    format: ImageFormat,
    rename: boolean,
    options: ConvertOptions,
    naming: Naming
  ): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("AVIF conversion requires a desktop file-system vault");
      return;
    }

    let outputTarget: OutputTarget | null = null;
    let outputFile: TFile | null = null;
    let linkUpdated = false;

    try {
      if (!(await this.waitForImageLinks(sourceNote, file))) return;
      if (this.isLinkedFromOtherNotes(file, sourceNote)) return;

      const maxSide = options.limitImageSize ? options.maxImageSize : Infinity;
      const obstacle = await this.findConversionObstacle(adapter, file, format, maxSide);
      if (obstacle) {
        await this.handleUnconvertibleImage(file, sourceNote, obstacle, rename, naming);
        return;
      }

      outputTarget = await this.reserveOutputTarget(
        file,
        sourceNote,
        "avif",
        rename ? naming : null
      );
      const originalPath = file.path;
      const originalStat = { ...file.stat };
      const { isTurned, metadata } = await this.readForConversion(file, options);
      outputFile = await this.createAvif(
        adapter.getFullPath(file.path),
        outputTarget,
        options,
        isTurned,
        metadata
      );
      if (!outputFile) {
        await this.handleUnconvertibleImage(file, sourceNote, "unshowable", rename, naming);
        return;
      }

      // Slow encoding leaves time to edit or move the image. The AVIF would
      // then be outdated, or in the old folder.
      if (await this.hasChanged(file, originalPath, originalStat)) {
        await this.removeGeneratedOutput(outputFile, sourceNote);
        new Notice(`Left as is: ${file.name} was changed or moved during conversion`);
        return;
      }

      linkUpdated = await this.replaceImageLinks(
        sourceNote,
        file,
        originalPath,
        outputFile
      );
      if (!linkUpdated) {
        await this.removeGeneratedOutput(outputFile, sourceNote);
        new Notice("AVIF link was not updated; the original image was preserved");
        return;
      }

      // If it changes while the note is updated, both versions are kept.
      if (await this.hasChanged(file, originalPath, originalStat)) {
        new Notice("The image changed during conversion; the original was left untouched");
        return;
      }
      if (await this.isOriginalStillLinked(file, sourceNote)) {
        new Notice(`Converted: ${outputTarget.fileName}. ${ORIGINAL_KEPT_FOR_LINKS}`);
        return;
      }
      // The original is the file Obsidian made for this paste or drop, so it
      // isn't kept in trash.
      await this.app.vault.delete(file);
      new Notice(`Converted: ${outputTarget.fileName}`);
    } catch (error: unknown) {
      if (outputFile && !linkUpdated) {
        await this.removeGeneratedOutput(outputFile, sourceNote);
      }

      console.error("AVIF conversion failed", {
        error,
        imagePath: file.path,
        notePath: sourceNote.path,
      });
      new Notice(
        linkUpdated
          ? "AVIF was created, but the original image could not be removed"
          : "AVIF conversion failed; the original image was preserved"
      );
    } finally {
      if (outputTarget) {
        this.reservedOutputPaths.delete(outputTarget.vaultPath);
      }
    }
  }

  // Apart from the conversion, which would keep the whole image in memory.
  private async readForConversion(
    file: TFile,
    { stripMetadata }: ConvertOptions
  ): Promise<{ isTurned: boolean; metadata: Uint8Array | null }> {
    const bytes = new Uint8Array(await this.app.vault.readBinary(file));
    return {
      isTurned: isTurnedByExif(bytes),
      metadata: stripMetadata ? null : lostMetadata(bytes),
    };
  }

  // Added through the vault, the AVIF is reported while its name is still
  // reserved, and never overwrites a file that took the name meanwhile. Returns
  // null if Obsidian can't show the AVIF.
  private async createAvif(
    inputPath: string,
    target: OutputTarget,
    options: ConvertOptions,
    autoOrient = true,
    metadata: Uint8Array | null = null
  ): Promise<TFile | null> {
    const encode = (added: Uint8Array | null): Promise<Uint8Array> =>
      this.runConversion(buildConvertArgs(inputPath, options, autoOrient, added !== null), added);
    let output: Uint8Array;
    try {
      output = await encode(metadata);
    } catch (error: unknown) {
      // The metadata may be the reason, but not if ImageMagick was stopped for
      // taking too long.
      if (!metadata || (error as { killed?: boolean }).killed) throw error;
      console.warn("Converting again without some of the metadata", { error, inputPath });
      output = await encode(null);
    }
    const avif = new Uint8Array(output).buffer;
    if (!(await canShowAvif(avif))) return null;
    return await this.createOutput(target, avif);
  }

  private async runConversion(args: string[], input: Uint8Array | null): Promise<Uint8Array> {
    const running = execFileAsync(this.settings.magickPath, args, {
      encoding: "buffer",
      // The whole AVIF is kept in memory for the vault anyway.
      maxBuffer: Infinity,
      timeout: CONVERSION_TIMEOUT_MS,
      windowsHide: true,
    });
    if (input) {
      // If ImageMagick ends without reading all of it, its own error says why.
      running.child.stdin?.on("error", () => undefined);
      running.child.stdin?.end(input);
    }
    return (await running).stdout;
  }

  private async createOutput(
    target: OutputTarget,
    data: ArrayBuffer,
    options?: DataWriteOptions
  ): Promise<TFile> {
    let file: TFile;
    try {
      file = await this.app.vault.createBinary(target.vaultPath, data, options);
    } catch (error: unknown) {
      // Each system has its own error for a name too long for the disk. If the
      // file is there, the reason is another one, such as a full disk.
      if (!target.shorten || (await this.app.vault.adapter.exists(target.vaultPath))) throw error;
      console.warn("Trying a shorter file name", { error, vaultPath: target.vaultPath });
      await target.shorten();
      return await this.createOutput(target, data, options);
    }
    // Obsidian returns null, despite its types, if the file is gone again.
    if (!file) throw new Error("The new file is missing");
    return file;
  }

  // AVIF shows only the first frame, so animated and multi-page images aren't
  // converted, nor are ones that are cut off or that ImageMagick can't open.
  private async findConversionObstacle(
    adapter: FileSystemAdapter,
    file: TFile,
    format: ImageFormat,
    maxSide: number
  ): Promise<ConversionObstacle | null> {
    let info: ImageInfo;
    try {
      const { stdout } = await execFileAsync(
        this.settings.magickPath,
        buildImageInfoArgs(adapter.getFullPath(file.path)),
        // Some formats are read in full even with -ping, so this may take as
        // long as the conversion.
        { timeout: CONVERSION_TIMEOUT_MS, windowsHide: true }
      );
      info = parseImageInfo(stdout);
    } catch (error: unknown) {
      // If ImageMagick is missing or doesn't run, the conversion fails as a
      // whole and the original is kept.
      if (!isMagickReadError(error)) throw error;
      console.warn("ImageMagick could not open the image", { error, imagePath: file.path });
      return "unreadable";
    }

    const kind = multiFrameKind(format, info.frameCount);
    if (kind) return kind;
    if (Math.min(info.longSide, maxSide) > MAX_AVIF_SIDE) return "unshowable";

    const bytes = new Uint8Array(await this.app.vault.readBinary(file));
    // ImageMagick counts only the first frame of an animated PNG.
    if (isAnimatedPng(bytes)) return "animated";
    if (!isJpegWithoutEnd(bytes)) return null;
    // ImageMagick converts a cut JPEG all the same, with the rest blank, and only
    // warns; it refuses other cut files.
    const { stderr } = await execFileAsync(
      this.settings.magickPath,
      buildDecodeArgs(adapter.getFullPath(file.path)),
      { timeout: CONVERSION_TIMEOUT_MS, windowsHide: true }
    );
    return isMissingPixels(stderr) ? "incomplete" : null;
  }

  private async handleUnconvertibleImage(
    file: TFile,
    sourceNote: TFile,
    obstacle: ConversionObstacle,
    rename: boolean,
    naming: Naming
  ): Promise<void> {
    if (obstacle !== "animated" && obstacle !== "pages") {
      new Notice(
        `${rename ? "Renaming only" : "Left as is"}: can't convert ${file.name}: ${OBSTACLE_TEXT[obstacle]}`
      );
      if (rename) await this.renameLinkedImage(file, sourceNote, naming);
      return;
    }
    if (!rename) {
      new Notice(`Left as is: ${file.name} ${MULTI_FRAME_TEXT[obstacle].state}`);
      return;
    }

    let action = naming.animatedImageAction;
    if (action === "ask") {
      action = await askMultiFrameAction(this.app, file.name, obstacle);
    } else if (action === "skip") {
      new Notice(`Left as is: ${file.name} ${MULTI_FRAME_TEXT[obstacle].state}`);
    }

    if (action === "rename") {
      await this.renameLinkedImage(file, sourceNote, naming);
    }
  }

  // Copying instead of renaming keeps the original name taken until the links
  // are updated, so another image can't reuse it.
  private async renameLinkedImage(
    file: TFile,
    sourceNote: TFile,
    naming: Naming
  ): Promise<void> {
    const originalPath = file.path;
    let outputTarget: OutputTarget | null = null;
    let outputFile: TFile | null = null;
    let linkUpdated = false;

    try {
      if (!(await this.waitForImageLinks(sourceNote, file))) return;
      if (this.isLinkedFromOtherNotes(file, sourceNote)) return;

      outputTarget = await this.reserveOutputTarget(
        file,
        sourceNote,
        file.extension.toLowerCase(),
        naming
      );
      // The template gives the name the image already has, or one that
      // differs only in case, which links ignore.
      if (outputTarget.vaultPath.toLowerCase() === originalPath.toLowerCase()) return;
      const originalStat = { ...file.stat };
      const data = await this.app.vault.readBinary(file);
      outputFile = await this.createOutput(outputTarget, data, {
        ctime: originalStat.ctime,
        mtime: originalStat.mtime,
      });

      // Edited or moved meanwhile: the copy would be outdated, or in the old
      // folder.
      if (await this.hasChanged(file, originalPath, originalStat)) {
        await this.removeGeneratedOutput(outputFile, sourceNote);
        new Notice(`Left as is: ${file.name} was changed or moved during renaming`);
        return;
      }

      linkUpdated = await this.replaceImageLinks(
        sourceNote,
        file,
        originalPath,
        outputFile
      );
      if (!linkUpdated) {
        throw new Error(`Link to ${originalPath} was not updated`);
      }

      // If it changes while the note is updated, both versions are kept.
      if (await this.hasChanged(file, originalPath, originalStat)) {
        new Notice("The image changed during renaming; the original was left untouched");
        return;
      }
      if (await this.isOriginalStillLinked(file, sourceNote)) {
        new Notice(`Renamed: ${outputTarget.fileName}. ${ORIGINAL_KEPT_FOR_LINKS}`);
        return;
      }

      // The same image is now in the vault under the new name, so the
      // original isn't kept in trash.
      await this.app.vault.delete(file);
      new Notice(`Renamed: ${outputTarget.fileName}`);
    } catch (error: unknown) {
      if (outputFile && !linkUpdated) {
        await this.removeGeneratedOutput(outputFile, sourceNote);
      }

      console.error("Image rename failed", {
        error,
        imagePath: originalPath,
        notePath: sourceNote.path,
      });
      new Notice(
        linkUpdated
          ? "The renamed image was created, but the original could not be removed"
          : "Image rename failed; the original name was kept"
      );
    } finally {
      if (outputTarget) {
        this.reservedOutputPaths.delete(outputTarget.vaultPath);
      }
    }
  }

  // For a new file next to this one.
  private maxNameLength(file: TFile): number {
    const { adapter } = this.app.vault;
    if (!Platform.isWin || !(adapter instanceof FileSystemAdapter)) return Infinity;
    const folderLength = adapter.getFullPath(file.path).length - file.name.length;
    return MAX_WINDOWS_PATH_LENGTH - folderLength;
  }

  // Without naming, the output keeps the image's own name.
  private async reserveOutputTarget(
    file: TFile,
    sourceNote: TFile,
    extension: string,
    naming: Naming | null
  ): Promise<OutputTarget> {
    const folderPath = file.path.substring(0, file.path.lastIndexOf("/") + 1);

    for (let attempt = 0; ; attempt += 1) {
      const stem = naming
        ? buildFileStem(
            naming.template,
            fileNameValues(sourceNote.basename, file.basename, naming.date),
            {
              attempt,
              replaceSpaces: naming.replaceSpaces,
              isShort: naming.shortFileNames,
              maxLength: this.maxNameLength(file),
            }
          )
        : keepFileStem(file.basename, attempt);
      // As the vault saves it: no-break spaces as spaces, letters composed.
      const fileName = normalizePath(`${stem}.${extension}`);
      const vaultPath = folderPath + fileName;
      // An image may keep its own name, or change only its case, which file
      // systems that ignore case report as taken.
      const isOwnPath = vaultPath.toLowerCase() === file.path.toLowerCase();
      // A link by name alone, as Obsidian writes it, must find only the new
      // image, so the name is checked in every folder, ignoring case.
      const isFree =
        isOwnPath ||
        (!this.app.metadataCache.getFirstLinkpathDest(fileName, "") &&
          !(await this.app.vault.adapter.exists(vaultPath)));

      // Other images may be getting names at the same time, in any folder.
      if (isFree && !isFileNameTaken(fileName, [...this.reservedOutputPaths])) {
        this.reservedOutputPaths.add(vaultPath);
        const target: OutputTarget = { fileName, vaultPath };
        if (naming && !naming.shortFileNames && !isShortFileName(fileName)) {
          target.shorten = async () => {
            const shorter = { ...naming, shortFileNames: true };
            const next = await this.reserveOutputTarget(file, sourceNote, extension, shorter);
            this.reservedOutputPaths.delete(vaultPath);
            Object.assign(target, next, { shorten: undefined });
          };
        }
        return target;
      }
    }
  }

  private async waitForImageLinks(
    note: TFile,
    image: TFile
  ): Promise<boolean> {
    for (let attempt = 0; attempt < LINK_RETRY_COUNT; attempt += 1) {
      await this.saveOpenNote(note);
      const content = await this.app.vault.read(note);
      if (this.isEmbedded(image, content, note)) return true;

      if (attempt < LINK_RETRY_COUNT - 1) {
        await sleep(LINK_RETRY_DELAY_MS);
      }
    }
    // Not a notice: such an image may have come with sync, not the paste.
    console.debug("No link to the new image in the note; left as is", {
      imagePath: image.path,
      notePath: note.path,
    });
    return false;
  }

  private isEmbedded(image: TFile, content: string, note: TFile): boolean {
    return findImageEmbedTargets(content, this.linksTo(image, note)).size > 0;
  }

  // A freshly added image is linked only from its note. If other notes link
  // to it, it came some other way, such as with sync, and deleting it would
  // break their links.
  private isLinkedFromOtherNotes(image: TFile, note: TFile): boolean {
    const { resolvedLinks } = this.app.metadataCache;
    const linkingNote =
      Object.keys(resolvedLinks).find(
        (notePath) =>
          notePath !== note.path && (resolvedLinks[notePath]?.[image.path] ?? 0) > 0
      ) ?? this.findRecentNoteLinkingTo(image, note);
    if (!linkingNote) return false;
    console.debug("Other notes link to the image; the original is kept", {
      imagePath: image.path,
      notePath: note.path,
      linkingNote,
    });
    return true;
  }

  private forgetOldTexts(): void {
    for (const [note, { time }] of this.recentTexts) {
      if (Date.now() - time > NOTE_INDEX_MS) this.recentTexts.delete(note);
    }
  }

  private findRecentNoteLinkingTo(image: TFile, note: TFile): string | undefined {
    this.forgetOldTexts();
    for (const [other, { text }] of this.recentTexts) {
      // The note may have been deleted since.
      if (other === note || this.app.vault.getFileByPath(other.path) !== other) continue;
      if (findLinkTargets(text, this.linksTo(image, other)).size > 0) return other.path;
    }
    return undefined;
  }

  // External edits may not have reached the TFile cache yet, so the file on
  // disk is checked.
  private async hasChanged(
    file: TFile,
    originalPath: string,
    originalStat: FileStats
  ): Promise<boolean> {
    const currentStat = await this.app.vault.adapter.stat(originalPath);
    return (
      file.path !== originalPath ||
      currentStat?.ctime !== originalStat.ctime ||
      currentStat?.mtime !== originalStat.mtime ||
      currentStat?.size !== originalStat.size
    );
  }

  // Only embeds are replaced, so the note may still link to the original
  // otherwise, such as in its properties.
  private async isOriginalStillLinked(original: TFile, note: TFile): Promise<boolean> {
    const content = await this.app.vault.read(note);
    return (
      findLinkTargets(content, this.linksTo(original, note)).size > 0 ||
      this.isLinkedFromOtherNotes(original, note)
    );
  }

  // The original still exists, so every link can be resolved to the same file,
  // including links added while the output was being created. Where the note is
  // open, the links are changed in the editor: a changed file could be undone,
  // would close the table cell the user types in, and the editor of a canvas card
  // or a page preview ignores such changes while it has unsaved text, and then
  // writes its own text over them.
  private async replaceImageLinks(
    note: TFile,
    originalFile: TFile,
    originalPath: string,
    outputFile: TFile
  ): Promise<boolean> {
    const findChanges = (content: string): TextChange[] => {
      // Moved after the check: the link would point to the new folder.
      if (originalFile.path !== originalPath) return [];
      const changes = imageEmbedChanges(
        content,
        outputFile.name,
        this.linksTo(originalFile, note)
      );
      // The original is about to be deleted, so the link has to work.
      return this.isEmbedded(outputFile, applyChanges(content, changes), note) ? changes : [];
    };
    await this.waitForUnsavedText(note);
    const { view, pane } = this.findNoteEditor(note);
    let isReplaced = view !== undefined && (await changeEmbeds(view, findChanges));
    // The caller then sees in the file whether the original may be deleted.
    if (isReplaced && pane) {
      await pane.save().catch((error: unknown) => {
        console.error("Could not save the note", { error, notePath: note.path });
      });
      // If the user has opened another note just then, the change is lost.
      isReplaced = await this.isInNote(outputFile, note);
    }
    if (!isReplaced) {
      await this.saveOpenNote(note);
      await this.app.vault.process(note, (content) => {
        const changes = findChanges(content);
        isReplaced = changes.length > 0;
        return applyChanges(content, changes);
      });
    }
    // Obsidian saves the text of a canvas card or a page preview itself.
    if (view && !pane) await sleep(NOTE_SAVE_MS);
    return isReplaced || (await this.isInNote(outputFile, note));
  }

  // Obsidian reports every edit, but not where it is made.
  private handleEditedNote(note: TFile, text: string): void {
    this.forgetOldTexts();
    this.recentTexts.set(note, { text, time: Date.now() });
    if (this.app.workspace.activeEditor instanceof MarkdownView) return;
    this.lastEditsOutsidePanes.set(note, Date.now());
  }

  // Obsidian saves the text of a footnote in the sidebar, and in some versions
  // of a canvas card, up to 2 seconds after the user has left it. A link changed
  // in the file before that would be lost. A card in use can be changed itself.
  private async waitForUnsavedText(note: TFile): Promise<void> {
    while (!this.isEditedInCard(note)) {
      const lastEdit = this.lastEditsOutsidePanes.get(note);
      if (lastEdit === undefined) return;
      await sleep(Math.max(0, lastEdit + NOTE_SAVE_MS - Date.now()));
      if (this.lastEditsOutsidePanes.get(note) === lastEdit) {
        this.lastEditsOutsidePanes.delete(note);
      }
    }
  }

  // Or in a page preview.
  private isEditedInCard(note: TFile): boolean {
    const { activeEditor } = this.app.workspace;
    return activeEditor?.file === note && !(activeEditor instanceof MarkdownView);
  }

  // The editor in use or, if the user has gone on to another note, the one of a
  // pane. Without a pane, it is the editor of a canvas card or a page preview.
  private findNoteEditor(note: TFile): { view?: EditorView; pane?: MarkdownView } {
    const { activeEditor } = this.app.workspace;
    if (this.isEditedInCard(note)) return { view: codeMirrorOf(activeEditor?.editor) };
    const panes = this.app.workspace.getLeavesOfType("markdown").map((leaf) => leaf.view);
    for (const pane of [activeEditor, ...panes]) {
      // The reading view has an editor too, but doesn't use it.
      if (!(pane instanceof MarkdownView) || pane.file !== note || pane.getMode() !== "source") {
        continue;
      }
      const view = codeMirrorOf(pane.editor);
      if (view) return { view, pane };
    }
    return {};
  }

  // Obsidian saves a note up to 2 seconds after an edit. Saving now puts a
  // fresh link on disk and spares Obsidian merging unsaved typing with the
  // plugin's change, which it reports with a notice. If the note is being edited,
  // other panes with it follow a little behind. Obsidian would merge what they
  // save with the newer text, and double some of it.
  private async saveOpenNote(note: TFile): Promise<void> {
    const { activeEditor } = this.app.workspace;
    const isEdited = activeEditor?.file === note;
    for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(view instanceof MarkdownView) || view.file !== note) continue;
      if (!isEdited || view === activeEditor) await view.save();
    }
  }

  // Tells the targets in the note that lead to the file. They come decoded as
  // Obsidian reads them, and it resolves "./", "../", and "/" from the note.
  private linksTo(file: TFile, note: TFile): (target: string) => boolean {
    return (target) => {
      const linkPath = getLinkpath(target).replace(/\\/g, "/");
      return this.app.metadataCache.getFirstLinkpathDest(linkPath, note.path) === file;
    };
  }

  // Also if only some of the links could be changed, or the note isn't saved yet.
  private async isInNote(outputFile: TFile, note: TFile): Promise<boolean> {
    const edited = this.findNoteEditor(note).view?.state.doc.toString() ?? "";
    const saved = await this.app.vault.read(note).catch(() => "");
    return [edited, saved].some((text) => this.isEmbedded(outputFile, text, note));
  }

  // The plugin has just made this file, so it isn't kept in trash. Never throws,
  // so that a failed cleanup doesn't hide why it was needed.
  private async removeGeneratedOutput(outputFile: TFile, note: TFile): Promise<void> {
    try {
      if (await this.isInNote(outputFile, note)) return;
      await this.app.vault.delete(outputFile);
    } catch (cleanupError: unknown) {
      console.error("Failed to remove generated image output", {
        cleanupError,
        outputPath: outputFile.path,
      });
    }
  }

  async loadSettings(): Promise<void> {
    const data: unknown = await this.loadData();
    this.settings = parseSettings(data);
    // Obsidian returns null if there is no file yet, and undefined if it can't
    // be read. With the default settings, images would be converted even if the
    // user has turned that off.
    const isUnreadable = data === undefined && (await this.hasSettingsFile());
    if (!isUnreadable) return;
    this.settings.mode = "off";
    new Notice(
      "AVIFicator is off: its settings file is damaged. Choose the settings again.",
      0
    );
  }

  private async hasSettingsFile(): Promise<boolean> {
    const { dir } = this.manifest;
    return dir !== undefined && (await this.app.vault.adapter.exists(`${dir}/data.json`));
  }

  // They came with sync from another device.
  async onExternalSettingsChange(): Promise<void> {
    const data: unknown = await this.loadData();
    // The file can't be read, for example because of a merge conflict in it.
    if (!data) return;
    this.settings = parseSettings(data);
    this.updateStatusBar();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}

class MultiFrameImageModal extends Modal {
  private readonly fileName: string;
  private readonly kind: MultiFrameKind;
  private readonly onChoose: (action: "rename" | "skip") => void;
  // Closing the window without choosing leaves the image as is.
  private action: "rename" | "skip" = "skip";

  constructor(
    app: App,
    fileName: string,
    kind: MultiFrameKind,
    onChoose: (action: "rename" | "skip") => void
  ) {
    super(app);
    this.fileName = fileName;
    this.kind = kind;
    this.onChoose = onChoose;
  }

  onOpen(): void {
    const text = MULTI_FRAME_TEXT[this.kind];
    this.setTitle(text.title);
    this.contentEl.createEl("p", {
      text: `"${this.fileName}" ${text.state}. ${text.loss}`,
    });
    new Setting(this.contentEl)
      .addButton((button) =>
        button
          .setButtonText("Rename only")
          .setCta()
          .onClick(() => {
            this.action = "rename";
            this.close();
          })
      )
      .addButton((button) =>
        button.setButtonText("Leave as is").onClick(() => this.close())
      );
  }

  onClose(): void {
    this.contentEl.empty();
    this.onChoose(this.action);
  }
}

function askMultiFrameAction(
  app: App,
  fileName: string,
  kind: MultiFrameKind
): Promise<"rename" | "skip"> {
  return new Promise((resolve) => {
    new MultiFrameImageModal(app, fileName, kind, resolve).open();
  });
}

// Shows template variables while the user types "{" in the template field.
class TemplateVariableSuggest extends AbstractInputSuggest<TemplateSuggestion> {
  private readonly templateInputEl: HTMLInputElement;

  constructor(app: App, templateInputEl: HTMLInputElement) {
    super(app, templateInputEl);
    this.templateInputEl = templateInputEl;
  }

  protected getSuggestions(): TemplateSuggestion[] {
    const partial = findPartialVariable(this.templateInputEl.value, this.cursor());
    if (!partial) return [];

    const now = new Date();
    return filterTemplateSuggestions(
      templateSuggestions((format) => momentFromDate(now).format(format)),
      partial.query
    );
  }

  renderSuggestion(suggestion: TemplateSuggestion, el: HTMLElement): void {
    el.addClass("mod-complex");
    const contentEl = el.createDiv({ cls: "suggestion-content" });
    contentEl.createDiv({ cls: "suggestion-title", text: suggestion.variable });
    contentEl.createDiv({ cls: "suggestion-note", text: suggestion.description });
  }

  selectSuggestion(suggestion: TemplateSuggestion): void {
    const cursor = this.cursor();
    const partial = findPartialVariable(this.templateInputEl.value, cursor);
    if (!partial) return;

    const result = insertVariable(
      this.templateInputEl.value,
      partial,
      cursor,
      suggestion.variable
    );
    this.setValue(result.value);
    this.templateInputEl.setSelectionRange(result.cursor, result.cursor);
    // The text component saves the setting on input events.
    this.templateInputEl.dispatchEvent(new Event("input"));
    this.close();
  }

  private cursor(): number {
    return this.templateInputEl.selectionStart ?? this.templateInputEl.value.length;
  }
}

class AVIFicatorSettingTab extends PluginSettingTab {
  plugin: AVIFicatorPlugin;
  private magickCheckId = 0;
  // ImageMagick is checked when the tab opens and when the path changes, not
  // each time the tab is redrawn.
  private magickCheck: {
    path: string;
    result: ReturnType<typeof checkMagick>;
  } | null = null;
  private checkMagickLater: Debouncer<[], void> | null = null;

  constructor(app: App, plugin: AVIFicatorPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private toggleFor(
    key:
      | "showStatusBar"
      | "importDroppedFileLinks"
      | "replaceSpaces"
      | "shortFileNames"
      | "stripMetadata"
      | "limitImageSize",
    onSaved?: () => void
  ) {
    return (toggle: ToggleComponent) =>
      toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = value;
        await this.plugin.saveSettings();
        onSaved?.();
      });
  }

  display(): void {
    const { containerEl } = this;

    // A check left over from before a redraw would make the new one's result
    // look outdated, leaving the status at "Checking ImageMagick...".
    this.checkMagickLater?.cancel();
    containerEl.empty();

    new Setting(containerEl)
      .setName("Mode")
      .setDesc("What to do with images you add to notes.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(MODE_LABELS)
          .setValue(this.plugin.settings.mode)
          .onChange(async (value) => {
            if (isMode(value)) {
              await this.plugin.setMode(value);
              // The format table dims the columns this mode ignores.
              this.update();
            }
          })
      );

    new Setting(containerEl)
      .setName("Show mode in status bar")
      .addToggle(this.toggleFor("showStatusBar", () => this.plugin.updateStatusBar()));

    new Setting(containerEl)
      .setName("Copy dragged images (file:/// links)")
      .setDesc(
        descLines(
          "Dragging an image from a file manager sometimes inserts a file:/// link instead of the image.",
          "With this on, the image is copied into the vault."
        )
      )
      .addToggle(this.toggleFor("importDroppedFileLinks"));

    new Setting(containerEl).setName("File names").setHeading();

    const templateSetting = new Setting(containerEl)
      .setName("File name template")
      .setClass("avificator-template-setting")
      .setDesc(
        createFragment((fragment) => {
          fragment.append(
            descLines(
              "{title} — note title",
              "{original} — original file name",
              "{date:FORMAT} — date and time, e.g. {date:YYYY-MM-DD}",
              "{counter} — 000, or 001, 002… if the name is taken",
              "Type { to pick a variable."
            )
          );
          fragment.createDiv({
            cls: "avificator-desc-group",
            text: "Date: YYYY year, MM month, DD day",
          });
          fragment.createDiv({
            text: "Time: HH hours, mm minutes, ss seconds, SSS milliseconds",
          });
          fragment
            .createDiv()
            .createEl("a", { text: "More date formats", href: MOMENT_FORMAT_URL });
        })
      );
    const templatePreviewEl = templateSetting.descEl.createDiv({
      cls: ["avificator-desc-group", "mod-success"],
    });
    const updateTemplatePreview = () => {
      const stem = buildFileStem(
        this.plugin.settings.fileNameTemplate,
        fileNameValues("My note", "IMG_1234", new Date()),
        {
          attempt: 0,
          replaceSpaces: this.plugin.settings.replaceSpaces,
          isShort: this.plugin.settings.shortFileNames,
        }
      );
      templatePreviewEl.setText(`Example: ${stem}.avif`);
    };
    templateSetting.addText((text) => {
      new TemplateVariableSuggest(this.app, text.inputEl);
      return text
        .setPlaceholder(DEFAULT_SETTINGS.fileNameTemplate)
        .setValue(this.plugin.settings.fileNameTemplate)
        .onChange(async (value) => {
          const template = normalizeFileNameTemplate(value);
          const unknownVariable = findUnknownVariable(template);
          templateSetting.setErrorMessage(
            unknownVariable ? `Unknown variable ${unknownVariable}` : null
          );
          if (unknownVariable) return;

          this.plugin.settings.fileNameTemplate = template;
          await this.plugin.saveSettings();
          updateTemplatePreview();
        });
    });
    updateTemplatePreview();

    new Setting(containerEl)
      .setName("Replace spaces with underscores")
      .setDesc("My note → My_note")
      .addToggle(this.toggleFor("replaceSpaces", updateTemplatePreview));

    new Setting(containerEl)
      .setName("Limit file names to 143 bytes")
      .setDesc(
        descLines(
          "For vaults that sync to Windows, or to an encrypted folder on Synology or QNAP.",
          "Long note titles are cut shorter. Otherwise the limit is 255 bytes."
        )
      )
      .addToggle(this.toggleFor("shortFileNames", updateTemplatePreview));

    new Setting(containerEl)
      .setName("Conversion")
      .setDesc("Used in Convert to AVIF mode for formats with Convert checked.")
      .setHeading();

    const qualitySetting = new Setting(containerEl)
      .setName("Image quality")
      .setDesc(descLines("From 0 (lowest) to 100 (highest).", "Default is 80."));
    qualitySetting.addText((text) =>
      text
        .setPlaceholder("Enter quality (0-100)")
        .setValue(this.plugin.settings.quality.toString())
        .onChange(async (value) => {
          const quality =
            value.trim() === "" ? null : validateQuality(Number(value));
          qualitySetting.setErrorMessage(
            quality === null ? "Enter a whole number from 0 to 100" : null
          );
          if (quality === null) return;

          this.plugin.settings.quality = quality;
          await this.plugin.saveSettings();
        })
    );

    new Setting(containerEl)
      .setName("Encoding speed")
      .setDesc(
        descLines(
          "Slower encoding makes files a little smaller.",
          "Default is Fast."
        )
      )
      .addDropdown((dropdown) => {
        for (const speed of ENCODING_SPEEDS) {
          dropdown.addOption(speed.toString(), ENCODING_SPEED_LABELS[speed]);
        }
        return dropdown
          .setValue(this.plugin.settings.encodingSpeed.toString())
          .onChange(async (value) => {
            const speed = Number(value);
            if (isEncodingSpeed(speed)) {
              this.plugin.settings.encodingSpeed = speed;
              await this.plugin.saveSettings();
            }
          });
      });

    new Setting(containerEl)
      .setName("Remove metadata")
      .setDesc(
        descLines(
          "Removes GPS location, camera details, and other EXIF data.",
          "Color profiles are kept."
        )
      )
      .addToggle(this.toggleFor("stripMetadata"));

    new Setting(containerEl)
      .setName("Limit image size")
      // Shows or hides the maximum size field.
      .addToggle(this.toggleFor("limitImageSize", () => this.update()));

    if (this.plugin.settings.limitImageSize) {
      const maxSizeSetting = new Setting(containerEl)
        .setName("Maximum size")
        .setDesc(descLines("Longer side in pixels.", "Default is 2000."));
      maxSizeSetting.addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.maxImageSize.toString())
          .setValue(this.plugin.settings.maxImageSize.toString())
          .onChange(async (value) => {
            const maxImageSize =
              value.trim() === "" ? null : validateMaxImageSize(Number(value));
            maxSizeSetting.setErrorMessage(
              maxImageSize === null ? "Enter a whole number greater than 0" : null
            );
            if (maxImageSize === null) return;

            this.plugin.settings.maxImageSize = maxImageSize;
            await this.plugin.saveSettings();
          })
      );
    }

    new Setting(containerEl)
      .setName("When you add an animated or multi-page image")
      .setDesc("Such images can't be converted to AVIF.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(ANIMATED_IMAGE_ACTION_LABELS)
          .setValue(this.plugin.settings.animatedImageAction)
          .onChange(async (value) => {
            if (isAnimatedImageAction(value)) {
              this.plugin.settings.animatedImageAction = value;
              await this.plugin.saveSettings();
            }
          })
      );

    const magickPathSetting = new Setting(containerEl)
      .setName("ImageMagick path")
      .setDesc(
        descLines(
          "Set the full path if magick isn't found.",
          "For example, /opt/homebrew/bin/magick."
        )
      );
    const magickStatusEl = magickPathSetting.descEl.createDiv();
    const formatNameEls = new Map<ImageFormat, HTMLElement>();
    // Goes at the end of the format table, which is built further down.
    const formatsNoteEl = createDiv({ cls: ["avificator-formats-note", "mod-warning"] });
    const showMagickStatus = () =>
      this.showMagickStatus(magickStatusEl, formatNameEls, formatsNoteEl);
    const checkMagickLater = debounce(
      () => void showMagickStatus(),
      MAGICK_CHECK_DELAY_MS,
      true
    );
    this.checkMagickLater = checkMagickLater;
    magickPathSetting.addText((text) =>
      text
        .setPlaceholder(DEFAULT_SETTINGS.magickPath)
        .setValue(this.plugin.settings.magickPath)
        .onChange(async (value) => {
          this.plugin.settings.magickPath = normalizeMagickPath(value);
          await this.plugin.saveSettings();
          checkMagickLater();
        })
    );

    new Setting(containerEl)
      .setName("Input formats")
      .setHeading();
    // A compact table of checkboxes rather than two toggles per format, in a
    // setting card like the items around it.
    const formatsEl = containerEl.createDiv({ cls: ["setting-item", "avificator-formats"] });
    formatsEl.toggleClass("mod-no-rename", this.plugin.settings.mode === "off");
    formatsEl.toggleClass("mod-no-convert", this.plugin.settings.mode !== "convert");
    const actionLabels = Object.entries(FORMAT_ACTION_LABELS) as [
      keyof FormatActions,
      string,
    ][];
    const tableEl = formatsEl.createDiv({ cls: "avificator-formats-table" });
    const headerEl = tableEl.createDiv({ cls: "avificator-formats-row" });
    headerEl.createDiv();
    for (const [action, label] of actionLabels) {
      headerEl.createDiv({
        cls: ["avificator-formats-header", `avificator-formats-${action}`],
        text: label,
      });
    }
    for (const format of IMAGE_FORMATS) {
      // A row of its own, so it can be highlighted under the pointer.
      const rowEl = tableEl.createDiv({
        cls: ["avificator-formats-row", "avificator-format-row"],
      });
      const nameEl = rowEl.createDiv();
      nameEl.createSpan({ text: format });
      nameEl.createSpan({
        cls: "avificator-format-extensions",
        text: FORMAT_EXTENSIONS[format].map((extension) => `.${extension}`).join(" "),
      });
      formatNameEls.set(format, nameEl);

      for (const [action, label] of actionLabels) {
        const cellEl = rowEl.createDiv({ cls: `avificator-formats-${action}` });
        if (action === "convert" && !canConvert(format)) {
          const noneEl = cellEl.createSpan({ cls: "avificator-formats-none", text: "—" });
          setTooltip(noneEl, `${format} images are only renamed`);
          continue;
        }
        const checkbox = cellEl.createEl("input", {
          type: "checkbox",
          attr: { "aria-label": `${label} ${format}` },
        });
        checkbox.checked = this.plugin.settings.formats[format][action];
        checkbox.addEventListener("change", () => {
          this.plugin.settings.formats[format][action] = checkbox.checked;
          void this.plugin.saveSettings();
        });
      }
    }
    formatsEl.appendChild(formatsNoteEl);

    void showMagickStatus();
  }

  hide(): void {
    // Check again next time: ImageMagick may be installed or updated meanwhile.
    this.magickCheck = null;
    this.checkMagickLater?.cancel();
    super.hide();
  }

  private async showMagickStatus(
    statusEl: HTMLElement,
    formatNameEls: Map<ImageFormat, HTMLElement>,
    formatsNoteEl: HTMLElement
  ): Promise<void> {
    // Typing in the path field can start several checks; show only the last.
    const checkId = ++this.magickCheckId;
    statusEl.setText("Checking ImageMagick...");

    const path = this.plugin.settings.magickPath;
    if (this.magickCheck?.path !== path) {
      // Formats are checked whether they are on or not, so the status shows
      // what ImageMagick can do rather than what is selected.
      this.magickCheck = { path, result: checkMagick(path, CONVERTIBLE_FORMATS) };
    }
    const { status, formats } = await this.magickCheck.result;
    if (checkId !== this.magickCheckId) return;

    statusEl.empty();
    for (const line of status) {
      statusEl.createDiv({
        text: line.text,
        cls: line.ok ? "mod-success" : "mod-warning",
      });
    }

    // Without a format list (ImageMagick not found), the status says it all.
    const unreadable = CONVERTIBLE_FORMATS.filter(
      (format) => formats.size > 0 && !formats.get(format)?.read
    );
    for (const [format, nameEl] of formatNameEls) {
      nameEl.toggleClass("mod-warning", unreadable.includes(format));
    }
    formatsNoteEl.empty();
    if (unreadable.length > 0) {
      formatsNoteEl.append(
        descLines(
          "ImageMagick can't read the formats in orange.",
          "Such images can only be renamed."
        )
      );
    }
  }
}

async function checkMagick(
  magickPath: string,
  inputFormats: readonly string[]
): Promise<{ status: MagickStatus; formats: Map<string, FormatSupport> }> {
  const options = { timeout: MAGICK_CHECK_TIMEOUT_MS, windowsHide: true };
  try {
    const [version, formatList] = await Promise.all([
      execFileAsync(magickPath, ["-version"], options),
      execFileAsync(magickPath, ["-list", "format"], options),
    ]);
    const formats = parseFormatList(formatList.stdout);
    return {
      status: describeMagickSupport(version.stdout, formats, inputFormats),
      formats,
    };
  } catch (error: unknown) {
    return { status: describeMagickError(error), formats: new Map() };
  }
}
