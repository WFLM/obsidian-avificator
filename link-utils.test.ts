import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  applyChanges,
  differingPart,
  findImageEmbedTargets,
  findLinkTargets,
  imageEmbedChanges,
  isFileNameTaken,
} from "./link-utils";

function replaceImageEmbedLinks(content: string, ...args: [string, (target: string) => boolean]) {
  const changes = imageEmbedChanges(content, ...args);
  return { content: applyChanges(content, changes), replacementCount: changes.length };
}

const matchesOriginal = (target: string): boolean =>
  target === "image.png" || target === "attachments/image.png";

void test("replaces an exact wiki embed", () => {
  const result = replaceImageEmbedLinks(
    "Before ![[image.png]] after",
    "Note-20260723.avif",
    matchesOriginal
  );

  assert.equal(result.content, "Before ![[Note-20260723.avif]] after");
  assert.equal(result.replacementCount, 1);
});

void test("preserves a wiki embed path and alias", () => {
  const result = replaceImageEmbedLinks(
    "![[attachments/image.png|300]]",
    "Note-20260723.avif",
    matchesOriginal
  );

  assert.equal(result.content, "![[attachments/Note-20260723.avif|300]]");
  assert.equal(result.replacementCount, 1);
});

// Obsidian keeps single brackets in the names of pasted and dropped files.
void test("replaces a wiki embed with a bracket in the file name", () => {
  const result = replaceImageEmbedLinks(
    "![[photo [2026].png|300]] and ![[other.png]]",
    "Note-20260723.avif",
    (target) => target === "photo [2026].png"
  );

  assert.equal(result.content, "![[Note-20260723.avif|300]] and ![[other.png]]");
  assert.equal(result.replacementCount, 1);
});

// Obsidian starts a subpath only at "#" and keeps "?" in attachment names.
void test("keeps a question mark in the file name and a heading after it", () => {
  const result = replaceImageEmbedLinks(
    "![[Why?.png]] ![](Why%3F.png) ![[Why?.png#^block]]",
    "Note-20260723.avif",
    (target) => target === "Why?.png" || target === "Why%3F.png" || target === "Why?.png#^block"
  );

  assert.equal(
    result.content,
    "![[Note-20260723.avif]] ![](Note-20260723.avif) ![[Note-20260723.avif#^block]]"
  );
  assert.equal(result.replacementCount, 3);
});

void test("preserves Markdown alt text, path, and title", () => {
  const result = replaceImageEmbedLinks(
    '![Diagram](attachments/image.png "Preview")',
    "Note (draft).avif",
    matchesOriginal
  );

  assert.equal(
    result.content,
    '![Diagram](attachments/Note%20%28draft%29.avif "Preview")'
  );
  assert.equal(result.replacementCount, 1);
});

// Obsidian decodes a target with decodeURI, which leaves "%2C" and the like.
void test("writes Markdown links that lead to the file, whatever its name", () => {
  // Not in a name, or not in one that can be linked.
  const impossible = ["/", "\\", "#", "|"];
  for (let code = 0x20; code < 0x7f; code++) {
    const character = String.fromCharCode(code);
    if (impossible.includes(character)) continue;
    const name = `a${character}b${character}.avif`;
    for (const link of ["![](image.png)", "![](<image.png>)", "![[image.png]]"]) {
      const { content } = replaceImageEmbedLinks(link, name, matchesOriginal);
      assert.deepEqual([...findImageEmbedTargets(content, () => true)], [name], content);
    }
  }
});

// As Obsidian writes such links itself.
void test("keeps the letters of any language in a Markdown link", () => {
  const { content } = replaceImageEmbedLinks(
    "![](attachments/image.png)", "Заметка (1) 日本\u3000é 100%.avif", matchesOriginal
  );
  assert.equal(content, "![](attachments/Заметка%20%281%29%20日本%E3%80%80é%20100%25.avif)");
});

