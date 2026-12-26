import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  DEFAULT_FILE_NAME_TEMPLATE,
  buildFileStem,
  filterTemplateSuggestions,
  findPartialVariable,
  findUnknownVariable,
  insertVariable,
  isShortFileName,
  keepFileStem,
  sanitizeFileStem,
  templateSuggestions,
} from "./file-name";

const VALUES = {
  title: "Встреча с командой",
  original: "Pasted image 1",
  formatDate: (format: string) =>
    ({
      YYYYMMDDHHmmssSSS: "20261031143005123",
      "YYYY-MM-DD": "2026-10-31",
      "HH:mm": "14:30",
    })[format] ?? `<${format}>`,
};

const WITH_UNDERSCORES = { attempt: 0, replaceSpaces: true };
const WITH_SPACES = { attempt: 0, replaceSpaces: false };

void test("sanitizes note titles for generated file names", () => {
  assert.equal(sanitizeFileStem(" Plan #1 | draft ", true), "Plan_1_draft");
  assert.equal(sanitizeFileStem(" Plan #1 | draft ", false), "Plan 1 draft");
  assert.equal(sanitizeFileStem("snake_case  name", false), "snake_case name");
  assert.equal(sanitizeFileStem("!!!", true), "Untitled");
});

void test("keeps combining marks, as in Hindi or in names from macOS", () => {
  assert.equal(sanitizeFileStem("हिन्दी नोट", false), "हिन्दी नोट");
  assert.equal(sanitizeFileStem("cafe\u0301 menu", true), "cafe\u0301_menu");
});

void test("keeps the letters of different languages, but not their punctuation", () => {
  for (const [title, name] of [
    ["会議のメモ、第3回「計画」", "会議のメモ_第3回_計画"],
    ["チーム・ミーティング\u3000時々", "チーム_ミーティング_時々"],
    // As macOS writes it.
    ["か\u3099くせい", "か\u3099くせい"],
    ["회의 메모", "회의_메모"],
    ["Straßenkarte: Zürich", "Straßenkarte_Zürich"],
    ["¿Qué hacer mañana?", "Qué_hacer_mañana"],
    ["Нататкі: «Вандроўка ў горы»", "Нататкі_Вандроўка_ў_горы"],
    ["Σημειώσεις ομάδας", "Σημειώσεις_ομάδας"],
    ["اجتماع الفريق", "اجتماع_الفريق"],
    ["שָׁלוֹם, בית־ספר", "שָׁלוֹם_בית_ספר"],
  ] as const) {
    assert.equal(sanitizeFileStem(title, true), name);
  }
});

void test("drops the invisible parts of emoji along with them", () => {
  assert.equal(sanitizeFileStem("Ideas ❤️", true), "Ideas");
  assert.equal(sanitizeFileStem("Plan 1️⃣", true), "Plan_1");
});

void test("keeps a long title whole if the file name fits", () => {
  assert.equal(
    buildFileStem(
      DEFAULT_FILE_NAME_TEMPLATE,
      { ...VALUES, title: "é".repeat(114) },
      WITH_UNDERSCORES
    ),
    `${"é".repeat(114)}-20261031143005123000`
  );
});

void test("cuts a long title only as much as needed, between characters", () => {
  // 250 bytes without the extension, 21 of them for "-20261031143005123000".
  assert.equal(
    buildFileStem(
      DEFAULT_FILE_NAME_TEMPLATE,
      { ...VALUES, title: `a${"я".repeat(126)}` },
      WITH_UNDERSCORES
    ),
    `a${"я".repeat(114)}-20261031143005123000`
  );
});

void test("doesn't cut a Japanese character in the middle", () => {
  // They take 3 bytes each, and rare ones 4 bytes and two places in a string.
  for (const [character, count] of [["会", 76], ["𠮷", 57]] as const) {
    assert.equal(
      buildFileStem(
        DEFAULT_FILE_NAME_TEMPLATE,
        { ...VALUES, title: character.repeat(80) },
        WITH_UNDERSCORES
      ),
      `${character.repeat(count)}-20261031143005123000`
    );
  }
});

void test("cuts a title by what is left of it without emoji and punctuation", () => {
  const stem = (title: string, isShort: boolean) =>
    buildFileStem("{title}", { ...VALUES, title }, { ...WITH_UNDERSCORES, isShort });
  assert.equal(stem("🎉 Plan 📌 ".repeat(24), true), `${"Plan_".repeat(23)}Plan`);
  assert.equal(stem("会議、".repeat(45), false), `${"会議_".repeat(35)}会`);
});

