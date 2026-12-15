# Project Features

An overview of the five core architectural tracks powering the local bilingual educational assistant. Every track is designed to run locally on student hardware while grounding answers in academic course materials.

| # | Feature | Branch | Owners | Summary |
| :---: | :--- | :--- | :--- | :--- |
| 1 | **Agent Core (prompts, tools, backend)** | `main` | Helal Ashraf (Group Leader) | Central reasoning loop, system prompt rules, tool invocation, hybrid textbook retrieval, citation formatting, and streaming HTTP backend. |
| 2 | **UI** | `feature/ui` | Fares Haitham, Abdelrahman Mohamed | Responsive bidirectional (RTL/LTR) web chat interface with live token streaming, speed/accuracy mode toggles, and status diagnostics. |
| 3 | **Egyptian Dialect** | `feature/dialect` | Alaa Mohamed, Islam Mohamed, Mohamed Omar | Colloquial Egyptian Arabic query normalization, technical transliteration mapping, dialect-matched reply tuning, and evaluation suite. |
| 4 | **Voice** | `feature/voice` | Ahmed Abdelhakim, Helal Ashraf | Browser microphone audio capture, local Arabic and bilingual speech-to-text transcription with cancellation, and voice-to-query input flow. |
| 5 | **Vision** | `feature/vision` | Mamdouh Khaled, Abdelrahman Sabry | Image preprocessing, two-pass bilingual optical character recognition, multi-page document upload and indexing, and diagram explanation. |

---

## Feature Descriptions

### 1. Agent Core (prompts, tools, backend)
- **Owner:** Helal Ashraf (Group Leader)
- **Branch:** `main`
- **Description:** Coordinates the core conversational decision loop, system prompt construction, tool definitions, and automated citation verification. Indexes academic textbooks into structured text chunks and dense vector embeddings, retrieves relevant passages through hybrid semantic and keyword search, and serves live token-streamed answers over a local HTTP backend.

### 2. UI
- **Owners:** Fares Haitham, Abdelrahman Mohamed
- **Branch:** `feature/ui`
- **Description:** Delivers a responsive, accessible web chat experience tailored for mixed Arabic (right-to-left) and English (left-to-right) technical conversations. Supports real-time token streaming, collapsible retrieval inspection, fast versus detailed response mode switching, local model selection, connection diagnostics, and multimodal attachment dialogs.

### 3. Egyptian Dialect
- **Owners:** Alaa Mohamed, Islam Mohamed, Mohamed Omar
- **Branch:** `feature/dialect`
- **Description:** Adapts the assistant to natural colloquial Egyptian Arabic student questions without sacrificing technical rigor. Cleans and normalizes informal phrases and Arabic-script technical transliterations while protecting English technical identifiers verbatim, detects the student's input dialect to reply in matching colloquial Egyptian, formal Arabic, or English, and measures quality across a curated benchmark set.

### 4. Voice
- **Owners:** Ahmed Abdelhakim, Helal Ashraf
- **Branch:** `feature/voice`
- **Description:** Enables hands-free spoken questions in Egyptian Arabic and mixed Arabic/English academic terminology. Captures audio directly in the browser with a live recording timer and cancellation controls, converts and transcribes speech locally with automatic memory management for constrained hardware, and populates the chat composer for review or submission.

### 5. Vision
- **Owners:** Mamdouh Khaled, Abdelrahman Sabry
- **Branch:** `feature/vision`
- **Description:** Allows students to ask questions directly about visual and multi-page study materials, including lecture slides, textbook pages, formulas, and handwritten notes. Applies adaptive image preprocessing and two-pass bilingual optical character recognition, indexes uploaded documents page by page for targeted retrieval, and generates structured explanations of visual diagrams.

---

## Related Documentation

- Detailed feature specifications: [`docs/features/`](features/)
- Schedule & milestones: [`docs/PLAN.md`](PLAN.md)
- Implementation checklist: [`docs/TASKS.md`](TASKS.md)
- Team & ownership: [`docs/TEAM.md`](TEAM.md)
