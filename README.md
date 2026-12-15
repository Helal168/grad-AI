# Grad AI Local Educational Agent

An intelligent, privacy-focused local educational AI agent engineered with **Node.js**, **Ollama**, and **Retrieval-Augmented Generation (RAG)**. The agent is designed to assist university students by understanding questions in Egyptian Arabic and English, grounding answers in academic textbooks and lecture materials, and operating entirely on local hardware with optional online fallbacks.

| [Features (`docs/FEATURES.md`)](docs/FEATURES.md) | [Schedule (`docs/PLAN.md`)](docs/PLAN.md) | [Task Checklist (`docs/TASKS.md`)](docs/TASKS.md) | [Team & Ownership (`docs/TEAM.md`)](docs/TEAM.md) |
| :---: | :---: | :---: | :---: |

---

## 🌟 Planned Features

The project is structured around four core feature tracks:

1. **Modern Web UI (`feature/ui`)**: Responsive, bi-directional (RTL/LTR) web chat interface with live streaming tokens, speed indicators, mode toggles, and status diagnostics.
2. **Egyptian Dialect Adaptation (`feature/dialect`)**: Tailored preprocessing, query normalization, and prompt tuning to support colloquial Egyptian Arabic academic queries naturally.
3. **Voice Integration (`feature/voice`)**: Local speech-to-text (STT) and voice query processing, allowing students to speak questions naturally and receive voice or streaming responses.
4. **Document & Slide Vision (`feature/vision`)**: Multimodal document understanding allowing students to upload lecture slides, textbook pages, equations, and photos for automated explanation and Q&A.

Detailed roadmaps and acceptance criteria are documented in [`docs/features/`](docs/features/), and feature ownership, branches, and current status are tracked in [`docs/TEAM.md`](docs/TEAM.md).

---

## 📋 Requirements & Prerequisites

1. **Node.js**: v18.0.0 or higher
2. **Ollama**: Installed and running locally at `http://localhost:11434`
3. **Ollama Models**:
   ```bash
   # Primary conversational models
   ollama pull qwen3.5:2b
   ollama pull qwen3.5:4b

   # Dense vector embedding model for RAG
   ollama pull bge-m3
   ```

---

## 🚀 Setup & Installation

1. **Clone the repository:**
   ```bash
   git clone <repo-url>
   cd agent
   ```

2. **Install Node.js dependencies:**
   ```bash
   npm install
   ```

3. **Verify Ollama is running:**
   ```bash
   curl http://localhost:11434/api/tags
   ```

---

## 📚 Adding Books & Running the Ingestion Pipeline

The agent grounds its knowledge in course materials stored in `data/college/`. For copyright reasons, original textbooks and precomputed embeddings are not included in the repository.

1. **Add your textbooks or slides:**
   Place PDF files into the `data/college/` directory:
   ```text
   data/college/
   ├── CS433-Selected-Topics-in-AI.pdf
   ├── Data_Science.pdf
   └── Internet_of_Things.pdf
   ```

2. **Run the ingestion script:**
   ```bash
   npm run ingest
   # or: node src/ingest.mjs
   ```
   This will:
   - Extract text chunks from all PDFs into `data/college/index.json`.
   - Compute dense vector embeddings using `bge-m3` and save them to `data/college/embeddings.f32` and `data/college/embeddings.json`.

3. **Recompute embeddings only (optional):**
   ```bash
   node src/ingest.mjs --embed-only
   ```

For more details, see [`data/college/README.md`](data/college/README.md).

---

## 💻 Running the Application

