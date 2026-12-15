# Development & Integration Plan

Schedule for the five project tracks (**Nov 28 – Dec 15, 2026**) followed by dedicated cross-branch integration and end-to-end testing (**Dec 16 – Dec 20, 2026**).

---

## 1. Per-Feature Development Schedule

| Feature | Branch | Owners | Start Date | End Date | Key Deliverables |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Agent Core (prompts, tools, backend)** | `main` | Helal Ashraf (Group Leader) | 2026-11-28 | 2026-12-03 | Core reasoning loop, system prompt rules, textbook ingestion & hybrid retrieval index, source citation verification, streaming HTTP server, and repo standards. |
| **Egyptian Dialect** | `feature/dialect` | Alaa Mohamed, Islam Mohamed, Mohamed Omar | 2026-11-28 | 2026-12-15 | Egyptian colloquial lexicon, transliteration rules, zero-dependency query cleaner with English-term protection, dialect reply tuning, and 100-sentence evaluation benchmark. |
| **UI** | `feature/ui` | Fares Haitham, Abdelrahman Mohamed | 2026-11-29 | 2026-12-15 | Responsive RTL/LTR web chat layout, live token streaming bubbles, fast/deep response mode toggle, connection status indicator, composer, and modal dialogs. |
| **Vision** | `feature/vision` | Mamdouh Khaled, Abdelrahman Sabry | 2026-12-01 | 2026-12-13 | Image preprocessing, two-pass bilingual optical character recognition, multi-page document upload and chunk indexing, visual diagram explanation, and evaluation scripts. |
| **Voice** | `feature/voice` | Ahmed Abdelhakim, Helal Ashraf | 2026-12-02 | 2026-12-15 | Local audio conversion and Arabic speech-to-text transcription module, `/api/transcribe` and cancellation endpoints, browser microphone recording UI, and audio test fixtures. |

---

## 2. Integration & Testing Days (Dec 16 – Dec 20, 2026)

| Day | Date | Phase | Owners | Planned Activities |
| :---: | :---: | :--- | :--- | :--- |
| **Day 1** | 2026-12-16 | Core + Dialect + UI Merge | Helal Ashraf, Abdelrahman Mohamed, Fares Haitham, Alaa Mohamed, Islam Mohamed, Mohamed Omar | Review and merge `feature/dialect` and `feature/ui` Pull Requests into `main`; verify RTL rendering, streaming responses, and colloquial Egyptian replies. |
| **Day 2** | 2026-12-17 | Voice + Vision Merge | Helal Ashraf, Abdelrahman Mohamed, Ahmed Abdelhakim, Mamdouh Khaled, Abdelrahman Sabry | Review and merge `feature/voice` and `feature/vision` Pull Requests into `main`; unify server routes, heavy-job concurrency locks, and multimodal composer controls. |
| **Day 3** | 2026-12-18 | End-to-End Multimodal Testing | All Team Members | Execute full user journeys across text chat, Egyptian dialect queries, spoken microphone input, slide/handwriting images, and uploaded course documents on `main`. |
| **Day 4** | 2026-12-19 | Accuracy & Latency Benchmarking | All Team Members | Complete remaining voice accuracy benchmarks (20-sentence WER/CER evaluation), verify low-memory stability, and resolve integration regressions. |
| **Day 5** | 2026-12-20 | Final QA & Release Sign-Off | Helal Ashraf (Group Leader), Abdelrahman Mohamed | Finalize documentation, verify clean installation from scratch, and tag the integrated release on `main`. |

---

## Related Documentation

- Feature overview: [`docs/FEATURES.md`](FEATURES.md)
- Implementation task checklist: [`docs/TASKS.md`](TASKS.md)
- Team & ownership: [`docs/TEAM.md`](TEAM.md)