void test("cuts the longer of the title and the original name", () => {
  assert.equal(
    buildFileStem(
      "{title}-{original}",
      { ...VALUES, title: "x".repeat(250), original: "IMG_1234" },
      WITH_UNDERSCORES
    ),
    `${"x".repeat(241)}-IMG_1234`
  );
});

void test("cuts a title used several times so that the whole name fits", () => {
  assert.equal(
    buildFileStem(
      "{title}{title}{title}",
      { ...VALUES, title: "x".repeat(200) },
      WITH_UNDERSCORES
    ),
    "x".repeat(83 * 3)
  );
});

void test("leaves room for the number when a long name is taken", () => {
  assert.equal(
    buildFileStem(
      "{title}",
      { ...VALUES, title: "x".repeat(250) },
      { ...WITH_UNDERSCORES, attempt: 12 }
    ),
    `${"x".repeat(247)}_12`
  );
});

void test("keeps names from long titles within the 255 bytes file systems allow", () => {
  const stem = buildFileStem(
    DEFAULT_FILE_NAME_TEMPLATE,
    { ...VALUES, title: "Очень длинное название заметки ".repeat(10) },
    WITH_UNDERSCORES
  );
  assert.ok(Buffer.byteLength(`${stem}.avif`) <= 255);
});

void test("cuts names to 143 bytes for encrypted folders", () => {
  const short = { ...WITH_UNDERSCORES, isShort: true };
  const stem = (template: string, title: string) =>
    buildFileStem(template, { ...VALUES, title }, short);
  assert.equal(stem("{title}", "x".repeat(200)), "x".repeat(138));
  assert.equal(stem(DEFAULT_FILE_NAME_TEMPLATE, "会".repeat(80)), `${"会".repeat(39)}-20261031143005123000`);
  assert.equal(stem("{title}", "Team meeting"), "Team_meeting");
});

void test("cuts names to a number of characters", () => {
  const stem = (title: string, maxLength: number, isShort = false) =>
    buildFileStem(
      DEFAULT_FILE_NAME_TEMPLATE,
      { ...VALUES, title },
      { ...WITH_UNDERSCORES, isShort, maxLength }
    ).replace("-20261031143005123000", "");
  // 5 of them for the extension, and 21 for the date and the number.
  assert.equal(stem("x".repeat(250), 200), "x".repeat(174));
  assert.equal(stem("会".repeat(70), 60), "会".repeat(34));
  assert.equal(stem("𠮷".repeat(40), 60), "𠮷".repeat(17));
  assert.equal(stem("Team meeting", 60), "Team_meeting");
  // Too few even without the title.
  assert.equal(stem("x".repeat(250), 20), "x".repeat(229));
  assert.equal(stem("x".repeat(250), 20, true), "x".repeat(117));
});

void test("doesn't cut a title that would make the name no shorter", () => {
  // The rest of the template is too long by itself: for 143 bytes, and for 255.
  for (const length of [140, 300]) {
    const rest = "y".repeat(length);
    assert.equal(
      buildFileStem(`${rest}_{title}`, { ...VALUES, title: "Team" }, { ...WITH_UNDERSCORES, isShort: true }),
      `${rest}_Team`
    );
  }
});

void test("tells whether a file name fits everywhere", () => {
  assert.equal(isShortFileName(`${"x".repeat(138)}.avif`), true);
  assert.equal(isShortFileName(`${"x".repeat(139)}.avif`), false);
  assert.equal(isShortFileName(`${"é".repeat(70)}.avif`), false);
});

void test("builds the default name with milliseconds and a duplicate counter", () => {
  assert.equal(
    buildFileStem(DEFAULT_FILE_NAME_TEMPLATE, VALUES, WITH_UNDERSCORES),
    "Встреча_с_командой-20261031143005123000"
  );
  assert.equal(
    buildFileStem(DEFAULT_FILE_NAME_TEMPLATE, VALUES, { ...WITH_UNDERSCORES, attempt: 2 }),
    "Встреча_с_командой-20261031143005123002"
  );
});

void test("keeps spaces when asked", () => {
  assert.equal(
    buildFileStem(DEFAULT_FILE_NAME_TEMPLATE, VALUES, WITH_SPACES),
    "Встреча с командой-20261031143005123000"
  );
});