### 1. Web Chat Interface (Recommended)
Start the local HTTP server:
```bash
npm start
# or: node src/server.mjs
```
Open [http://localhost:3000](http://localhost:3000) in your web browser.

### 2. Interactive Terminal Chat
Chat directly with the agent inside your terminal:
```bash
npm run chat
# or: node src/agent.mjs
```
Type `/bye` to exit.

### 3. Evaluation Benchmarks
Run automated test batches against evaluation question sets:
```bash
# Run default benchmark set (eval/questions/questions.txt)
npm run test:batch

# Run custom question file
node src/agent.mjs --file eval/questions/questions2.txt
```
Evaluation reports are saved to `eval/outputs/`.

---

## ⚙️ Configuration & Environment Variables

Create an optional `.env` file in the root directory to customize behavior:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | Port for the local HTTP server |
| `HOST` | `127.0.0.1` | Server host binding (`0.0.0.0` for local network access) |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama API endpoint |
| `OLLAMA_MODEL` | `qwen3.5:2b` | Default chat model (`qwen3.5:2b` or `qwen3.5:4b`) |
| `EMBED_MODEL` | `bge-m3` | Embedding model for semantic search |
| `GEMINI_API_KEY` | *(empty)* | Optional Gemini API key for fallback on out-of-scope questions |
| `GEMINI_MODEL` | `gemini-3.5-flash` | Gemini model used when fallback is enabled |

---

## 📁 Folder Structure

```text
agent/
├── package.json               # Project manifest, scripts, and dependencies
├── package-lock.json          # Dependency lockfile
├── .gitignore                 # Git ignore rules (node_modules, .env, data/college books)
├── CONTRIBUTING.md            # Contribution guidelines, branch rules, and PR workflow
├── README.md                  # Main project documentation
│
├── .github/                   # GitHub templates
│   └── pull_request_template.md
│
├── src/                       # Application source code
│   ├── agent.mjs              # Agent decision engine, BM25 & vector search, Ollama runner
│   ├── server.mjs             # Native HTTP server & streaming SSE API
│   ├── ingest.mjs             # PDF text extraction & bge-m3 embedding indexing pipeline
│   ├── dialect/               # Egyptian/Arabic dialect modules & text cleaner
│   │   └── README.md
│   ├── voice/                 # Speech-to-text and voice pipeline integration
│   │   └── README.md
│   └── vision/                # Document/slide vision understanding pipeline
│       └── README.md
│
├── data/                      # Data storage
│   ├── data.json              # Mock database records
│   ├── lecture.txt            # Lecture notes for testing
│   └── college/               # College course materials & RAG index
│       ├── .gitkeep           # Preserves directory in git
│       ├── README.md          # Guide for adding textbooks and running ingest
│       ├── *.pdf              # (Gitignored) Course textbooks
│       ├── index.json         # (Gitignored) Extracted chunk index
│       ├── embeddings.f32     # (Gitignored) Dense float32 vector embeddings
│       └── embeddings.json    # (Gitignored) Vector index metadata
│
├── eval/                      # Evaluation suite
│   ├── questions/             # Benchmark test question sets
│   └── outputs/               # Benchmark execution logs and performance metrics
│
├── public/                    # Web frontend assets
│   └── index.html             # Chat UI implementation
│
├── docs/                      # Project documentation
│   ├── FEATURES.md            # Core and feature track descriptions
│   ├── PLAN.md                # Per-feature schedule and integration/testing days
│   ├── TASKS.md               # Implementation checklist verified against repo state
│   ├── TEAM.md                # Team roster, leadership, and branch ownership
│   ├── README-legacy.txt      # Legacy setup notes
│   └── features/              # Feature specifications and acceptance criteria
│       ├── ui.md              # Modern Web UI specification
│       ├── dialect.md         # Egyptian Dialect specification
│       ├── voice.md           # Voice integration specification
│       └── vision.md          # Document & Slide vision specification
│
└── archive/                   # Archived historical backups
```

---

## 🔀 Branch Workflow & Development

We enforce a structured Git branching workflow:
- `main`: Stable, production-ready codebase.
- Feature branches (`feature/*`): Independent development tracks branched off `main`:
  - `feature/ui`: Web frontend improvements and streaming UI.
  - `feature/dialect`: Egyptian Arabic query normalization and response tuning.
  - `feature/voice`: Voice input and speech-to-text pipeline.
  - `feature/vision`: Slide and image multimodal recognition.
- All feature additions merge back into `main` exclusively through Pull Requests with code review and test verification.

For complete guidelines, see [`CONTRIBUTING.md`](CONTRIBUTING.md).
