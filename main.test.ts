import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { history, redo, undo } from "@codemirror/commands";
import { EditorState, Transaction } from "@codemirror/state";
import type { App, DataWriteOptions, PluginManifest, TFile } from "obsidian";
import type AVIFicatorPlugin from "./main";
import type { InsertWindow } from "./insert-window";

class TestFile {
  readonly stat = { ctime: 1000, mtime: 2000, size: 3 };

  constructor(public path: string) {}

  get name(): string {
    return posix.basename(this.path);
  }

  get extension(): string {
    return posix.extname(this.path).slice(1);
  }

  get basename(): string {
    return this.name.slice(0, -(this.extension.length + 1));
  }
}

class TestMarkdownView {
  file: TFile | null = null;
  mode = "source";
  getMode(): string { return this.mode; }
  async save(): Promise<void> {}
}

class TestAdapter {
  getBasePath(): string {
    return "/vault";
  }

  getFullPath(path: string): string {
    return join(this.getBasePath(), path);
  }
}

interface Target {
  fileName: string;
  vaultPath: string;
}

interface PluginUnderTest {
  insertWindow: InsertWindow;
  handleEditedNote(note: TFile, text: string): void;
  handleCreatedFile(file: TFile): Promise<void>;
  importDroppedImages(
    filePaths: string[],
    editor: object,
    info: { file: TFile },
    note: TFile
  ): Promise<void>;
  importDroppedImage(
    adapter: TestAdapter,
    filePath: string,
    info: { file: TFile },
    note: TFile
  ): Promise<TFile | null>;
  settings: {
    mode: string;
    quality: number;
    fileNameTemplate: string;
    replaceSpaces: boolean;
    shortFileNames: boolean;
    animatedImageAction: string;
    formats: Record<string, { rename: boolean; convert: boolean }>;
  };
  loadData(): Promise<unknown>;
  loadSettings(): Promise<void>;
  onExternalSettingsChange(): Promise<void>;
  updateStatusBar(): void;
  handleEditorDrop(evt: object, editor: object, info: { file: TFile }): void;
  renameLinkedImage(file: TFile, note: TFile, naming?: typeof NAMING): Promise<void>;
  convertLinkedImage(
    file: TFile, note: TFile, format: "PNG", rename: boolean, options?: object,
    naming?: typeof NAMING
  ): Promise<void>;
  reserveOutputTarget(
    file?: TFile,
    note?: TFile,
    extension?: string,
    naming?: typeof NAMING | null
  ): Promise<Target>;
  findConversionObstacle(
    adapter?: object, file?: TFile, format?: string, maxSide?: number
  ): Promise<string | null>;
  createAvif(inputPath: string, target: Target, options?: object): Promise<TFile | null>;
}

const NAMING = { template: "Shot {counter}", replaceSpaces: false, shortFileNames: false, date: new Date(), animatedImageAction: "skip" };

// Obsidian's global sleep().
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let sleep = realSleep;

// Obsidian's editor and the CodeMirror view in it.
function editorOf(page: { text: string; isDirty?: boolean }) {
  // The replaced parts of the text.
  const changes: string[] = [];
  let state = EditorState.create({ extensions: [history()] });
  return {
    changes,
    cm: {
      contentDOM: { querySelector: (_selector: string): object | null => null },
      get state(): EditorState {
        // The test has changed the text itself.
        if (state.doc.toString() !== page.text) {
          state = EditorState.create({ doc: page.text, extensions: [history()] });
        }
        return state;
      },
      dispatch(transactions: readonly Transaction[]): void {
        for (const { changes: changed, startState, state: next } of transactions) {
          changed.iterChanges((from, to) => {
            if (from < to) changes.push(startState.sliceDoc(from, to));
          });
          if (!changed.empty) page.isDirty = true;
          state = next;
        }
        page.text = state.doc.toString();
      },
    },
  };
}


function file(path: string): TFile {
  return new TestFile(path) as unknown as TFile;
}

const notices: string[] = [];
// The AVIF images Obsidian was asked to show, and whether it can.
const shown: Blob[] = [];
let canShow = true;

// Obsidian supplies these classes at runtime; Node tests use a scoped stub.
// Other modules can be replaced too.
function createPlugin(
  app: object,
  modules: Record<string, unknown> = {},
  manifest: object = {},
  platform: object = {}
): PluginUnderTest {
  const pluginModule = { exports: {} as { default: typeof AVIFicatorPlugin } };
  const obsidian = {
    Plugin: class {
      constructor(public app: App, public manifest: PluginManifest) {}
    },
    TFile: TestFile,
    FileSystemAdapter: TestAdapter,
    MarkdownView: TestMarkdownView,
    Modal: class {},
    Notice: class {
      constructor(message: string) { notices.push(message); }
    },
    PluginSettingTab: class {},
    AbstractInputSuggest: class {},
    getLinkpath: (target: string): string => target.split("#")[0] ?? "",
    moment: (date: Date) => ({
      format: (format: string): string => (format === "at" ? format + date.getTime() : format),
    }),
    Platform: { isMacOS: false, isWin: false, ...platform },
    // As Obsidian's own.
    normalizePath: (path: string): string =>
      path
        .replace(/([\\/])+/g, "/")
        .replace(/(^\/+|\/+$)/g, "")
        .replace(/\u00A0|\u202F/g, " ")
        .normalize("NFC"),
  };
  runInNewContext(readFileSync(join(__dirname, "main.js"), "utf8"), {
    module: pluginModule,
    exports: pluginModule.exports,
    require: (id: string): unknown =>
      id === "obsidian" ? obsidian : id in modules ? modules[id] : require(id),
    console,
    sleep: (ms: number): Promise<void> => sleep(ms),
    // Not the context's own: tests set the time.
    Date,
    Blob,
    createImageBitmap: async (source: Blob): Promise<object> => {
      shown.push(source);
      if (!canShow) throw new Error("The source image could not be decoded.");
      return { close: (): void => undefined };
    },
  });
  const plugin = new pluginModule.exports.default(app as App, manifest as PluginManifest);
  return plugin as unknown as PluginUnderTest;
}

async function sourceImage(context: TestContext, name = "image.png"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "avificator-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, name);
  await writeFile(path, "source image");
  return path;
}

// ImageMagick that writes these bytes and warnings, or fails if it is given
// metadata.
function fakeMagick(stdout: Buffer, stderr = "", metadataError: object | null = null) {
  const calls: {
    args: string[];
    options: { encoding?: string; maxBuffer?: number };
    input: Uint8Array | null;
  }[] = [];
  const execFile = Object.assign(
    (): never => {
      throw new Error("Only the promisified execFile is expected");
    },
    {
      [promisify.custom]: (
        _file: string,
        args: string[],
        options: { encoding?: string; maxBuffer?: number }
      ) => {
        const call: (typeof calls)[number] = { args, options, input: null };
        calls.push(call);
        const stdin = new Writable({
          write(chunk: Uint8Array, _encoding, done): void {
            call.input = chunk;
            // ImageMagick may end without reading it.
            done(metadataError ? new Error("write EPIPE") : null);
          },
        });
        const isFailing = metadataError !== null && args.includes("-profile");
        const result = new Promise((resolve, reject) => {
          setImmediate(() => (isFailing ? reject(metadataError) : resolve({ stdout, stderr })));
        });
        return Object.assign(result, { child: { stdin } });
      },
    }
  );
  return { calls, modules: { "node:child_process": { execFile } } };
}

