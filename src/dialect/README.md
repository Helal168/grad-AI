# Egyptian Dialect Cleaner (`src/dialect/`)

Zero-dependency preprocessing pipeline for colloquial Egyptian Arabic academic queries:

- `dictionary.mjs`: Arabic-script technical transliterations (`TRANSLITERATION_ENTRIES`) and common Egyptian colloquial words/phrases (`DIALECT_WORD_ENTRIES`).
- `cleaner.mjs`: `cleanDialect(text)` normalizer that protects Latin technical identifiers verbatim, expands attached imperative `+لي/+ني` forms, resolves exam-context future verbs (`هيجي`/`هتيجي` → `سيأتي`), and applies dictionary rules.
