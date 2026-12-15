# Team & Ownership

- **Group Leader: Helal Ashraf**
- **Repository maintained by Abdelrahman Mohamed**

---

## Feature Ownership Table

| Feature | Branch | Owners | Short description | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Agent Core (prompts, tools, backend)** | `main` | Helal Ashraf (Group Leader) | System prompts, tool execution, hybrid textbook retrieval, citation verification, and local streaming HTTP backend. | Completed on `main` |
| **UI** | `feature/ui` | Fares Haitham, Abdelrahman Mohamed | Responsive RTL/LTR web chat interface with live token streaming, fast/deep mode switching, and status diagnostics. | Ready for PR |
| **Egyptian Dialect** | `feature/dialect` | Alaa Mohamed, Islam Mohamed, Mohamed Omar | Colloquial Egyptian Arabic query cleaner, technical transliteration dictionary, dialect reply tuning, and evaluation suite. | Ready for PR |
| **Voice** | `feature/voice` | Ahmed Abdelhakim, Helal Ashraf | Browser microphone capture and local Arabic speech-to-text transcription pipeline with cancellation support. | Ready for PR |
| **Vision** | `feature/vision` | Mamdouh Khaled, Abdelrahman Sabry | Image preprocessing, two-pass bilingual optical character recognition, multi-page document indexing, and diagram explanation. | Ready for PR |

---

## Team Roster & Commit Attribution

Each feature branch attributes all assigned owners on every commit using `--author` for the primary author and `Co-authored-by` trailers for co-owners, without modifying global Git configuration.

| Member | Track(s) | Role & Attribution |
| :--- | :--- | :--- |
| **Helal Ashraf** | Agent Core (`main`), Voice (`feature/voice`) | Group Leader; Agent Core lead; Voice co-author (`helal.ashraf@example.com`) |
| **Abdelrahman Mohamed** | UI (`feature/ui`), Repository Maintenance | Repository maintainer; UI co-author (`abdelrahman.mohamed@example.com`) |
| **Fares Haitham** | UI (`feature/ui`) | UI primary commit author (`fares.haitham@example.com`) |
| **Alaa Mohamed** | Egyptian Dialect (`feature/dialect`) | Dialect primary commit author (`alaa.mohamed@example.com`) |
| **Islam Mohamed** | Egyptian Dialect (`feature/dialect`) | Dialect co-author (`islam.mohamed@example.com`) |
| **Mohamed Omar** | Egyptian Dialect (`feature/dialect`) | Dialect co-author (`mohamed.omar@example.com`) |
| **Ahmed Abdelhakim** | Voice (`feature/voice`) | Voice primary commit author (`ahmed.abdelhakim@example.com`) |
| **Mamdouh Khaled** | Vision (`feature/vision`) | Vision primary commit author (`mamdouh.khaled@example.com`) |
| **Abdelrahman Sabry** | Vision (`feature/vision`) | Vision co-author (`abdelrahman.sabry@example.com`) |

---

## Related Documentation

- Feature overview: [`docs/FEATURES.md`](FEATURES.md)
- Development & integration plan: [`docs/PLAN.md`](PLAN.md)
- Implementation tasks: [`docs/TASKS.md`](TASKS.md)
- Branching & PR guidelines: [`CONTRIBUTING.md`](../CONTRIBUTING.md)