function createImageFixture(outputName = "renamed.png", modules: Record<string, unknown> = {}) {
  const note = file("note.md");
  const image = file("attachments/image.png");
  const output = file(`attachments/${outputName}`);
  const bytes = Uint8Array.from([1, 2, 3]).buffer;
  const files = new Map([[image.path, { file: image, data: bytes }]]);
  const deleted: TFile[] = [];
  const state = {
    content: "![[image.png]]",
    diskStat: { ...image.stat, type: "file" },
    canFindOutput: true,
  };
  const resolvedLinks: Record<string, Record<string, number>> = {
    [note.path]: { [image.path]: 1 },
  };
  const vault = {
    adapter: Object.assign(new TestAdapter(), {
      stat: async () => ({ ...state.diskStat }),
    }),
    getFileByPath: (path: string): TFile | null => (path === note.path ? note : null),
    read: async (): Promise<string> => state.content,
    readBinary: async (source: TFile): Promise<ArrayBuffer> => {
      const stored = files.get(source.path);
      assert.ok(stored);
      return stored.data;
    },
    createBinary: async (
      path: string, data: ArrayBuffer, options?: DataWriteOptions
    ): Promise<TFile> => {
      if (files.has(path)) throw new Error("File already exists");
      assert.equal(path, output.path);
      output.stat.ctime = options?.ctime ?? output.stat.ctime;
      output.stat.mtime = options?.mtime ?? output.stat.mtime;
      files.set(path, { file: output, data });
      return output;
    },
    process: async (_note: TFile, transform: (value: string) => string): Promise<void> => {
      state.content = transform(state.content);
    },
    delete: async (original: TFile): Promise<void> => {
      assert.equal(files.get(original.path)?.file, original);
      files.delete(original.path);
      deleted.push(original);
    },
  };
  const workspace = {
    getLeavesOfType: (_type?: string): { view: object }[] => [],
    activeEditor: null as object | null,
  };
  const plugin = createPlugin({
    vault,
    workspace,
    metadataCache: {
      getFirstLinkpathDest: (target: string): TFile | null => {
        if (posix.basename(target) === output.name) return state.canFindOutput ? output : null;
        return (
          files.get(target)?.file ??
          [...files.values()].find((stored) => stored.file.name === target)?.file ?? null
        );
      },
      resolvedLinks,
    },
  }, modules);
  plugin.reserveOutputTarget = async () => ({
    fileName: output.name, vaultPath: output.path,
  });
  return {
    note, image, output, bytes, files, deleted, state, resolvedLinks, vault, workspace, plugin,
  };
}

void test("a canceled import preserves a later note's insertion window", async (context) => {
  const sourcePath = await sourceImage(context);
  const note = file("a.md");
  const nextNote = file("b.md");
  const info = { file: note };
  const adapter = new TestAdapter();
  const created: string[] = [];
  const deleted: TFile[] = [];
  const now = Date.now();
  const plugin = createPlugin({
    vault: {
      createBinary: async (path: string): Promise<TFile> => {
        created.push(path);
        return file(path);
      },
      delete: async (copy: TFile): Promise<void> => { deleted.push(copy); },
    },
    fileManager: {
      getAvailablePathForAttachment: async (): Promise<string> => {
        info.file = nextNote;
        plugin.insertWindow.open(nextNote.path, 1, now);
        return "attachments/image.png";
      },
    },
  });

  const result = await plugin.importDroppedImage(adapter, sourcePath, info, note);

  assert.equal(result, null);
  assert.equal(plugin.insertWindow.take(now), nextNote.path);
  assert.deepEqual(created, []);
  assert.deepEqual(deleted, []);
});

void test("switching notes during a copy removes only the newly created image", async (context) => {
  const sourcePath = await sourceImage(context);
  const note = file("a.md");
  const info = { file: note };
  const adapter = new TestAdapter();
  const copy = file("attachments/image.png");
  const deleted: TFile[] = [];
  const plugin = createPlugin({
    vault: {
      createBinary: async (): Promise<TFile> => {
        info.file = file("b.md");
        return copy;
      },
      delete: async (image: TFile): Promise<void> => { deleted.push(image); },
    },
    fileManager: {
      getAvailablePathForAttachment: async (): Promise<string> => copy.path,
    },
  });

  const result = await plugin.importDroppedImage(adapter, sourcePath, info, note);

  assert.equal(result, null);
  assert.deepEqual(deleted, [copy]);
  assert.equal(readFileSync(sourcePath, "utf8"), "source image");
});

// keepEmbedsInQuotes then keeps them in a quote, as it does with Obsidian's.
void test("dropped images are inserted as Obsidian inserts files", async (context) => {
  const sourcePaths = [
    await sourceImage(context, "a.png"),
    await sourceImage(context, "b.png"),
  ];
  const note = file("note.md");
  const info = { file: note };
  const inserted: string[] = [];
  const editor = {
    replaceSelection: (text: string): void => {
      inserted.push(text);
    },
  };
  const plugin = createPlugin({
    vault: {
      adapter: new TestAdapter(),
      createBinary: async (path: string): Promise<TFile> => file(path),
    },
    fileManager: {
      getAvailablePathForAttachment: async (name: string): Promise<string> =>
        `attachments/${name}`,
      generateMarkdownLink: (image: TFile): string => `[[${image.name}]]`,
    },
  });

  await plugin.importDroppedImages(sourcePaths, editor, info, note);

  assert.deepEqual(inserted, ["![[a.png]]\n\n", "![[b.png]]"]);
});

for (const target of ["image.png", "attachments/image.png"]) {
  void test(`renaming preserves a new image's link using ${target}`, async () => {
    const { note, image, output, bytes, files, state, vault, plugin } = createImageFixture();
    const originalPath = image.path;
    const replacement = file(originalPath);
    const { createBinary, delete: remove } = vault;
    vault.createBinary = async (path, data, options) => {
      assert.deepEqual(data, bytes);
      assert.equal(options?.ctime, image.stat.ctime);
      assert.equal(options?.mtime, image.stat.mtime);
      const copy = await createBinary(path, data, options);
      state.content += "\n![[attachments/image.png]]";
      return copy;
    };
    vault.delete = async (original) => {
      await remove(original);
      if (original === image) {
        files.set(originalPath, { file: replacement, data: bytes });
        state.content += `\n![[${target}]]`;
      }
    };

    await plugin.renameLinkedImage(image, note);

    assert.equal(state.content, `![[renamed.png]]\n![[attachments/renamed.png]]\n![[${target}]]`);
    assert.equal(files.get(originalPath)?.file, replacement);
    assert.equal(files.get(output.path)?.file, output);
  });
}

for (const failure of ["copy", "links", "missing-link", "unlink"] as const) {
  void test(`renaming preserves image data when ${failure} fails`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    const { note, image, output, bytes, files, deleted, state, vault, plugin } = createImageFixture();
    const existingOutput = file(output.path);
    if (failure === "copy") files.set(output.path, { file: existingOutput, data: bytes });
    const { createBinary, process, delete: remove } = vault;
    vault.createBinary = async (...args) => {
      assert.deepEqual(args[1], bytes);
      const copy = await createBinary(...args);
      if (failure === "missing-link") state.content = "The embed was removed";
      return copy;
    };
    vault.process = async (...args) => {
      if (failure === "links") throw new Error("Could not save the note");
      await process(...args);
    };
    vault.delete = async (original) => {
      if (original === image && failure === "unlink") {
        throw new Error("Could not remove the original");
      }
      await remove(original);
    };

    await plugin.renameLinkedImage(image, note);

    assert.equal(files.get(image.path)?.file, image);
    if (failure === "copy") {
      assert.equal(files.get(output.path)?.file, existingOutput);
      assert.equal(state.content, "![[image.png]]");
      assert.deepEqual(deleted, []);
    } else if (failure === "unlink") {
      assert.equal(files.get(output.path)?.file, output);
      assert.equal(state.content, "![[renamed.png]]");
      assert.deepEqual(deleted, []);
    } else {
      assert.equal(files.has(output.path), false);
      assert.equal(state.content, failure === "links" ? "![[image.png]]" : "The embed was removed");
      assert.deepEqual(deleted, [output]);
    }
  });
}