// A backslash could be matched two ways, which made the time double with
// each one in an unclosed link.
void test("skips an unclosed Markdown link with many backslashes quickly", () => {
  const content = `![](C:${"\\a".repeat(26)} `;
  const start = Date.now();
  const result = replaceImageEmbedLinks(content, "Note-20260723.avif", () => true);

  assert.ok(Date.now() - start < 200);
  assert.equal(result.replacementCount, 0);
});

void test("finds a Markdown link target with escaped parentheses", () => {
  assert.deepEqual(
    [...findImageEmbedTargets("![](a\\(b\\).png)", () => true)],
    ["a\\(b\\).png"]
  );
});

// Obsidian leaves parentheses unencoded in the Markdown links it inserts.
void test("replaces a Markdown embed with parentheses in the file name", () => {
  const result = replaceImageEmbedLinks(
    '![](image%20(1).png) ![](a(1).png "Title")',
    "Note-20260723.avif",
    (target) => target === "image (1).png" || target === "a(1).png"
  );

  assert.equal(result.content, '![](Note-20260723.avif) ![](Note-20260723.avif "Title")');
  assert.equal(result.replacementCount, 2);
});

// Otherwise the bar would start a new cell.
void test("reads an embed whose bar is escaped, as in a table", () => {
  const content = "| ![[attachments/image.png\\|100]] | [[image.png\\|Photo]] |";
  const result = replaceImageEmbedLinks(content, "Note.avif", matchesOriginal);
  assert.equal(result.content, "| ![[attachments/Note.avif\\|100]] | [[image.png\\|Photo]] |");
  assert.deepEqual(
    [...findLinkTargets(content, matchesOriginal)],
    ["attachments/image.png", "image.png"]
  );
});

void test("reads a Markdown embed with brackets in the alt text", () => {
  const content = "![x [y] z](image.png) ![a \\] b](image.png) [x [y]](image.png)";
  const result = replaceImageEmbedLinks(content, "Note.avif", matchesOriginal);
  assert.equal(
    result.content,
    "![x [y] z](Note.avif) ![a \\] b](Note.avif) [x [y]](image.png)"
  );
  assert.deepEqual([...findLinkTargets(result.content, matchesOriginal)], ["image.png"]);
});

// Here "[y](image.png)" is a link of its own.
void test("finds a link after an unclosed bracket", () => {
  const content = "![x [y](image.png)";
  assert.equal(replaceImageEmbedLinks(content, "Note.avif", matchesOriginal).content, content);
  assert.deepEqual([...findLinkTargets(content, matchesOriginal)], ["image.png"]);
});

// Each of these leads to the image in Obsidian too.
void test("finds every link that would break without the image", () => {
  for (const content of [
    "[![](image.png)](https://example.com)",
    "[a [b](image.png)](https://example.com)",
    "[a](b[c](image.png)",
    "[[ ![[image.png]]",
    "[[a|[[image.png]]",
    '---\nphoto: "[[image.png|![[Note.avif]]]]"\n---',
    "[a\nb](image.png)",
    "[a]( image.png )",
    "[a](\nimage.png)",
    '[a](image.png\n"title")',
    "[a](image\\.png)",
    "[a][1]\n\n[1]: image.png",
  ]) {
    assert.deepEqual([...findLinkTargets(content, matchesOriginal)], ["image.png"], content);
  }
});

// As if an image was pasted after a link that isn't finished yet.
void test("replaces an embed after an unclosed wiki link", () => {
  for (const start of ["[[", "![[", "![[a|", "[[a [b] "]) {
    const result = replaceImageEmbedLinks(`${start}![[image.png]]`, "Note.avif", matchesOriginal);
    assert.equal(result.content, `${start}![[Note.avif]]`);
  }
});

void test("skips long runs of brackets quickly", () => {
  const start = Date.now();
  for (const part of ["![", "[a]", "[a ", "\\[", "![a](", "](a", "](()", "[["]) {
    findLinkTargets(`![${part.repeat(3000)}`, () => true);
  }
  assert.ok(Date.now() - start < 1000);
});

