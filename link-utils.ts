// A part of a text to replace.
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

// Gets a link target as Obsidian reads it, see decodeMarkdownTarget.
type LinkTargetMatcher = (target: string) => boolean;

// A single "[" or "]" may be part of the file name; "]]" ends the embed, and
// "[[" starts another link.
const WIKI_IMAGE_EMBED_PATTERN = /!\[\[((?:[^[\]\n]|\[(?!\[)|\](?!\]))+)\]\]/g;
// The target may have balanced parentheses, which Obsidian doesn't encode. A
// backslash always escapes the next character: matching it on its own too
// would make an unclosed link with many backslashes take exponential time.
// The same goes for the alt text, which may have balanced brackets. Images that
// are in the text itself, as data:, are too long for these patterns: WebKit then
// finds no more links without an error.
const MARKDOWN_IMAGE_EMBED_PATTERN =
  /!\[((?:\\.|[^[\]\\\n]|\[(?:\\.|[^[\]\\\n])*\])*)\]\((?!data:)(<[^>\n]+>|(?:\\.|[^()\s\\]|\((?:\\.|[^()\s\\])*\))+)([ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\)/g;

// The bar before the alias is escaped in tables: "[[image.png\|100]]".
function splitWikiLink(innerLink: string): [target: string, alias: string] {
  const aliasIndex = innerLink.search(/\\?\|/);
  return aliasIndex === -1
    ? [innerLink, ""]
    : [innerLink.slice(0, aliasIndex), innerLink.slice(aliasIndex)];
}

// Embeds of the original, each with the same embed of the output instead.
export function imageEmbedChanges(
  content: string,
  outputFileName: string,
  isOriginalTarget: LinkTargetMatcher
): TextChange[] {
  const changes: TextChange[] = [];
  const replace = (from: number, embed: string, insert: string): void => {
    const to = from + embed.length;
    // "![[a.png]](b.png)" is an embed of both kinds.
    const isFree = changes.every((change) => to <= change.from || from >= change.to);
    if (isFree) changes.push({ from, to, insert });
  };

  for (const { index, 0: embed, 1: innerLink = "" } of content.matchAll(WIKI_IMAGE_EMBED_PATTERN)) {
    const [target, alias] = splitWikiLink(innerLink);
    if (!isOriginalTarget(target.trim())) continue;
    replace(index, embed, `![[${replaceTrimmedTarget(target, outputFileName, false)}${alias}]]`);
  }
  for (const match of content.matchAll(MARKDOWN_IMAGE_EMBED_PATTERN)) {
    const { index, 0: embed, 1: altText = "", 2: rawTarget = "", 3: title = "" } = match;
    const isEnclosed = rawTarget.startsWith("<") && rawTarget.endsWith(">");
    const target = isEnclosed ? rawTarget.slice(1, -1) : rawTarget;
    if (!isOriginalTarget(decodeMarkdownTarget(target))) continue;
    const replacementTarget = replaceTargetBasename(target, outputFileName, true);
    const formattedTarget = isEnclosed ? `<${replacementTarget}>` : replacementTarget;
    replace(index, embed, `![${altText}](${formattedTarget}${title})`);
  }
  return changes.sort((a, b) => a.from - b.from);
}

// The changes are in order and don't overlap.
export function applyChanges(content: string, changes: readonly TextChange[]): string {
  let result = "";
  let position = 0;
  for (const { from, to, insert } of changes) {
    result += content.slice(position, from) + insert;
    position = to;
  }
  return result + content.slice(position);
}

// Only what differs, without the same text at the start and the end.
export function differingPart(content: string, { from, to, insert }: TextChange): TextChange {
  const before = content.slice(from, to);
  const shorter = Math.min(before.length, insert.length);
  let start = 0;
  while (start < shorter && before[start] === insert[start]) start++;
  let end = 0;
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === insert[insert.length - 1 - end]
  ) {
    end++;
  }
  return { from: from + start, to: to - end, insert: insert.slice(start, insert.length - end) };
}

// Links of any kind, embedded or not, in the text or in the note's properties. The
// image is deleted if no link to it is found, so these patterns rather match too
// much. They only look ahead at the target, as a link may have others in its text:
// "[![](image.png)](https://example.com)".
const WIKI_LINK_PATTERN = /\[(?=\[((?:[^\]\n]|\](?!\]))+)\]\])/g;
// Also "[1]: image.png", the target of "[text][1]".
const MARKDOWN_LINK_PATTERN =
  /\][(:]\s*(?!data:)(?=(<[^>\n]+>|(?:\\.|[^()\s\\]|\((?:\\.|[^()\s\\])*\))+))/g;
const ESCAPED_CHARACTER_PATTERN = /\\([!-/:-@[-`{-~])/g;

export function findLinkTargets(content: string, isTarget: LinkTargetMatcher): Set<string> {
  const targets = new Set<string>();
  const add = (target: string): void => {
    if (isTarget(target)) targets.add(target);
  };
  for (const [, innerLink = ""] of content.matchAll(WIKI_LINK_PATTERN)) {
    add(splitWikiLink(innerLink)[0].trim());
  }
  for (const [, rawTarget = ""] of content.matchAll(MARKDOWN_LINK_PATTERN)) {
    const isEnclosed = rawTarget.startsWith("<") && rawTarget.endsWith(">");
    const target = isEnclosed ? rawTarget.slice(1, -1) : rawTarget;
    add(decodeMarkdownTarget(target.replace(ESCAPED_CHARACTER_PATTERN, "$1")));
  }
  return targets;
}

export function findImageEmbedTargets(
  content: string,
  isTarget: LinkTargetMatcher
): Set<string> {
  const targets = new Set<string>();
  imageEmbedChanges(content, "", (target) => {
    if (isTarget(target)) targets.add(target);
    return false;
  });
  return targets;
}

// Obsidian decodes the targets of Markdown links, but not of wiki links, and
// keeps a target it can't decode as it is. decodeURI leaves "%23" and other
// reserved characters encoded, so they stay part of the name.
function decodeMarkdownTarget(target: string): string {
  try {
    return decodeURI(target);
  } catch {
    return target;
  }
}

// Links by bare name ignore case and folders, so a name used anywhere in the
// vault would make such a link ambiguous.
export function isFileNameTaken(fileName: string, paths: readonly string[]): boolean {
  const lowerCased = fileName.toLowerCase();
  return paths.some(
    (path) => path.slice(path.lastIndexOf("/") + 1).toLowerCase() === lowerCased
  );
}

function replaceTrimmedTarget(
  target: string,
  outputFileName: string,
  encodeOutput: boolean
): string {
  const trimmedTarget = target.trim();
  const startIndex = target.indexOf(trimmedTarget);
  const prefix = target.slice(0, startIndex);
  const suffix = target.slice(startIndex + trimmedTarget.length);
  return (
    prefix +
    replaceTargetBasename(trimmedTarget, outputFileName, encodeOutput) +
    suffix
  );
}

function replaceTargetBasename(
  target: string,
  outputFileName: string,
  encodeOutput: boolean
): string {
  // As in Obsidian, a subpath starts only at "#"; "?" is part of the name.
  const subpathIndex = target.indexOf("#");
  const path = subpathIndex === -1 ? target : target.slice(0, subpathIndex);
  const subpath = subpathIndex === -1 ? "" : target.slice(subpathIndex);
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const encodedOutputFileName = encodeOutput
    ? encodeMarkdownPathSegment(outputFileName)
    : outputFileName;

  return path.slice(0, separatorIndex + 1) + encodedOutputFileName + subpath;
}

// As Obsidian does, leaves letters of other languages readable, and characters
// such as "," as they are: it wouldn't decode them, see decodeMarkdownTarget.
function encodeMarkdownPathSegment(value: string): string {
  return value
    .replace(/[^\u0080-\uffff]|\s/g, encodeURI)
    .replace(
      /[!'()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
    );
}