void test("conversion updates links added while creating the AVIF before deleting the image", async () => {
  const { note, image, output, deleted, state, vault, plugin } = createImageFixture("output.avif");
  const { delete: remove } = vault;
  vault.delete = async (original) => {
    assert.equal(state.content, "![[output.avif]]\n![[attachments/output.avif]]");
    await remove(original);
  };
  plugin.findConversionObstacle = async () => null;
  plugin.createAvif = async () => {
    state.content += "\n![[attachments/image.png]]";
    return output;
  };

  await plugin.convertLinkedImage(image, note, "PNG", true, plugin.settings);

  assert.equal(state.content, "![[output.avif]]\n![[attachments/output.avif]]");
  assert.deepEqual(deleted, [image]);
});

void test("conversion adds ImageMagick's output to the vault byte for byte", async () => {
  // Bytes that reading the output as text would change.
  const avif = Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a]);
  const { calls, modules } = fakeMagick(avif);
  const output = file("attachments/output.avif");
  let created: number[] = [];
  const plugin = createPlugin(
    {
      vault: {
        createBinary: async (path: string, data: ArrayBuffer): Promise<TFile> => {
          assert.equal(path, output.path);
          created = [...new Uint8Array(data)];
          return output;
        },
      },
    },
    modules
  );

  const result = await plugin.createAvif(
    "/vault/attachments/image.png", { fileName: output.name, vaultPath: output.path }, plugin.settings
  );

  assert.equal(result, output);
  assert.deepEqual(created, [...avif]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.args.slice(-1), ["avif:-"]);
  assert.equal(calls[0]?.options.encoding, "buffer");
  assert.equal(calls[0]?.options.maxBuffer, Infinity);
});

void test("an image is converted with the settings it was added with", async () => {
  const { calls, modules } = fakeMagick(Buffer.alloc(1));
  const { note, image, plugin } = createImageFixture("output.avif", modules);
  plugin.findConversionObstacle = async () => null;
  Object.assign(plugin.settings, { quality: 70, limitImageSize: true, maxImageSize: 1500 });
  plugin.insertWindow.open(note.path, 1, Date.now());

  const done = plugin.handleCreatedFile(image);
  // The fields save every character while a new value is typed.
  Object.assign(plugin.settings, { quality: 8, maxImageSize: 1 });
  await done;

  assert.equal(calls.length, 1);
  const args = calls[0]?.args ?? [];
  assert.equal(args[args.indexOf("-quality") + 1], "70");
  assert.equal(args[args.indexOf("-resize") + 1], "1500x1500>");
});

// An image in a note whose name takes 200 bytes.
function longNameFixture() {
  const fixture = createImageFixture("output.avif", fakeMagick(Buffer.alloc(1)).modules);
  const { note, image, resolvedLinks, plugin } = fixture;
  delete resolvedLinks[note.path];
  note.path = `${"x".repeat(200)}.md`;
  resolvedLinks[note.path] = { [image.path]: 1 };
  plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
  plugin.findConversionObstacle = async () => null;
  const run = (mode: string, naming: typeof NAMING): Promise<void> =>
    mode === "rename"
      ? plugin.renameLinkedImage(image, note, naming)
      : plugin.convertLinkedImage(image, note, "PNG", true, plugin.settings, naming);
  return { ...fixture, run };
}

// As in an encrypted folder on Synology.
void test("takes a shorter name if the disk refuses a long one", async (context) => {
  const warn = context.mock.method(console, "warn", (): void => undefined);
  const error = context.mock.method(console, "error", (): void => undefined);
  const long = `${"x".repeat(200)} end`;
  const short = `${"x".repeat(134)} end`;
  for (const [mode, shortFileNames, maxBytes, expected] of [
    ["convert", false, 255, [long]],
    ["convert", false, 143, [long, short]],
    ["rename", false, 143, [long, short]],
    ["convert", true, 143, [short]],
    // The reason is something else.
    ["convert", false, 0, [long, short]],
    ["rename", true, 0, [short]],
  ] as const) {
    const { output, files, state, vault, plugin, run } = longNameFixture();
    Object.assign(vault.adapter, { exists: async (): Promise<boolean> => false });
    const { reservedOutputPaths } = plugin as unknown as { reservedOutputPaths: Set<string> };
    const tried: string[] = [];
    vault.createBinary = async (path, data) => {
      tried.push(posix.basename(path));
      // Obsidian reports the new file while its name is still reserved.
      assert.deepEqual([...reservedOutputPaths], [path]);
      if (Buffer.byteLength(posix.basename(path)) > maxBytes) throw new Error("ENAMETOOLONG");
      output.path = path;
      files.set(path, { file: output, data });
      return output;
    };
    for (const log of [warn, error]) log.mock.resetCalls();
    notices.length = 0;

    await run(mode, { ...NAMING, template: "{title} end", shortFileNames });

    const names = expected.map((stem) => `${stem}.${mode === "rename" ? "png" : "avif"}`);
    const [last = ""] = names.slice(-1);
    assert.deepEqual(tried, names);
    assert.equal(reservedOutputPaths.size, 0);
    assert.equal(warn.mock.callCount(), names.length - 1);
    assert.equal(error.mock.callCount(), maxBytes > 0 ? 0 : 1);
    assert.equal(files.has("attachments/image.png"), maxBytes === 0);
    assert.equal(state.content, maxBytes > 0 ? `![[${last}]]` : "![[image.png]]");
    if (maxBytes > 0) assert.deepEqual(notices.slice(-1).map((notice) => notice.split(": ")[1]), [last]);
  }
});

// A full disk may keep a part of the file, and another program may take the name.
void test("doesn't try a shorter name if the long one is on the disk", async (context) => {
  const error = context.mock.method(console, "error", (): void => undefined);
  for (const mode of ["convert", "rename"]) {
    const { image, files, state, vault, run } = longNameFixture();
    const tried: string[] = [];
    Object.assign(vault.adapter, { exists: async (path: string) => tried.includes(path) });
    vault.createBinary = async (path) => {
      tried.push(path);
      throw new Error("ENOSPC");
    };
    error.mock.resetCalls();

    await run(mode, { ...NAMING, template: "{title}" });

    assert.deepEqual(tried, [`attachments/${"x".repeat(200)}.${mode === "rename" ? "png" : "avif"}`]);
    assert.equal(error.mock.callCount(), 1);
    assert.ok(files.has(image.path));
    assert.equal(state.content, "![[image.png]]");
  }
});

// Obsidian on Windows doesn't show images at longer paths, though it can write them.
void test("the whole path stays under 260 characters on Windows", async () => {
  const adapter = Object.assign(new TestAdapter(), {
    getBasePath: (): string => "C:\\Users\\Anna\\Documents\\Notes",
    exists: async (): Promise<boolean> => false,
  });
  const app = {
    vault: { adapter },
    metadataCache: { getFirstLinkpathDest: (): TFile | null => null },
  };
  for (const folder of ["", "attachments/", "Work/2026/Project/attachments/"]) {
    const outputFor = async (title: string, isWin: boolean): Promise<Target> =>
      createPlugin(app, {}, {}, { isWin }).reserveOutputTarget(
        file(`${folder}image.png`),
        file(`${title}.md`),
        "avif",
        { ...NAMING, template: "{title} end" }
      );

    const long = await outputFor("x".repeat(240), true);
    assert.match(long.fileName, /^x+ end\.avif$/);
    assert.equal(adapter.getFullPath(long.vaultPath).length, 259);
    assert.equal((await outputFor("Team", true)).fileName, "Team end.avif");
    assert.equal((await outputFor("x".repeat(240), false)).fileName, `${"x".repeat(240)} end.avif`);
  }
});

