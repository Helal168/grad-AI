# Team & Feature Ownership

This document tracks feature ownership, dedicated Git branches, commit attribution, and delivery status across the **Grad AI Local Educational Agent** project.

| Feature | Branch | Owners | Short description | Status |
| :--- | :--- | :--- | :--- | :--- |
| **UI** | `feature/ui` | Fares Haitham, Abdelrahman Mohamed | Responsive RTL/LTR React + Vite chat interface with live token streaming, speed/accuracy modes, and status diagnostics. | Ready for PR |
| **Egyptian Dialect** | `feature/dialect` | Alaa Mohamed, Islam Mohamed, Mohamed Omar | Zero-dependency Egyptian Arabic query cleaner, technical transliteration dictionary, colloquial reply tuning, and evaluation suite. | Ready for PR |
| **Voice** | `feature/voice` | Ahmed Abdelhakim, Helal Ashraf | Browser microphone capture and local Arabic speech-to-text pipeline powered by FFmpeg and Whisper CLI with cancellation support. | Ready for PR |
| **Vision** | `feature/vision` | Mamdouh Khaled, Abdelrahman Sabry | Two-pass Tesseract.js bilingual OCR, image preprocessing, and local PDF upload, indexing, and diagram explanation. | Ready for PR |

---

## Commit Attribution Convention

Each feature branch attributes all team members on every commit without altering global Git configuration:
- **Author (`--author`)**: First listed owner (`First Last <first.last@example.com>`).
- **Co-author trailer(s)**: Remaining owner(s) included via `Co-authored-by: First Last <first.last@example.com>`.
- **Commit style**: Conventional Commits scoped to the feature (`feat(ui): ...`, `feat(dialect): ...`, `feat(voice): ...`, `feat(vision): ...`).

For feature specifications and acceptance criteria, see [`docs/features/`](features/). For branching and Pull Request guidelines, see [`CONTRIBUTING.md`](../CONTRIBUTING.md).
