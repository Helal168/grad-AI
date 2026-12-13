// Plain-JS Egyptian dialect cleaner for study & casual queries (zero dependencies).
// 1. Isolates Latin-script terms so they are never altered.
// 2. Expands attached imperative+"li"/"ni" forms into split MSA forms.
// 3. Maps exam-context future verbs ("هيجي"/"هتيجي") to "سيأتي".
// 4. Applies transliteration & common dialect dictionary entries.

import { DIALECT_WORD_ENTRIES, TRANSLITERATION_ENTRIES } from "./dictionary.mjs";

const EXAM_CONTEXT_RE =
  /(?:امتحان(?:ات)?|فاينال|ميدترم|كويز|اختبار(?:ات)?|سؤال|أسئلة|اسئلة|مسألة|مسائل|درج(?:ة|ات)|منهج|تقييم|\b(?:exam|final|midterm|quiz|test)\b)/i;

const AR_BOUNDARY_START = "(?<![\\p{Script=Arabic}])";
const AR_BOUNDARY_END = "(?![\\p{Script=Arabic}])";

function buildBoundaryRule(pattern, replacement, procliticClass = "[وف]") {
  const prefixGroup = procliticClass ? `(${procliticClass})?` : "";
  const re = new RegExp(
    `${AR_BOUNDARY_START}${prefixGroup}(?:${pattern.source})${AR_BOUNDARY_END}`,
    "gu"
  );
  return [
    re,
    procliticClass ? (_, prefix) => `${prefix ?? ""}${replacement}` : replacement,
  ];
}

const IMPERATIVE_RULES = [
  // Negated "ما تشرحليش" / "متشرحليش"
  [/(?:ما\s+ت|مت)شرحليش/u, "لا تشرح لي"],
  // Imperative + "لي" / "ني" ("lakhasli" style)
  [/لخّ?صلي/u, "لخص لي"],
  [/اشرحلي/u, "اشرح لي"],
  [/تشرحلي/u, "تشرح لي"],
  [/قولّ?ي/u, "قل لي"],
  [/هاتلي/u, "هات لي"],
  [/فهّ?مني/u, "اشرح لي"],
  [/وضّ?حلي/u, "وضح لي"],
  [/قارنلي/u, "قارن لي"],
  [/ادّ?يني/u, "أعطني"],
  [/تدّ?يني/u, "تعطيني"],
  [/صحّ?حلي/u, "صحح لي"],
  [/تصحّ?حلي/u, "تصحح لي"],
  [/تترجملي/u, "تترجم لي"],
  [/ترجملي/u, "ترجم لي"],
  [/تقترحلي/u, "تقترح لي"],
  [/اقترحلي/u, "اقترح لي"],
  [/بتحكيلي/u, "تحكي لي"],
  [/تحكيلي/u, "تحكي لي"],
  [/احكيلي/u, "احك لي"],
  [/طالعلي/u, "يظهر لي"],
  [/اكتبلي/u, "اكتب لي"],
  [/تكتبلي/u, "تكتب لي"],
  [/احسبلي/u, "احسب لي"],
  [/تحسبلي/u, "تحسب لي"],
  [/فسّ?رلي/u, "فسر لي"],
  [/تفسّ?رلي/u, "تفسر لي"],
  [/اختصرلي/u, "اختصر لي"],
  [/تختصرلي/u, "تختصر لي"],
  [/بسّ?طلي/u, "بسط لي"],
  [/تبسّ?طلي/u, "تبسط لي"],
  [/رتّ?بلي/u, "رتب لي"],
  [/راجعلي/u, "راجع لي"],
  [/تراجعلي/u, "تراجع لي"],
  [/اعمللي/u, "اعمل لي"],
  [/تعمللي/u, "تعمل لي"],
  [/ابعتلي/u, "أرسل لي"],
  [/تبعتلي/u, "ترسل لي"],
  [/دوّ?رلي/u, "ابحث لي"],
].map(([re, rep]) => buildBoundaryRule(re, rep, "[وف]"));

const EXAM_COME_RE = new RegExp(
  `${AR_BOUNDARY_START}([وف])?(?:هيجي|هتيجي)${AR_BOUNDARY_END}`,
  "gu"
);

const DICTIONARY_RULES = [
  ...TRANSLITERATION_ENTRIES.map(({ pattern, replacement }) =>
    buildBoundaryRule(pattern, replacement, null)
  ),
  ...DIALECT_WORD_ENTRIES.map(({ pattern, replacement, allowProclitic }) =>
    buildBoundaryRule(pattern, replacement, allowProclitic ? "[بوفل]" : null)
  ),
];

/**
 * Clean Egyptian dialect input before sending to the LLM while preserving
 * all Latin-script terms verbatim.
 * @param {string} text
 * @returns {string}
 */
export function cleanDialect(text) {
  if (typeof text !== "string" || !text.trim()) return text ?? "";

  // 1. Protect Latin-script terms/identifiers verbatim with private-use placeholders.
  const latinTokens = [];
  let work = text.replace(/[A-Za-z][A-Za-z0-9._-]*/g, (match) => {
    const idx = latinTokens.length;
    latinTokens.push(match);
    return `\uE000${idx}\uE001`;
  });

  // 2. Expand imperative+"li"/"ni" forms into split MSA forms.
  for (const [pattern, replacement] of IMPERATIVE_RULES) {
    work = work.replace(pattern, replacement);
  }

  // 3. Map "هيجي"/"هتيجي" to "سيأتي" when the sentence is in an exam context.
  if (EXAM_CONTEXT_RE.test(text)) {
    work = work.replace(EXAM_COME_RE, (_, prefix) => `${prefix ?? ""}سيأتي`);
  }

  // 4. Apply Arabic-script transliteration and common dialect dictionary rules.
  for (const [pattern, replacement] of DICTIONARY_RULES) {
    work = work.replace(pattern, replacement);
  }

  // 5. Restore Latin-script terms unchanged.
  return work.replace(/\uE000(\d+)\uE001/g, (_, i) => latinTokens[Number(i)]);
}

export default cleanDialect;