// Images wait for their turn, and a template is saved while it is typed.
void test("an image is named with the settings and the time it was added with", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  context.mock.method(console, "error", (): void => undefined);
  for (const mode of ["convert", "rename"]) {
    const { modules } = fakeMagick(Buffer.alloc(1));
    const { note, image, vault, plugin } = createImageFixture("output.avif", modules);
    Object.assign(vault.adapter, { exists: async (): Promise<boolean> => false });
    plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
    plugin.findConversionObstacle = async () => null;
    Object.assign(plugin.settings, {
      mode, fileNameTemplate: "Shot {date:at} {original}", replaceSpaces: false, shortFileNames: true,
    });
    const paths: string[] = [];
    vault.createBinary = async (path) => {
      paths.push(path);
      throw new Error("Enough");
    };
    plugin.insertWindow.open(note.path, 1, Date.now());

    const added = Date.now();
    const done = plugin.handleCreatedFile(image);
    Object.assign(plugin.settings, {
      fileNameTemplate: "S", replaceSpaces: true, shortFileNames: false,
    });
    context.mock.timers.setTime(added + 60_000);
    await done;

    const extension = mode === "convert" ? "avif" : "png";
    assert.deepEqual(paths, [`attachments/Shot at${added} image.${extension}`]);
  }
});

void test("without renaming, the AVIF keeps the image's name", async () => {
  const { modules } = fakeMagick(Buffer.alloc(1));
  const { note, image, vault, state, plugin } = createImageFixture("image.avif", modules);
  Object.assign(vault.adapter, { exists: async (): Promise<boolean> => false });
  state.canFindOutput = false;
  plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
  plugin.findConversionObstacle = async () => null;
  const { createBinary } = vault;
  vault.createBinary = async (...args) => {
    state.canFindOutput = true;
    return createBinary(...args);
  };

  await plugin.convertLinkedImage(image, note, "PNG", false, plugin.settings, NAMING);

  assert.equal(state.content, "![[image.avif]]");
});

// Obsidian shows no AVIF with a side over 32,768 pixels, though it shows such PNG
// and JPEG images.
void test("only renames an image whose AVIF Obsidian can't show", async (context) => {
  context.mock.method(console, "warn", (): void => undefined);
  context.after(() => (canShow = true));
  const avif = Buffer.from([1, 2, 3, 4]);
  for (const [show, rename, link] of [
    [true, true, "output.avif"], [false, true, "renamed.png"], [false, false, "image.png"],
  ] as const) {
    const { modules } = fakeMagick(avif);
    const outputName = show ? "output.avif" : "renamed.png";
    const { note, image, files, state, plugin } = createImageFixture(outputName, modules);
    plugin.findConversionObstacle = async () => null;
    canShow = show;
    shown.length = notices.length = 0;

    await plugin.convertLinkedImage(image, note, "PNG", rename, plugin.settings);

    assert.equal(shown.length, 1);
    assert.equal(shown[0]?.type, "image/avif");
    assert.deepEqual(Buffer.from(await (shown[0] as Blob).arrayBuffer()), avif);
    assert.equal(state.content, `![[${link}]]`);
    assert.deepEqual([...files.keys()], [`attachments/${link}`]);
    if (!show) assert.match(notices[0] ?? "", /image\.png.*too large/);
    assert.deepEqual(
      notices.slice(show ? 0 : 1), rename ? [`${show ? "Converted" : "Renamed"}: ${link}`] : []
    );
  }
});

void test("an animated image is only renamed, or left, as set", async () => {
  for (const [action, rename, content] of [
    ["rename", true, "![[renamed.png]]"],
    ["skip", true, "![[image.png]]"],
    ["rename", false, "![[image.png]]"],
  ] as const) {
    const { note, image, state, plugin } = createImageFixture();
    plugin.findConversionObstacle = async () => "animated";
    Object.assign(plugin.settings, {
      animatedImageAction: action,
      formats: { ...plugin.settings.formats, PNG: { rename, convert: true } },
    });
    plugin.insertWindow.open(note.path, 1, Date.now());
    const done = plugin.handleCreatedFile(image);
    // Images wait for their turn; this is for those added from now on.
    plugin.settings.animatedImageAction = action === "skip" ? "rename" : "skip";
    await done;
    assert.equal(state.content, content, `${action}, rename ${rename}`);
  }
});

// Chromium turns a PNG only as its eXIf chunk says, but ImageMagick also as old
// metadata in a text chunk does.
void test("turns a PNG only if Obsidian shows it turned", async () => {
  const png = (type: string) =>
    Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, ...Array.from(type, (char) => char.charCodeAt(0)),
      0, 0, 0, 0,
    ]).buffer;
  for (const [data, turns] of [
    [png("eXIf"), true], [png("zTXt"), false], [Uint8Array.from([0xff, 0xd8]).buffer, true],
  ] as const) {
    const { calls, modules } = fakeMagick(Buffer.alloc(1));
    const { note, image, files, plugin } = createImageFixture("output.avif", modules);
    files.set(image.path, { file: image, data });
    plugin.findConversionObstacle = async () => null;
    await plugin.convertLinkedImage(image, note, "PNG", true, plugin.settings);
    assert.equal(calls[0]?.args.includes("-auto-orient"), turns);
  }
});

// A TIFF whose only entry is the camera, "AB".
const TIFF = Uint8Array.from([
  0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x10, 1, 2, 0, 3, 0, 0, 0, 0x41, 0x42, 0, 0, 0, 0, 0, 0,
]).buffer;

void test("gives ImageMagick the metadata it doesn't read itself", async () => {
  for (const [data, stripMetadata, isGiven] of [
    [TIFF, false, true], [TIFF, true, false], [Uint8Array.from([0xff, 0xd8]).buffer, false, false],
  ] as const) {
    const { calls, modules } = fakeMagick(Buffer.alloc(1));
    const { note, image, files, deleted, plugin } = createImageFixture("output.avif", modules);
    files.set(image.path, { file: image, data });
    plugin.findConversionObstacle = async () => null;
    await plugin.convertLinkedImage(
      image, note, "PNG", true, { ...plugin.settings, stripMetadata }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.args.includes("-profile"), isGiven);
    assert.equal(Buffer.from(calls[0]?.input ?? []).includes("profile=exif"), isGiven);
    assert.deepEqual(deleted, [image]);
  }
});

void test("converts the image without the metadata if ImageMagick can't take it", async (context) => {
  const warn = context.mock.method(console, "warn", (): void => undefined);
  const { calls, modules } = fakeMagick(Buffer.alloc(1), "", new Error("insufficient image data"));
  const { note, image, files, deleted, state, plugin } = createImageFixture("output.avif", modules);
  files.set(image.path, { file: image, data: TIFF });
  plugin.findConversionObstacle = async () => null;
  await plugin.convertLinkedImage(image, note, "PNG", true, plugin.settings);
  assert.deepEqual(calls.map(({ args }) => args.includes("-profile")), [true, false]);
  assert.equal(calls[1]?.input, null);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(state.content, "![[output.avif]]");
  assert.deepEqual(deleted, [image]);
});