void test("appends a number when the template has no counter", () => {
  const template = "{date:YYYY-MM-DD} {title}";
  assert.equal(
    buildFileStem(template, VALUES, WITH_SPACES),
    "2026-10-31 Встреча с командой"
  );
  assert.equal(
    buildFileStem(template, VALUES, { ...WITH_SPACES, attempt: 1 }),
    "2026-10-31 Встреча с командой 1"
  );
  assert.equal(
    buildFileStem(template, VALUES, { ...WITH_UNDERSCORES, attempt: 1 }),
    "2026-10-31_Встреча_с_командой_1"
  );
});

void test("uses the original name and YYYY-MM-DD for a date without a format", () => {
  assert.equal(
    buildFileStem("{date}-{original}", VALUES, WITH_UNDERSCORES),
    "2026-10-31-Pasted_image_1"
  );
});

void test("replaces characters that can't be in file names or links", () => {
  assert.equal(
    buildFileStem("{date:HH:mm} a/b#c", VALUES, WITH_SPACES),
    "14-30 a-b-c"
  );
});

void test("keeps the original name and appends a number when it is taken", () => {
  assert.equal(keepFileStem("Pasted image 1", 0), "Pasted image 1");
  assert.equal(keepFileStem("Pasted image 1", 2), "Pasted image 1 2");
});

void test("falls back to Untitled for an empty name", () => {
  assert.equal(buildFileStem(" . ", VALUES, WITH_SPACES), "Untitled");
});

void test("finds variables the template doesn't support", () => {
  assert.equal(findUnknownVariable("{title}-{foo}"), "{foo}");
  assert.equal(findUnknownVariable("{Title}"), "{Title}");
  assert.equal(
    findUnknownVariable("{title}{original}{date}{date:YYYY [week] WW}{counter}"),
    null
  );
});

void test("takes a variable without its closing brace for an unknown one", () => {
  assert.equal(findUnknownVariable("{titl"), "{titl");
  assert.equal(findUnknownVariable("{title}-{date:YYYY"), "{date:YYYY");
  assert.equal(findUnknownVariable("{a{title}"), "{a");
});

void test("finds the variable being typed before the cursor", () => {
  assert.deepEqual(findPartialVariable("{title}-{da", 11), { start: 8, query: "da" });
  assert.deepEqual(findPartialVariable("{title", 6), { start: 0, query: "title" });
  assert.deepEqual(findPartialVariable("{", 1), { start: 0, query: "" });
  assert.equal(findPartialVariable("{title}-", 8), null);
  assert.equal(findPartialVariable("{title}", 0), null);
});

void test("suggests variables with date examples", () => {
  const suggestions = templateSuggestions(VALUES.formatDate);
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.variable),
    [
      "{title}",
      "{original}",
      "{counter}",
      "{date:YYYYMMDDHHmmssSSS}",
      "{date:YYYY-MM-DD}",
      "{date:YYYY-MM-DD HH-mm}",
    ]
  );
  assert.equal(suggestions[4]?.description, "2026-10-31");
});

void test("filters suggestions by what is typed after the brace", () => {
  const suggestions = templateSuggestions(VALUES.formatDate);
  assert.equal(filterTemplateSuggestions(suggestions, "").length, 6);
  assert.deepEqual(
    filterTemplateSuggestions(suggestions, "DATE:yyyy-").map((s) => s.variable),
    ["{date:YYYY-MM-DD}", "{date:YYYY-MM-DD HH-mm}"]
  );
  assert.deepEqual(filterTemplateSuggestions(suggestions, "date:HH"), []);
});

void test("inserts the chosen variable in place of the typed part", () => {
  assert.deepEqual(
    insertVariable("{title}-{da", { start: 8, query: "da" }, 11, "{date:YYYY-MM-DD}"),
    { value: "{title}-{date:YYYY-MM-DD}", cursor: 25 }
  );
  assert.deepEqual(
    insertVariable("{ti}-x", { start: 0, query: "ti" }, 3, "{title}"),
    { value: "{title}-x", cursor: 7 }
  );
  assert.deepEqual(
    insertVariable("{ti-{counter}", { start: 0, query: "ti" }, 3, "{title}"),
    { value: "{title}-{counter}", cursor: 7 }
  );
});
