# Project Tasks & Checklist

Task tracking across all five tracks. Tasks are marked `[x]` **only** when their implementation code or commits already exist in the repository (`main` or the corresponding `feature/*` branch); unimplemented or pending integration items remain `[ ]`.

---

## Task Table

| Task | Feature | Owners | Status |
| :--- | :--- | :--- | :---: |
| Reorganize project folder structure, `.gitignore`, and contribution guidelines | Agent Core | Helal Ashraf | `[x]` Done |
| Build textbook text extraction, chunking, and dense embedding ingestion pipeline (`src/ingest.mjs`) | Agent Core | Helal Ashraf | `[x]` Done |
| Implement core reasoning loop, system prompts, hybrid retrieval, and citation verification (`src/agent.mjs`) | Agent Core | Helal Ashraf | `[x]` Done |
| Build local HTTP server with live streaming chat and status endpoints (`src/server.mjs`) | Agent Core | Helal Ashraf | `[x]` Done |
| Set up frontend build configuration and responsive RTL/LTR design system (`src/client/styles.css`) | UI | Fares Haitham, Abdelrahman Mohamed | `[x]` Done |
| Implement header with connection diagnostics, model dropdown, and fast/deep mode switch (`Header.jsx`) | UI | Fares Haitham, Abdelrahman Mohamed | `[x]` Done |
| Build welcome hero, prompt suggestion cards, and streaming markdown message bubbles (`WelcomeHero.jsx`, `ChatMessages.jsx`) | UI | Fares Haitham, Abdelrahman Mohamed | `[x]` Done |
| Add auto-resizing chat composer, attachment modals, and static bundle serving (`Composer.jsx`, `Modals.jsx`, `App.jsx`) | UI | Fares Haitham, Abdelrahman Mohamed | `[x]` Done |
| Create Egyptian colloquial lexicon and technical transliteration dictionary (`src/dialect/dictionary.mjs`) | Egyptian Dialect | Alaa Mohamed, Islam Mohamed, Mohamed Omar | `[x]` Done |
| Implement zero-dependency Egyptian dialect query cleaner preserving English technical terms (`src/dialect/cleaner.mjs`) | Egyptian Dialect | Alaa Mohamed, Islam Mohamed, Mohamed Omar | `[x]` Done |
| Integrate input dialect detection and colloquial Egyptian reply tuning in the agent (`src/agent.mjs`) | Egyptian Dialect | Alaa Mohamed, Islam Mohamed, Mohamed Omar | `[x]` Done |
| Expand Egyptian test set (100 sentences) and run automated before/after evaluation benchmark (`eval/dialect-eval.mjs`) | Egyptian Dialect | Alaa Mohamed, Islam Mohamed, Mohamed Omar | `[x]` Done |
| Implement local audio conversion and Arabic speech-to-text transcription module (`src/voice/transcribe.mjs`) | Voice | Ahmed Abdelhakim, Helal Ashraf | `[x]` Done |
| Expose `/api/transcribe` and `/api/transcribe/cancel` endpoints with concurrency guards (`src/server.mjs`) | Voice | Ahmed Abdelhakim, Helal Ashraf | `[x]` Done |
| Build browser microphone capture UI, live recording timer, and audio test fixtures (`public/index.html`, `eval/test.wav`) | Voice | Ahmed Abdelhakim, Helal Ashraf | `[x]` Done |
| Curate 20-sentence Egyptian spoken benchmark set and record formal WER/CER accuracy report | Voice | Ahmed Abdelhakim, Helal Ashraf | `[ ]` Pending |
| Add optional spoken audio response synthesis (text-to-speech playback) | Voice | Ahmed Abdelhakim, Helal Ashraf | `[ ]` Pending |
| Implement adaptive image preprocessing and two-pass bilingual optical character recognition (`src/vision/`) | Vision | Mamdouh Khaled, Abdelrahman Sabry | `[x]` Done |
| Build multi-page document upload, page extraction, chunk indexing, and page preview API (`src/pdf/`) | Vision | Mamdouh Khaled, Abdelrahman Sabry | `[x]` Done |
| Add visual diagram explanation pipeline and interactive document management modal (`src/pdf/diagram.mjs`, `PdfModal.jsx`) | Vision | Mamdouh Khaled, Abdelrahman Sabry | `[x]` Done |
| Create slide, notes, handwriting, and document evaluation scripts and test fixtures (`eval/vision-eval.mjs`, `eval/pdf-eval.mjs`) | Vision | Mamdouh Khaled, Abdelrahman Sabry | `[x]` Done |
| Merge `feature/ui`, `feature/dialect`, `feature/voice`, and `feature/vision` Pull Requests into `main` | Agent Core | Helal Ashraf, Abdelrahman Mohamed | `[ ]` Pending |
| Execute full end-to-end multimodal regression testing across all integrated tracks on `main` | Agent Core | Helal Ashraf, Abdelrahman Mohamed | `[ ]` Pending |

---

## Progress Summary

| Feature | Completed | Total | Current Branch State |
| :--- | :---: | :---: | :--- |
| **Agent Core (prompts, tools, backend)** | 4 | 6 | Core committed on `main`; final PR merges & integrated QA pending |
| **UI** | 4 | 4 | Committed on `feature/ui` |
| **Egyptian Dialect** | 4 | 4 | Committed on `feature/dialect` |
| **Voice** | 3 | 5 | Core STT & mic UI committed on `feature/voice`; 20-sentence WER benchmark & TTS pending |
| **Vision** | 4 | 4 | Committed on `feature/vision` |
| **Total** | **19** | **23** | **83% complete** |

---

## Related Documentation

- Feature overview: [`docs/FEATURES.md`](FEATURES.md)
- Development & integration schedule: [`docs/PLAN.md`](PLAN.md)
- Team & ownership: [`docs/TEAM.md`](TEAM.md)