void test("doesn't start again after ImageMagick took too long", async (context) => {
  context.mock.method(console, "error", (): void => undefined);
  const timeout = Object.assign(new Error("Command failed"), { killed: true });
  const { calls, modules } = fakeMagick(Buffer.alloc(1), "", timeout);
  const { note, image, files, deleted, state, plugin } = createImageFixture("output.avif", modules);
  files.set(image.path, { file: image, data: TIFF });
  plugin.findConversionObstacle = async () => null;
  await plugin.convertLinkedImage(image, note, "PNG", true, plugin.settings);
  assert.equal(calls.length, 1);
  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual(deleted, []);
});

void test("doesn't convert an image that is too long for AVIF", async () => {
  for (const [size, maxSide, obstacle] of [
    ["1 9 65536", Infinity, null], ["1 9 65537", Infinity, "unshowable"], ["1 65537 9", 2000, null],
  ] as const) {
    const { modules } = fakeMagick(Buffer.from(size));
    const { image, vault, plugin } = createImageFixture("output.avif", modules);
    assert.equal(await plugin.findConversionObstacle(vault.adapter, image, "PNG", maxSide), obstacle);
  }
  for (const limitImageSize of [true, false]) {
    const { modules } = fakeMagick(Buffer.from("1 9 70000"));
    const { note, image, state, plugin } = createImageFixture("renamed.png", modules);
    let isTried = false;
    plugin.createAvif = async () => {
      isTried = true;
      return null;
    };
    const options = { ...plugin.settings, limitImageSize, maxImageSize: 2000 };
    await plugin.convertLinkedImage(image, note, "PNG", true, options);
    assert.equal(isTried, limitImageSize);
    assert.equal(state.content, "![[renamed.png]]");
  }
});

// ImageMagick converts them all the same, with the rest blank.
void test("doesn't convert a file that is cut off", async () => {
  const cut = "magick: Corrupt JPEG data: premature end of data segment `image.jpg'";
  // Some programs leave out the end marker.
  const whole = "magick: Premature end of JPEG file `image.jpg'";
  for (const [data, frames, obstacle, stderr = ""] of [
    [[0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3], "1 9 9", "incomplete", cut],
    [[0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3], "1 9 9", null, whole],
    [[0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9], "1 9 9", null, cut],
    [[0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3], "2 9 9", "animated"],
    // A PNG with an acTL chunk, of which ImageMagick counts one frame.
    [[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 97, 99, 84, 76], "1 9 9", "animated"],
  ] as const) {
    const { modules } = fakeMagick(Buffer.from(frames), stderr);
    const { image, files, vault } = createImageFixture("output.avif", modules);
    const plugin = createPlugin({ vault }, modules);
    files.set(image.path, { file: image, data: Uint8Array.from(data).buffer });
    assert.equal(await plugin.findConversionObstacle(vault.adapter, image, "PNG", Infinity), obstacle);
  }
  for (const [rename, link] of [[true, "renamed.png"], [false, "image.png"]] as const) {
    const { note, image, state, plugin } = createImageFixture();
    plugin.findConversionObstacle = async () => "incomplete";
    plugin.createAvif = async () => assert.fail("A cut file was converted");
    notices.length = 0;
    await plugin.convertLinkedImage(image, note, "PNG", rename, plugin.settings);
    assert.equal(state.content, `![[${link}]]`);
    assert.match(notices[0] ?? "", /image\.png.*the file is cut off/);
  }
});

// Obsidian's createBinary returns null then, though its types say otherwise.
for (const action of ["renaming", "conversion"] as const) {
  void test(`${action} keeps the image if the new file is gone once written`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    const { modules } = fakeMagick(Buffer.alloc(1));
    const { note, image, files, deleted, state, vault, plugin } = createImageFixture(
      action === "renaming" ? "renamed.png" : "output.avif",
      modules
    );
    plugin.findConversionObstacle = async () => null;
    vault.createBinary = async () => null as unknown as TFile;

    if (action === "renaming") await plugin.renameLinkedImage(image, note);
    else await plugin.convertLinkedImage(image, note, "PNG", true, plugin.settings);

    assert.equal(state.content, "![[image.png]]");
    assert.deepEqual([[...files.keys()], deleted], [[image.path], []]);
  });
}

function createPastePlugin() {
  const note = file("note.md");
  const processed: string[] = [];
  const plugin = createPlugin({
    vault: { getFileByPath: (path: string): TFile | null => (path === note.path ? note : null) },
  });
  plugin.convertLinkedImage = async (image) => {
    processed.push(image.path);
  };
  plugin.insertWindow.open(note.path, 1, Date.now());
  return { plugin, processed };
}

// Sync may bring an image already linked in the note right after a paste.
void test("only as many new images as a paste brings are processed", async () => {
  const { plugin, processed } = createPastePlugin();

  await plugin.handleCreatedFile(file("attachments/Pasted image.png"));
  await plugin.handleCreatedFile(file("attachments/synced.png"));

  assert.deepEqual(processed, ["attachments/Pasted image.png"]);
});

void test("a note sync brings right after a paste doesn't take the image's place", async () => {
  const { plugin, processed } = createPastePlugin();

  await plugin.handleCreatedFile(file("Synced note.md"));
  await plugin.handleCreatedFile(file("attachments/Pasted image.png"));

  assert.deepEqual(processed, ["attachments/Pasted image.png"]);
});

// Obsidian then adds no files, though the drop carries some.
void test("a drop another plugin has handled leaves new images alone", () => {
  const note = file("note.md");
  const plugin = createPlugin({});
  const drop = (defaultPrevented: boolean) => ({
    defaultPrevented,
    ctrlKey: false,
    altKey: false,
    dataTransfer: { items: [{ kind: "file" }], getData: (): string => "" },
  });

  plugin.handleEditorDrop(drop(true), {}, { file: note });
  assert.equal(plugin.insertWindow.take(Date.now()), null);
  plugin.handleEditorDrop(drop(false), {}, { file: note });
  assert.equal(plugin.insertWindow.take(Date.now()), note.path);
});

// A template may have a no-break space, or a letter and its accent typed apart.
void test("output names have the spaces and letters the vault saves them with", async () => {
  const plugin = createPlugin({
    vault: { adapter: { exists: async (): Promise<boolean> => false } },
    metadataCache: { getFirstLinkpathDest: (): TFile | null => null },
  });

  const target = await plugin.reserveOutputTarget(
    file("attachments/image.png"),
    file("note.md"),
    "avif",
    { ...NAMING, template: "Cafe\u0301\u00A0{counter}" }
  );

  assert.equal(target.fileName, "Caf\u00E9 000.avif");
  assert.equal(target.vaultPath, "attachments/Caf\u00E9 000.avif");
});

// The defaults would convert images and delete the originals.
void test("is off if it can't read its settings", async () => {
  const dir = ".obsidian/plugins/avificator";
  for (const [data, exists, mode] of [
    [undefined, true, "off"],
    // A new installation.
    [null, false, "convert"],
    [{ mode: "rename" }, true, "rename"],
  ] as const) {
    const adapter = {
      exists: async (path: string) => {
        assert.equal(path, `${dir}/data.json`);
        return exists;
      },
    };
    const plugin = createPlugin({ vault: { adapter } }, {}, { dir });
    plugin.loadData = async () => data;
    notices.length = 0;
    await plugin.loadSettings();
    assert.equal(plugin.settings.mode, mode);
    assert.equal(notices.length, mode === "off" ? 1 : 0);
  }
});

