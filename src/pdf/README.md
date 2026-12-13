# Local PDF Ingestion, OCR Merge & On-Demand Diagram Explanation (`src/pdf/`)

100% local PDF upload pipeline engineered for **8 GB RAM, CPU-only** hardware.

## Pipeline Overview

1. **Per-Page Native Extraction & Visual Inspection (`extract.mjs`)**:
   - Uses `pdfjs-dist` (`standard_fonts` + `cmaps`) with Unicode `NFKC` normalization for Arabic/English text.
   - Scans `page.getOperatorList()` with a PDF Current Transformation Matrix (CTM) stack to distinguish substantial embedded images/diagrams from small decorative logos, and counts vector drawing ops for flowcharts/graphs.
2. **Selective Two-Pass Tesseract OCR & Per-Page Merge (`ingest.mjs` + `extract.mjs`)**:
   - Only pages with sparse/garbled native text (`< 80` chars) or substantial embedded raster images are queued for OCR.
   - Unloads Ollama models first (`unloadOllama`), opens **one reusable `tesseract.js` (`ara+eng`) worker**, renders one page at a time via `@napi-rs/canvas` (zero Poppler/Ghostscript binaries), merges native + OCR text per page with line-level deduplication, and terminates the worker before embedding.
3. **Chunking & Dense Embeddings (`ingest.mjs` + `src/rag/chunker.mjs`)**:
   - Chunks merged per-page text while preserving exact 1-based page numbers (`{ docId, book, page, source, text }`).
   - Embeds sequentially in small CPU-friendly batches (`BATCH = 4` on <=9 GB hosts) via Ollama `bge-m3` and persists under `data/uploads/<docId>/`.
4. **On-Demand Diagram Explanation (`diagram.mjs`)**:
   - Never runs automatically during upload.
   - Triggered per page via `POST /api/pdf/:id/explain-diagram`. Renders only that page (`768px` max dimension), unloads other Ollama models, streams `qwen3.5:2b` (`num_ctx: 2048`) grounded with the page's extracted text, caches the result in `meta.json`, and indexes a `"diagram"` chunk into the PDF's `bge-m3` vectors.

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `MAX_PDF_BYTES` | `26214400` (25 MB) | Max uploaded PDF size |
| `MAX_PDF_PAGES` | `50` | Max total pages per uploaded PDF |
| `MAX_OCR_PAGES` | `20` | Max pages sent to Tesseract OCR per PDF |
| `PDF_OCR_MAX_DIM` | `1280` | Max rendered px dimension for OCR |
| `PDF_DIAGRAM_MAX_DIM` | `768` | Max rendered px dimension for Vision diagram explanation |
| `DIAGRAM_VISION_MODEL` | `qwen3.5:2b` | Local Ollama vision model for on-demand diagram explanation |
| `DIAGRAM_NUM_CTX` | `2048` | Context cap for vision calls to bound KV-cache RAM |
| `EMBED_KEEP_ALIVE` | `2m` (<=9 GB RAM) / `15m` | Ollama `keep_alive` for `bge-m3` |
| `TESSERACT_CACHE_DIR` | `data/models/tesseract` | Persistent local cache for `ara`/`eng` traineddata |