void test("does not replace unrelated image embeds", () => {
  const content = "![[other.png]]\n![Other](attachments/other.png)";
  const result = replaceImageEmbedLinks(
    content,
    "Note-20260723.avif",
    matchesOriginal
  );

  assert.equal(result.content, content);
  assert.equal(result.replacementCount, 0);
});

// Obsidian decodes Markdown link targets with decodeURI, keeping a target it
// can't decode as it is, and takes wiki link targets as they are.
void test("gives link targets as Obsidian reads them", () => {
  const content = "![](photo%201.png) ![[photo%201.png]] ![](100%.png) ![](<a%20b.png>)";

  assert.deepEqual(
    [...findImageEmbedTargets(content, () => true)],
    ["photo%201.png", "photo 1.png", "100%.png", "a b.png"]
  );
});

void test("finds the targets of the embeds that point to the image, each once", () => {
  const content =
    "![[ image.png |300]] ![](attachments/image.png) ![[other.png]] ![[image.png]]";

  assert.deepEqual(
    [...findImageEmbedTargets(content, matchesOriginal)],
    ["image.png", "attachments/image.png"]
  );
});

void test("a file name is taken by a file of that name in any folder, whatever the case", () => {
  assert.equal(isFileNameTaken("Meeting-000.avif", ["Work/attachments/Meeting-000.avif"]), true);
  assert.equal(isFileNameTaken("meeting-000.avif", ["Meeting-000.AVIF"]), true);
});

void test("a file name is free when only other names end with it", () => {
  assert.equal(isFileNameTaken("x.png", ["a/y.png", "a/bx.png", "x.png/z.png"]), false);
});

void test("finds links of any kind, embedded or not, also in properties", () => {
  const content = [
    "---",
    'cover: "[[attachments/image.png|Cover]]"',
    "---",
    "![[image.png]] and [Download](<attachments/image.png> \"File\")",
    "[[other.png]] [site](https://example.com) [[image.png#Part]]",
  ].join("\n");
  assert.deepEqual(
    [...findLinkTargets(content, (target) => target.endsWith(".png") || target.includes("#"))],
    ["attachments/image.png", "image.png", "other.png", "image.png#Part"]
  );
  assert.deepEqual([...findLinkTargets("[Download](image%20one.png)", matchesOriginal)], []);
  assert.deepEqual(
    [...findLinkTargets("[Download](image%20one.png)", (target) => target === "image one.png")],
    ["image one.png"]
  );
});

// Regular expressions fail on such long targets, in WebKit even silently.
void test("skips images that are in the text itself", () => {
  const data = `![](data:image/png;base64,${"A".repeat(12_000_000)})`;
  const content = `${data} ![](image.png) [see](image.png)\n[1]: image.png`;
  assert.equal(imageEmbedChanges(content, "Note.avif", matchesOriginal).length, 1);
  assert.deepEqual([...findLinkTargets(data, () => true)], []);
  assert.deepEqual([...findLinkTargets(content, matchesOriginal)], ["image.png"]);
});

void test("changes each embed as a whole, in order and without overlaps", () => {
  const content = "![a](image.png) x ![[image.png|300]] ![[image.png]](image.png)";
  assert.deepEqual(imageEmbedChanges(content, "Note.avif", matchesOriginal), [
    { from: 0, to: 15, insert: "![a](Note.avif)" },
    { from: 18, to: 36, insert: "![[Note.avif|300]]" },
    { from: 37, to: 51, insert: "![[Note.avif]]" },
  ]);
});

void test("tells the part of a change that differs", () => {
  const part = (before: string, insert: string) =>
    differingPart(`..${before}..`, { from: 2, to: 2 + before.length, insert });
  assert.deepEqual(part("![[b.png|30]]", "![[c.avif|30]]"), { from: 5, to: 10, insert: "c.avif" });
  assert.deepEqual(part("aa", "aaa"), { from: 4, to: 4, insert: "a" });
  assert.deepEqual(part("same", "same"), { from: 6, to: 6, insert: "" });
});