void test("takes over settings that come with sync", async () => {
  const plugin = createPlugin({});
  let updates = 0;
  plugin.updateStatusBar = () => updates++;
  plugin.loadData = async () => ({ mode: "rename", quality: 61 });
  await plugin.onExternalSettingsChange();
  // Obsidian couldn't read the file. The default is to convert.
  plugin.loadData = async () => undefined;
  await plugin.onExternalSettingsChange();
  assert.deepEqual([plugin.settings.mode, plugin.settings.quality], ["rename", 61]);
  assert.equal(updates, 1);
});

// A link by name alone would resolve to the other file, whatever its folder or
// case.
void test("output names skip names other files in the vault have", async () => {
  const taken = file("Work/SHOT 000.avif");
  const plugin = createPlugin({
    vault: { adapter: { exists: async (): Promise<boolean> => false } },
    metadataCache: {
      // As Obsidian resolves a link that is only a name.
      getFirstLinkpathDest: (linkpath: string): TFile | null =>
        linkpath.toLowerCase() === taken.name.toLowerCase() ? taken : null,
    },
  });

  const target = await plugin.reserveOutputTarget(
    file("attachments/image.png"),
    file("note.md"),
    "avif",
    NAMING
  );

  assert.equal(target.vaultPath, "attachments/Shot 001.avif");
});

