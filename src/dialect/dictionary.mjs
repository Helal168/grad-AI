// Small Egyptian dialect & Arabic-script transliteration dictionary (zero dependencies).
// Multi-word phrases are listed before single-word entries.

/**
 * Arabic-script transliterations of English technical/academic terms -> English.
 * Each entry: { pattern: RegExp (body without boundaries), replacement: string }
 */
export const TRANSLITERATION_ENTRIES = [
  { pattern: /(?:ال)?داتا\s+ستركتشر/u, replacement: "Data Structure" },
  { pattern: /(?:ال)?ديد\s*لاين/u, replacement: "deadline" },
  { pattern: /(?:ال)?س[ي]?كشن/u, replacement: "section" },
  { pattern: /(?:ال)?فاينال/u, replacement: "final exam" },
];

/**
 * Common Egyptian dialect words/phrases -> Modern Standard Arabic equivalents.
 * Optional single-letter proclitics (e.g. ب/و/ف) can be preserved when `allowProclitic` is true.
 */
export const DIALECT_WORD_ENTRIES = [
  { pattern: /لحد\s+[اإ]متى/u, replacement: "حتى متى", allowProclitic: false },
  { pattern: /ربنا\s+يخليك/u, replacement: "أطال الله عمرك", allowProclitic: false },
  { pattern: /[أا]نهي/u, replacement: "أي", allowProclitic: true },
  { pattern: /اتلخبطت/u, replacement: "اختلط عليّ", allowProclitic: true },
  { pattern: /النقط/u, replacement: "النقاط", allowProclitic: true },
  { pattern: /نقط/u, replacement: "نقاط", allowProclitic: false },
];
