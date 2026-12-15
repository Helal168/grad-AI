import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Check,
  FileText,
  Image as ImageIcon,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { renderMarkdown } from "../utils/markdown";
import {
  DEFAULT_MAX_PDF_BYTES,
  deletePdf,
  explainPdfDiagramStream,
  getPdfPagePreviewUrl,
  uploadPdfStream,
} from "../utils/pdf";

const STAGE_LABELS = {
  extract: "قراءة صفحات الـ PDF",
  ocr: "قراءة الصفحات المصوّرة (Tesseract OCR)",
  chunk: "تقسيم النصوص مع حفظ أرقام الصفحات",
  embed: "بناء الفهرس الدلالي (bge-m3)",
};

const SOURCE_LABELS = {
  text: "نص رقمي",
  ocr: "OCR",
  merged: "نص + OCR",
  empty: "فارغة",
};

function formatBytes(bytes) {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function PdfModal({
  open,
  onClose,
  docs = [],
  activeDocIds = [],
  onToggleActiveDoc,
  onDocUploaded,
  onDocUpdated,
  onDocDeleted,
  onAskAboutPage,
  initialFocus = null, // { docId, page } | null
  pdfLimits = null,
  visionModel = "qwen3.5:2b",
}) {
  const fileInRef = useRef(null);
  const uploadAbortRef = useRef(null);
  const diagAbortRef = useRef(null);

  const [tab, setTab] = useState("upload"); // "upload" | "manage"
  const [dragOver, setDragOver] = useState(false);

  // Upload ingestion state
  const [uploading, setUploading] = useState(false);
  const [uploadFileName, setUploadFileName] = useState("");
  const [progress, setProgress] = useState(null); // { stage, current, total, page, detail }
  const [uploadWarnings, setUploadWarnings] = useState([]);
  const [uploadError, setUploadError] = useState("");

  // Document & diagram browser state
  const [selectedDocId, setSelectedDocId] = useState(null);
  const [selectedPage, setSelectedPage] = useState(1);
  const [visualsOnly, setVisualsOnly] = useState(false);
  const [diagramPrompt, setDiagramPrompt] = useState("");
  const [explaining, setExplaining] = useState(false);
  const [diagramStatus, setDiagramStatus] = useState("");
  const [diagramText, setDiagramText] = useState("");
  const [diagramError, setDiagramError] = useState("");
  const [deletingId, setDeletingId] = useState(null);

  const maxBytes = pdfLimits?.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  const maxPages = pdfLimits?.maxPages ?? 50;
  const maxOcrPages = pdfLimits?.maxOcrPages ?? 20;

  // Sync modal opening target (either focus a specific doc/page or show upload/manage appropriately)
  useEffect(() => {
    if (!open) {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      diagAbortRef.current?.abort();
      diagAbortRef.current = null;
      setUploading(false);
      setExplaining(false);
      setDragOver(false);
      setUploadError("");
      setDiagramError("");
      return;
    }

    if (initialFocus?.docId) {
      setTab("manage");
      setSelectedDocId(initialFocus.docId);
      setSelectedPage(initialFocus.page || 1);
      setVisualsOnly(false);
      setDiagramPrompt("");
      setDiagramError("");
      setDiagramStatus("");
    } else if (docs.length > 0 && !selectedDocId) {
      setSelectedDocId(activeDocIds[0] || docs[0].id);
      setSelectedPage(1);
    } else if (docs.length === 0) {
      setTab("upload");
    }
  }, [open, initialFocus]);

  // Keep selectedDocId valid if docs list changes
  const selectedDoc = useMemo(
    () => docs.find((d) => d.id === selectedDocId) ?? docs[0] ?? null,
    [docs, selectedDocId]
  );

  useEffect(() => {
    if (selectedDoc && selectedDoc.id !== selectedDocId) {
      setSelectedDocId(selectedDoc.id);
      setSelectedPage(1);
    }
  }, [selectedDoc, selectedDocId]);

  const pagesList = useMemo(() => {
    const all = selectedDoc?.pages ?? [];
    if (!visualsOnly) return all;
    return all.filter((p) => p.hasVisuals);
  }, [selectedDoc, visualsOnly]);

  const currentPageInfo = useMemo(() => {
    const all = selectedDoc?.pages ?? [];
    return all.find((p) => p.page === selectedPage) ?? all[0] ?? null;
  }, [selectedDoc, selectedPage]);

  // Load cached diagram explanation when switching doc/page
  useEffect(() => {
    if (explaining) return;
    setDiagramText(currentPageInfo?.diagramExplanation?.text ?? "");
    setDiagramStatus(
      currentPageInfo?.diagramExplanation?.text
        ? `شرح محفوظ (${currentPageInfo.diagramExplanation.model || visionModel})`
        : ""
    );
    setDiagramError("");
  }, [selectedDoc?.id, currentPageInfo?.page, currentPageInfo?.diagramExplanation?.text]);

  async function startUpload(file) {
    if (!file || uploading || explaining) return;
    setUploadError("");
    setUploadWarnings([]);
    setUploadFileName(file.name || "document.pdf");
    setProgress({ stage: "extract", current: 0, total: 1, detail: "جاري قراءة الملف..." });
    setUploading(true);

    const ac = new AbortController();
    uploadAbortRef.current = ac;

    try {
      const { doc, warnings } = await uploadPdfStream(file, {
        maxBytes,
        signal: ac.signal,
        onProgress: (ev) => setProgress(ev),
        onWarning: (msg) => setUploadWarnings((prev) => [...prev, msg]),
      });
      if (warnings?.length) setUploadWarnings(warnings);
      onDocUploaded?.(doc);
      setSelectedDocId(doc.id);
      const firstVisual = doc.pages?.find((p) => p.hasVisuals)?.page ?? 1;
      setSelectedPage(firstVisual);
      setTab("manage");
    } catch (err) {
      if (err?.name !== "AbortError") {
        setUploadError(err?.message || "تعذّر معالجة ملف الـ PDF.");
      }
    } finally {
      uploadAbortRef.current = null;
      setUploading(false);
    }
  }

  function handleCancelUpload() {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setUploading(false);
    setProgress(null);
  }

  async function handleExplainDiagram(force = false) {
    if (!selectedDoc || !currentPageInfo || explaining || uploading) return;
    setDiagramError("");
    setDiagramText("");
    setDiagramStatus("جاري التحضير...");
    setExplaining(true);

    const ac = new AbortController();
    diagAbortRef.current = ac;

    try {
      let acc = "";
      const out = await explainPdfDiagramStream(selectedDoc.id, {
        page: currentPageInfo.page,
        prompt: diagramPrompt.trim(),
        force,
        signal: ac.signal,
        onStatus: (st) => setDiagramStatus(st.message || ""),
        onToken: (tok) => {
          acc += tok;
          setDiagramText(acc);
        },
      });
      if (out?.explanation?.text) {
        setDiagramText(out.explanation.text);
      }
      if (out?.doc) {
        onDocUpdated?.(out.doc);
      }
      const sec = out?.explanation?.latencyMs
        ? ` (${Math.round(out.explanation.latencyMs / 1000)}ث)`
        : "";
      setDiagramStatus(
        out?.cached
          ? `تم استرجاع الشرح المحفوظ (${out.explanation?.model || visionModel})`
          : `اكتمل الشرح محلياً عبر ${out?.explanation?.model || visionModel}${sec}${
              out?.indexedInRag ? " · أُضيف للبحث" : ""
            }`
      );
    } catch (err) {
      if (err?.name !== "AbortError") {
        setDiagramError(err?.message || "تعذّر شرح الرسمة.");
        setDiagramStatus("");
      } else {
        setDiagramStatus("تم إلغاء الشرح.");
      }
    } finally {
      diagAbortRef.current = null;
      setExplaining(false);
    }
  }

  function handleCancelExplain() {
    diagAbortRef.current?.abort();
    diagAbortRef.current = null;
    setExplaining(false);
  }

  async function handleDeleteDoc(docId) {
    if (deletingId || uploading || explaining) return;
    setDeletingId(docId);
    try {
      await deletePdf(docId);
      onDocDeleted?.(docId);
    } catch (err) {
      setDiagramError(err?.message || "تعذّر حذف الملف.");
    } finally {
      setDeletingId(null);
    }
  }

  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="overlay show"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !uploading && !explaining) onClose();
          }}
        >
          <motion.div
            className="modal modal-pdf"
            initial={{ opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.96 }}
            transition={{ type: "spring", stiffness: 320, damping: 28 }}
          >
            <div className="modal-head">
              <div className="modal-title">
                📄 ملفات الـ PDF والرسومات{" "}
                <span className="feat-badge">Local RAG + Vision</span>
              </div>
              <button
                className="icon-btn"
                type="button"
                aria-label="إغلاق"
                disabled={uploading || explaining}
                onClick={onClose}
              >
                <X size={16} />
              </button>
            </div>

            <div className="pdf-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "upload"}
                className={`pdf-tab ${tab === "upload" ? "active" : ""}`}
                onClick={() => setTab("upload")}
              >
                <Upload size={14} />
                <span>رفع ملف PDF</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "manage"}
                className={`pdf-tab ${tab === "manage" ? "active" : ""}`}
                onClick={() => setTab("manage")}
              >
                <FileText size={14} />
                <span>ملفاتي والرسومات ({docs.length})</span>
              </button>
            </div>

            {tab === "upload" ? (
              <div className="pdf-upload-panel">
                <motion.div
                  className={`drop-area ${dragOver ? "is-dragover" : ""} ${uploading ? "is-loading" : ""}`}
                  animate={{ scale: dragOver ? 1.015 : 1 }}
                  transition={{ type: "spring", stiffness: 380, damping: 26 }}
                  onClick={() => !uploading && fileInRef.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!uploading) setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    const f = e.dataTransfer?.files?.[0];
                    if (f) void startUpload(f);
                  }}
                >
                  {uploading ? (
                    <div className="pdf-progress-box">
                      <span className="transcribe-spinner" aria-hidden="true" />
                      <div className="drop-title" dir="auto">
                        {uploadFileName}
                      </div>
                      <div className="pdf-stage-label">
                        {STAGE_LABELS[progress?.stage] || "جاري المعالجة..."}
                      </div>
                      <div className="pdf-progress-bar">
                        <div
                          className="pdf-progress-fill"
                          style={{ width: `${Math.max(6, pct)}%` }}
                        />
                      </div>
                      <div className="drop-hint">
                        {progress?.detail || `${progress?.current ?? 0} / ${progress?.total ?? 0}`}
                      </div>
                    </div>
                  ) : (
                    <>
                      <Upload size={34} className="drop-icon" />
                      <div className="drop-title">
                        {dragOver
                          ? "افلت ملف الـ PDF هنا ✨"
                          : "اسحب ملف PDF (محاضرة، سلايدات، أو ورق مصوّر)"}
                      </div>
                      <div className="drop-hint">
                        PDF حتى {Math.round(maxBytes / (1024 * 1024))}MB · حتى {maxPages} صفحة (OCR حتى {maxOcrPages} صفحة) · محلياً 100%
                      </div>
                    </>
                  )}
                  <input
                    ref={fileInRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    hidden
                    disabled={uploading}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void startUpload(f);
                    }}
                  />
                </motion.div>

                {uploadWarnings.map((w, idx) => (
                  <div key={idx} className="notice warn">
                    <span>⚠️ {w}</span>
                  </div>
                ))}

                {uploadError && (
                  <div className="notice warn" role="alert">
                    <span>⚠️ {uploadError}</span>
                  </div>
                )}

                <div className="notice ok">
                  يستخرج النص من كل صفحة تلقائياً، ويشغّل Tesseract OCR على الصفحات المصوّرة فقط، ثم يدمج النص ويفهرسه بـ bge-m3 مع حفظ أرقام الصفحات. شرح الرسومات يتم عند الطلب فقط لتوفير الذاكرة (8GB RAM).
                </div>

                <div className="modal-footer">
                  {uploading ? (
                    <button
                      className="ghost-btn"
                      type="button"
                      onClick={handleCancelUpload}
                    >
                      إلغاء المعالجة
                    </button>
                  ) : (
                    <button className="ghost-btn" type="button" onClick={onClose}>
                      إغلاق
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="pdf-manage-panel">
                {docs.length === 0 ? (
                  <div className="pdf-empty-state">
                    <p>لم ترفع أي ملفات PDF بعد.</p>
                    <button
                      type="button"
                      className="amber-btn"
                      onClick={() => setTab("upload")}
                    >
                      رفع أول ملف PDF
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Uploaded PDFs List */}
                    <div className="pdf-doc-list">
                      {docs.map((doc) => {
                        const isSelected = doc.id === selectedDoc?.id;
                        const isActive = activeDocIds.includes(doc.id);
                        return (
                          <div
                            key={doc.id}
                            className={`pdf-doc-row ${isSelected ? "is-selected" : ""}`}
                          >
                            <button
                              type="button"
                              className={`pdf-check-btn ${isActive ? "is-active" : ""}`}
                              title={isActive ? "نشط في المحادثة (اضغط لإلغاء التحديد)" : "تفعيل في المحادثة"}
                              onClick={() => onToggleActiveDoc?.(doc.id)}
                            >
                              {isActive && <Check size={12} />}
                            </button>

                            <button
                              type="button"
                              className="pdf-doc-main"
                              onClick={() => {
                                setSelectedDocId(doc.id);
                                setSelectedPage(1);
                              }}
                            >
                              <span className="pdf-doc-title" dir="auto">
                                {doc.title || doc.filename}
                              </span>
                              <span className="pdf-doc-meta">
                                {doc.pageCount} صفحة
                                {doc.stats?.ocrPages || doc.stats?.mergedPages
                                  ? ` · ${(doc.stats.ocrPages || 0) + (doc.stats.mergedPages || 0)} OCR`
                                  : ""}
                                {doc.stats?.visualPages
                                  ? ` · ${doc.stats.visualPages} بها رسومات`
                                  : ""}
                                {doc.bytes ? ` · ${formatBytes(doc.bytes)}` : ""}
                              </span>
                            </button>

                            <button
                              type="button"
                              className="icon-btn pdf-del-btn"
                              title="حذف الملف"
                              aria-label="حذف الملف"
                              disabled={deletingId === doc.id || explaining || uploading}
                              onClick={() => void handleDeleteDoc(doc.id)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {/* Selected PDF Pages & On-Demand Diagram Explainer */}
                    {selectedDoc && (
                      <div className="pdf-pages-section">
                        <div className="pdf-pages-head">
                          <span className="modal-sub-label">
                            صفحات الملف — اختر صفحة لمعاينتها أو شرح الرسمة
                          </span>
                          <label className="pdf-filter-toggle">
                            <input
                              type="checkbox"
                              checked={visualsOnly}
                              onChange={(e) => {
                                const next = e.target.checked;
                                setVisualsOnly(next);
                                if (next) {
                                  const firstVis = selectedDoc.pages?.find((p) => p.hasVisuals);
                                  if (firstVis) setSelectedPage(firstVis.page);
                                }
                              }}
                            />
                            <span>رسومات/صور فقط</span>
                          </label>
                        </div>

                        <div className="pdf-page-chips">
                          {pagesList.length === 0 ? (
                            <span className="drop-hint">
                              لا توجد صفحات مرشحة للرسومات في هذا الملف (يمكنك إلغاء الفلتر واختيار أي صفحة).
                            </span>
                          ) : (
                            pagesList.map((p) => {
                              const active = p.page === currentPageInfo?.page;
                              return (
                                <button
                                  key={p.page}
                                  type="button"
                                  className={`pdf-page-chip ${active ? "active" : ""} ${
                                    p.diagramExplanation ? "has-explained" : ""
                                  }`}
                                  disabled={explaining}
                                  onClick={() => setSelectedPage(p.page)}
                                >
                                  <span>ص {p.page}</span>
                                  {p.hasVisuals && (
                                    <span className="pdf-chip-dot" title="تحتوي على رسم/صورة">
                                      📊
                                    </span>
                                  )}
                                  {p.diagramExplanation && (
                                    <span title="تم شرح الرسمة">✓</span>
                                  )}
                                </button>
                              );
                            })
                          )}
                        </div>

                        {currentPageInfo && (
                          <div className="pdf-page-inspector">
                            <div className="pdf-preview-col">
                              <img
                                key={`${selectedDoc.id}-${currentPageInfo.page}`}
                                src={getPdfPagePreviewUrl(selectedDoc.id, currentPageInfo.page)}
                                alt={`معاينة صفحة ${currentPageInfo.page}`}
                                className="pdf-preview-img"
                                loading="lazy"
                              />
                              <div className="pdf-page-badges">
                                <span className="pdf-badge">
                                  صفحة {currentPageInfo.page}
                                </span>
                                <span className="pdf-badge">
                                  {SOURCE_LABELS[currentPageInfo.source] || currentPageInfo.source}
                                </span>
                                {currentPageInfo.ocrConfidence != null && (
                                  <span className="pdf-badge">
                                    دقة OCR: {Math.round(currentPageInfo.ocrConfidence)}%
                                  </span>
                                )}
                                {currentPageInfo.hasVisuals && (
                                  <span className="pdf-badge is-visual">
                                    <ImageIcon size={11} /> رسم/صورة
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="pdf-diagram-col">
                              <div className="pdf-diagram-controls">
                                <input
                                  type="text"
                                  className="pdf-diagram-input"
                                  dir="auto"
                                  disabled={explaining}
                                  value={diagramPrompt}
                                  onChange={(e) => setDiagramPrompt(e.target.value)}
                                  placeholder="سؤال محدد عن الرسمة (اختياري)..."
                                />

                                <div className="pdf-diagram-actions">
                                  {explaining ? (
                                    <button
                                      type="button"
                                      className="ghost-btn"
                                      onClick={handleCancelExplain}
                                    >
                                      إلغاء الشرح
                                    </button>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        className="amber-btn pdf-explain-btn"
                                        onClick={() => void handleExplainDiagram(false)}
                                      >
                                        <Sparkles size={14} />
                                        <span>
                                          {currentPageInfo.diagramExplanation && !diagramPrompt.trim()
                                            ? "عرض شرح الرسمة"
                                            : "اشرح الرسمة (Vision)"}
                                        </span>
                                      </button>
                                      {currentPageInfo.diagramExplanation && (
                                        <button
                                          type="button"
                                          className="ghost-btn pdf-reexplain-btn"
                                          title="إعادة تحليل الرسمة بنموذج الرؤية"
                                          onClick={() => void handleExplainDiagram(true)}
                                        >
                                          <RefreshCw size={13} />
                                        </button>
                                      )}
                                    </>
                                  )}
                                </div>

                                <div className="drop-hint">
                                  عند الطلب فقط · نموذج محلي ({visionModel}) — يستغرق ~1–2 دقيقة على CPU
                                </div>
                              </div>

                              {diagramStatus && (
                                <div className="pdf-diagram-status">
                                  {explaining && (
                                    <span className="transcribe-spinner" aria-hidden="true" />
                                  )}
                                  <span>{diagramStatus}</span>
                                </div>
                              )}

                              {diagramError && (
                                <div className="notice warn" role="alert">
                                  <span>⚠️ {diagramError}</span>
                                </div>
                              )}

                              {diagramText && (
                                <div className="pdf-diagram-output">
                                  <div
                                    className="bot-markdown"
                                    dangerouslySetInnerHTML={{
                                      __html: renderMarkdown(diagramText),
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="preset-chip"
                                    onClick={() => {
                                      onAskAboutPage?.(
                                        selectedDoc.id,
                                        `اشرحلي أكتر عن صفحة ${currentPageInfo.page} في ملف ${selectedDoc.title}`
                                      );
                                      onClose();
                                    }}
                                  >
                                    💬 اسأل عن صفحة {currentPageInfo.page} في المحادثة
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="modal-footer">
                      <button
                        className="ghost-btn"
                        type="button"
                        disabled={explaining}
                        onClick={onClose}
                      >
                        تم
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