for (const action of ["renaming", "conversion"] as const) {
  const run = (fixture: ReturnType<typeof createImageFixture>): Promise<void> =>
    action === "renaming"
      ? fixture.plugin.renameLinkedImage(fixture.image, fixture.note)
      : fixture.plugin.convertLinkedImage(fixture.image, fixture.note, "PNG", true, fixture.plugin.settings);
  const outputName = action === "renaming" ? "renamed.png" : "output.avif";
  const prepare = (fixture: ReturnType<typeof createImageFixture>): void => {
    fixture.plugin.findConversionObstacle = async () => null;
    fixture.plugin.createAvif = async (_inputPath, { vaultPath }) => {
      fixture.files.set(vaultPath, { file: fixture.output, data: fixture.bytes });
      return fixture.output;
    };
  };

  // The editor in a canvas card or page preview ignores changes to the file
  // while it has unsaved text, and then writes its own text over them.
  void test(`${action} changes the link in the editor of a canvas card`, async (context) => {
    for (const [section, rest, isDeleted] of [
      ["Typing ![[image.png]] here", "", true],
      ["Typing here", "![[image.png]]", true],
      // Still linked from a part that the editor doesn't show.
      ["Typing ![[image.png]] here", "![[image.png]]", false],
    ] as const) {
      const fixture = createImageFixture(outputName);
      const { note, image, deleted, state, vault, workspace } = fixture;
      prepare(fixture);
      const card = { text: section as string, rest: rest as string, isDirty: true };
      const editor = editorOf(card);
      const save = (): void => {
        if (card.isDirty) state.content = card.text + card.rest;
        card.isDirty = false;
      };
      state.content = section + rest;
      const { process } = vault;
      vault.process = async (...args) => {
        await process(...args);
        card.rest = state.content.slice(card.text.length);
      };
      workspace.activeEditor = { file: note, editor };
      fixture.plugin.handleEditedNote(note, "");
      // Once, after the change.
      sleep = async (ms) => {
        // The editor hasn't saved the text yet.
        if (ms < 2000) return;
        card.text += "!";
        card.isDirty = true;
        save();
      };
      context.after(() => (sleep = realSleep));

      await run(fixture);

      const link = `![[${outputName}]]`;
      const expected = section.replace("![[image.png]]", link) + "!";
      assert.equal(state.content, expected + (isDeleted ? rest.replace("![[image.png]]", link) : rest));
      assert.deepEqual(deleted, isDeleted ? [image] : []);
      // As a whole, or undoing the paste would leave the new name as text.
      assert.deepEqual(editor.changes, section.includes("![[") ? ["![[image.png]]"] : []);
    }
  });

  void test(`${action} keeps the cursor where it is, even in the embed`, async () => {
    for (const [before, after] of [
      ["![[image.png|30", "]] end"], ["![[image.png]] typing", " end"], ["start", " ![[image.png]]"],
    ] as const) {
      const fixture = createImageFixture(outputName);
      const { note, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: before + after };
      state.content = page.text;
      const editor = editorOf(page);
      editor.cm.dispatch([editor.cm.state.update({ selection: { anchor: before.length } })]);
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        state.content = page.text;
      };
      workspace.activeEditor = view;

      await run(fixture);

      const { doc, selection } = editor.cm.state;
      assert.equal(doc.sliceString(0, selection.main.head), before.replace("image.png", outputName));
      assert.equal(doc.sliceString(selection.main.head), after.replace("image.png", outputName));
    }
  });

  // Obsidian closes a table cell that is being edited if the file changes.
  void test(`${action} changes the link in the editor of the open note`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    for (const canSave of [true, false]) {
      const fixture = createImageFixture(outputName);
      const { note, image, output, files, deleted, state, vault, workspace } = fixture;
      prepare(fixture);
      const page = { text: state.content };
      const view = Object.assign(new TestMarkdownView(), { file: note, editor: editorOf(page) });
      view.save = async () => {
        if (page.text.includes(outputName) && !canSave) throw new Error("The disk is full");
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;
      vault.process = async () => assert.fail("The file was changed");

      await run(fixture);

      assert.equal(page.text, `![[${outputName}]]`);
      assert.equal(state.content, canSave ? page.text : "![[image.png]]");
      // The editor needs the output, and the file on disk the original.
      assert.equal(files.get(output.path)?.file, output);
      assert.deepEqual(deleted, canSave ? [image] : []);
    }
  });

  // Undone, the old link would lead to the deleted original.
  void test(`${action} never brings the old link back, and undoes the image if it was added last`, async () => {
    const [old, added, other] = ["![[image.png]]", `![[${outputName}]]`, "\n\n![[other.png]]"];
    const badges = "![a](b.svg)".repeat(50);
    // The last text may be added over a selection of so many characters.
    for (const [typed, steps, selected = 0] of [
      [["Typed. ", old], ["Typed. ", ""]],
      // Obsidian inserts several images one by one.
      [["Typed. ", old, other], [`Typed. ${other}`, "Typed. ", ""]],
      [["Typed. ", "Word", old], ["Typed. ", "Typed. Word", "Typed. ", ""], 4],
      // The first step has to undo what the user has typed last.
      [["Typed. ", old, " More."], [`Typed. ${added}`, added]],
      [["Typed. ", old, `${badges} More.`], [`Typed. ${added}`, added]],
      [["Typed. ", old, other, "\n"], [`Typed. ${added}${other}`, `Typed. ${added}`, added]],
    ] as [string[], string[], number?][]) {
      const fixture = createImageFixture(outputName);
      const { note, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: "" };
      const editor = editorOf(page);
      const { cm } = editor;
      for (const [index, insert] of typed.entries()) {
        const to = cm.state.doc.length;
        const from = index === typed.length - 1 ? to - selected : to;
        const spec = { changes: { from, to, insert }, selection: { anchor: from + insert.length } };
        cm.dispatch([cm.state.update({ ...spec, userEvent: "input.paste" })]);
      }
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;

      await run(fixture);

      const last = typed[typed.length - 1] ?? "";
      const before = typed.slice(0, -1).join("");
      const converted = (before.slice(0, before.length - selected) + last).replace(old, added);
      assert.equal(page.text, converted);
      assert.equal(cm.state.selection.main.head, page.text.length);
      const undone: string[] = [];
      while (undo({ state: cm.state, dispatch: (change) => cm.dispatch([change]) })) {
        undone.push(page.text);
      }
      assert.deepEqual(undone, steps);
      while (redo({ state: cm.state, dispatch: (change) => cm.dispatch([change]) }));
      assert.equal(page.text, converted);
    }
  });

  // Obsidian loses the second of two changes, and the image with it.
  void test(`${action} makes a single change if a table cell is being edited`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, state, workspace } = fixture;
    prepare(fixture);
    const page = { text: "" };
    const editor = editorOf(page);
    const { cm } = editor;
    const insert = "![[image.png]]";
    cm.dispatch([cm.state.update({ changes: { from: 0, insert } })]);
    cm.contentDOM.querySelector = (selector) => (selector === ".cm-editor" ? {} : null);
    const { dispatch } = cm;
    const counts: number[] = [];
    cm.dispatch = (transactions) => {
      counts.push(transactions.length);
      dispatch.call(cm, transactions);
    };
    const view = Object.assign(new TestMarkdownView(), { file: note, editor });
    view.save = async () => {
      state.content = page.text;
    };
    workspace.activeEditor = view;

    await run(fixture);

    assert.equal(page.text, `![[${outputName}]]`);
    assert.deepEqual(counts, [1]);
  });

  // Obsidian writes the old text on disk before it clears the editor for the
  // other note, and doesn't see what changes meanwhile.
  void test(`${action} changes the file if the user opens another note just then`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, workspace } = fixture;
    prepare(fixture);
    const page = { text: state.content };
    const view = Object.assign(new TestMarkdownView(), {
      file: note as TFile | null, editor: editorOf(page),
    });
    view.save = async () => {
      if (!page.text.includes(outputName)) return;
      page.text = "The other note";
      view.file = file("other.md");
    };
    workspace.getLeavesOfType = () => [{ view }];
    workspace.activeEditor = view;

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]]`);
    assert.equal(page.text, "The other note");
    assert.deepEqual(deleted, [image]);
  });

  // Obsidian would merge the text of both panes, and typed letters would double.
  void test(`${action} saves only the pane or card that is being edited`, async () => {
    for (const isPane of [true, false]) {
      const fixture = createImageFixture(outputName);
      const { note, image, deleted, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: state.content };
      const save = async (): Promise<void> => {
        state.content = page.text;
      };
      const active = isPane ? new TestMarkdownView() : {};
      Object.assign(active, { file: note, editor: editorOf(page), save });
      const other = Object.assign(new TestMarkdownView(), {
        file: note,
        editor: editorOf({ text: state.content }),
        save: async () => assert.fail("The other pane was saved"),
      });
      workspace.getLeavesOfType = () => [{ view: other }, ...(isPane ? [{ view: active }] : [])];
      workspace.activeEditor = active;
      if (!isPane) sleep = save;
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }
      assert.equal(state.content, `![[${outputName}]]`);
      assert.deepEqual(other.editor.changes, []);
      assert.deepEqual(deleted, [image]);
    }
  });

  // Obsidian hands a change in a table cell over to the cell's own editor a moment
  // later, and loses it if the user types in that moment.
  void test(`${action} makes sure a change in a table cell arrives`, async () => {
    for (const lostCount of [0, 1, Infinity]) {
      const fixture = createImageFixture(outputName);
      const { note, image, output, deleted, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: state.content };
      const editor = editorOf(page);
      const { dispatch } = editor.cm;
      let count = 0;
      editor.cm.dispatch = (change) => {
        if (count++ >= lostCount) setTimeout(() => dispatch.call(editor.cm, change), 1);
      };
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;
      if (lostCount > 1) sleep = async () => {};
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }

      assert.equal(state.content, `![[${outputName}]]`, `${lostCount} lost`);
      // Changing the file closes the cell, so that is the last resort.
      assert.equal(page.text === state.content, lostCount <= 1);
      assert.deepEqual(deleted, [image]);
      assert.equal(fixture.files.get(output.path)?.file, output);
    }
  });

  void test(`${action} leaves no new image if the note is deleted meanwhile`, async () => {
    const fixture = createImageFixture(outputName);
    const { output, files, deleted, vault } = fixture;
    prepare(fixture);
    const { read } = vault;
    vault.read = async (...args) => {
      if (files.has(output.path)) throw new Error("ENOENT");
      return read(...args);
    };
    vault.process = async () => {
      throw new Error("ENOENT");
    };

    await run(fixture);

    assert.deepEqual(deleted, [output]);
  });

  // The embed in the text is changed, but the one in the table cell isn't.
  void test(`${action} keeps the new image if only some links could be changed`, async () => {
    for (const isDiskFull of [true, false]) {
      const fixture = createImageFixture(outputName);
      const { note, image, output, deleted, state, vault, workspace } = fixture;
      prepare(fixture);
      const page = { text: "![[image.png]] | ![[image.png]] |" };
      state.content = page.text;
      const editor = editorOf(page);
      editor.cm.dispatch = () => {
        page.text = `![[${outputName}]] | ![[image.png]] |`;
      };
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        if (isDiskFull && page.text.includes(outputName)) throw new Error("ENOSPC");
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;
      const { process } = vault;
      vault.process = async (...args) => {
        if (isDiskFull) throw new Error("ENOSPC");
        // The user has just deleted the embed in the cell and closed the note.
        state.content = `![[${outputName}]] |  |`;
        workspace.getLeavesOfType = () => [];
        workspace.activeEditor = null;
        return process(...args);
      };
      sleep = async () => {};
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }

      assert.equal(fixture.files.get(output.path)?.file, output, `${isDiskFull}`);
      assert.ok(!deleted.includes(output));
      // Nothing leads to the original any more if the other embed is gone.
      assert.deepEqual(deleted, isDiskFull ? [] : [image]);
    }
  });

  // Obsidian saves the text of a footnote in the sidebar up to 2 seconds after
  // the user has left it, over any change of the file, and doesn't tell where it
  // is edited. Some versions do so with canvas cards too.
  void test(`${action} lets a footnote or card save its text first`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, workspace, plugin } = fixture;
    prepare(fixture);
    const typed = `${state.content} typed`;
    plugin.handleEditedNote(note, "");
    let waits = 0;
    sleep = async (ms) => {
      context.mock.timers.setTime(Date.now() + ms);
      if (ms < 2000) return;
      waits++;
      // The user goes on typing for a while.
      if (waits === 1) plugin.handleEditedNote(note, "");
      else state.content = typed;
    };
    context.after(() => (sleep = realSleep));

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]] typed`);
    assert.deepEqual(deleted, [image]);
    assert.equal(waits, 2);

    // What is typed in a pane is saved by the plugin.
    fixture.files.set(image.path, { file: image, data: fixture.bytes });
    fixture.files.delete(fixture.output.path);
    state.content = "![[image.png]]";
    workspace.activeEditor = Object.assign(new TestMarkdownView(), { file: file("other.md") });
    plugin.handleEditedNote(note, "");
    await run(fixture);
    assert.equal(state.content, `![[${outputName}]]`);
    assert.equal(waits, 2);
  });

  // The user has gone on to another note.
  void test(`${action} changes the link in a pane in the background`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, vault, workspace } = fixture;
    prepare(fixture);
    const page = { text: state.content };
    const active = Object.assign(new TestMarkdownView(), {
      file: file("other.md"), editor: editorOf({ text: "![[image.png]]" }),
    });
    const reading = Object.assign(new TestMarkdownView(), {
      file: note, mode: "preview", editor: editorOf({ text: "![[image.png]]" }),
    });
    const pane = Object.assign(new TestMarkdownView(), { file: note, editor: editorOf(page) });
    pane.save = async () => {
      state.content = page.text;
    };
    workspace.getLeavesOfType = () => [active, reading, pane].map((view) => ({ view }));
    workspace.activeEditor = active;
    vault.process = async () => assert.fail("The file was changed");

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]]`);
    assert.deepEqual([active.editor.changes, reading.editor.changes], [[], []]);
    assert.deepEqual(deleted, [image]);
  });

  void test(`${action} leaves alone editors that don't show the note`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, workspace } = fixture;
    prepare(fixture);
    const editor = editorOf({ text: "![[image.png]]" });
    const reading = Object.assign(new TestMarkdownView(), { file: note, mode: "preview", editor });
    for (const active of [{ file: file("other.md"), editor }, reading, { file: note }]) {
      workspace.activeEditor = active;
      fixture.files.set(image.path, { file: image, data: fixture.bytes });
      fixture.files.delete(fixture.output.path);
      state.content = "![[image.png]]";
      sleep = async () => {};
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }
      assert.equal(state.content, `![[${outputName}]]`);
      assert.equal(deleted.pop(), image);
    }
    assert.deepEqual(editor.changes, []);
  });

  // The original would be deleted, and the note would show nothing.
  void test(`${action} doesn't write a link that leads nowhere`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    const fixture = createImageFixture(outputName);
    const { image, output, files, deleted, state } = fixture;
    prepare(fixture);
    state.canFindOutput = false;

    await run(fixture);

    assert.equal(state.content, "![[image.png]]");
    assert.equal(files.get(image.path)?.file, image);
    assert.deepEqual(deleted, [output]);
  });

  // Such an image came some other way, for example with sync.
  void test(`${action} leaves alone an image other notes link to`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    fixture.resolvedLinks["other.md"] = { [fixture.image.path]: 1 };

    await run(fixture);

    assert.equal(fixture.state.content, "![[image.png]]");
    assert.equal(fixture.files.has(fixture.output.path), false);
    assert.deepEqual(fixture.deleted, []);
  });

  const otherLinks = {
    "a wiki link": "[[image.png]]",
    "a Markdown link": "[Download](image.png)",
    "a property": '---\ncover: "[[image.png]]"\n---',
  };
  for (const [kind, link] of Object.entries(otherLinks)) {
    void test(`${action} keeps the original the note also links to with ${kind}`, async () => {
      const fixture = createImageFixture(outputName);
      prepare(fixture);
      fixture.state.content = `${link}\n![[image.png]]`;

      await run(fixture);

      assert.equal(fixture.state.content, `${link}\n![[${outputName}]]`);
      assert.equal(fixture.files.get(fixture.image.path)?.file, fixture.image);
      assert.equal(fixture.files.get(fixture.output.path)?.file, fixture.output);
      assert.deepEqual(fixture.deleted, []);
    });
  }

  void test(`${action} keeps the original if another note links to it meanwhile`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    const { process } = fixture.vault;
    fixture.vault.process = async (...args) => {
      await process(...args);
      fixture.resolvedLinks["other.md"] = { [fixture.image.path]: 1 };
    };

    await run(fixture);

    assert.equal(fixture.state.content, `![[${outputName}]]`);
    assert.equal(fixture.files.get(fixture.image.path)?.file, fixture.image);
    assert.equal(fixture.files.get(fixture.output.path)?.file, fixture.output);
    assert.deepEqual(fixture.deleted, []);
  });

  // Runs the change once the copy or the AVIF is made.
  const afterCopy = (fixture: ReturnType<typeof createImageFixture>, change: () => void): void => {
    if (action === "renaming") {
      const { createBinary } = fixture.vault;
      fixture.vault.createBinary = async (...args) => {
        const copy = await createBinary(...args);
        change();
        return copy;
      };
    } else {
      const createAvif = fixture.plugin.createAvif.bind(fixture.plugin);
      fixture.plugin.createAvif = async (...args) => {
        const avif = await createAvif(...args);
        change();
        return avif;
      };
    }
  };

  // Obsidian learns of the link only once that note is saved.
  void test(`${action} keeps the original if its link was just copied to another note`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    for (const [path, text, seconds, isKept] of [
      ["other.md", "Copied: ![[image.png]]", 5, true],
      ["other.md", "Copied: ![[image.png]]", 60, false],
      ["other.md", "Something else", 5, false],
      ["note.md", "![[image.png]]", 5, false],
      ["deleted.md", "Copied: ![[image.png]]", 5, false],
    ] as const) {
      const fixture = createImageFixture(outputName);
      const { note, image, deleted, state, plugin } = fixture;
      const edited = path === note.path ? note : file(path);
      fixture.vault.getFileByPath = (wanted) =>
        [note, edited].find((each) => each.path === wanted && wanted !== "deleted.md") ?? null;
      prepare(fixture);
      afterCopy(fixture, () => {
        plugin.handleEditedNote(edited, text);
        context.mock.timers.setTime(Date.now() + seconds * 1000);
      });
      await run(fixture);
      assert.equal(state.content, `![[${outputName}]]`);
      assert.deepEqual(deleted, isKept ? [] : [image]);
    }
  });
  const editedBytes = Uint8Array.from([4, 5, 6]).buffer;
  const editImage = (fixture: ReturnType<typeof createImageFixture>): void => {
    fixture.files.set(fixture.image.path, { file: fixture.image, data: editedBytes });
    // A same-size external edit may not have reached Obsidian's cache yet.
    fixture.state.diskStat.mtime += 100;
  };

  // Encoding at a slow speed takes long enough to edit the image meanwhile.
  void test(`${action} leaves an image edited meanwhile as it is`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    afterCopy(fixture, () => editImage(fixture));

    await run(fixture);

    assert.equal(fixture.state.content, "![[image.png]]");
    assert.deepEqual(fixture.files.get(fixture.image.path)?.data, editedBytes);
    assert.equal(fixture.files.has(fixture.output.path), false);
    assert.deepEqual(fixture.deleted, [fixture.output]);
  });

  // Obsidian updates the link to the new path, and the output is in the old
  // folder.
  for (const moment of ["while the copy is made", "right before the note is updated"]) {
    void test(`${action} leaves an image moved ${moment} as it is`, async (context) => {
      context.mock.method(console, "error", (): void => undefined);
      const fixture = createImageFixture(outputName);
      prepare(fixture);
      const { files, image, bytes, state, vault } = fixture;
      const moveImage = (): void => {
        files.delete(image.path);
        image.path = "moved/image.png";
        files.set(image.path, { file: image, data: bytes });
        state.content = "![[moved/image.png]]";
      };
      if (moment === "while the copy is made") {
        afterCopy(fixture, moveImage);
      } else {
        const { process } = vault;
        vault.process = async (...args) => {
          moveImage();
          await process(...args);
        };
      }

      await run(fixture);

      assert.equal(state.content, "![[moved/image.png]]");
      assert.equal(files.get("moved/image.png")?.file, image);
      assert.equal(files.has(fixture.output.path), false);
      assert.deepEqual(fixture.deleted, [fixture.output]);
    });
  }

  void test(`${action} keeps the original edited while the note is updated`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    const { process } = fixture.vault;
    fixture.vault.process = async (...args) => {
      await process(...args);
      editImage(fixture);
    };

    await run(fixture);

    assert.equal(fixture.state.content, `![[${outputName}]]`);
    assert.deepEqual(fixture.files.get(fixture.image.path)?.data, editedBytes);
    assert.equal(fixture.files.get(fixture.output.path)?.file, fixture.output);
    assert.deepEqual(fixture.deleted, []);
  });
}
