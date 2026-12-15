import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { analyzeVisionImage } from "../utils/vision";

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

function getMicErrorMessage(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "تم رفض إذن الميكروفون. اسمح بالوصول للميكروفون وجرّب تاني.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "لم يتم العثور على ميكروفون متصل.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "الميكروفون غير متاح أو مستخدم في تطبيق آخر.";
  }
  return "تعذّر تشغيل الميكروفون.";
}

const Composer = forwardRef(function Composer({
  value,
  onChange,
  onSend,
  onStop,
  busy,
  activeAttach,
  onClearAttach,
  activePdfDocs = [],
  totalPdfCount = 0,
  ragScope = "uploaded",
  onToggleRagScope,
  onRemoveActivePdf,
  onOpenPdfModal,
  onTranscript,
  onVisionResult,
  onVoiceStateChange,
  currentMode,
}, ref) {
  const textareaRef = useRef(null);
  const imageInputRef = useRef(null);
  const wasBusyRef = useRef(false);

  const [voiceState, setVoiceState] = useState("idle"); // "idle" | "recording" | "transcribing"
  const [recSeconds, setRecSeconds] = useState(0);
  const [voiceError, setVoiceError] = useState("");
  const [visionLoading, setVisionLoading] = useState(false);
  const [visionError, setVisionError] = useState("");

  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const errTimerRef = useRef(null);
  const visionErrTimerRef = useRef(null);
  const startingRef = useRef(false);
  const abortRef = useRef(null);
  const visionAbortRef = useRef(null);
  const unmountedRef = useRef(false);
  const pendingFocusRef = useRef(false);
  const discardRecordingRef = useRef(false);
  const micClickRef = useRef(null);
  const cancelVoiceRef = useRef(null);

  // Expose triggerMic, cancelVoice, and voiceState to parent via ref
  useImperativeHandle(ref, () => ({
    triggerMic: () => micClickRef.current?.(),
    cancelVoice: () => cancelVoiceRef.current?.(),
    voiceState,
  }), [voiceState]);

  useEffect(() => {
    onVoiceStateChange?.({ state: voiceState, seconds: recSeconds });
  }, [voiceState, recSeconds, onVoiceStateChange]);

  function stopStream() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  function showVoiceError(msg) {
    setVoiceError(msg);
    clearTimeout(errTimerRef.current);
    errTimerRef.current = setTimeout(() => setVoiceError(""), 5000);
  }

  function showVisionError(msg) {
    setVisionError(msg);
    clearTimeout(visionErrTimerRef.current);
    visionErrTimerRef.current = setTimeout(() => setVisionError(""), 6000);
  }

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearInterval(timerRef.current);
      clearTimeout(errTimerRef.current);
      clearTimeout(visionErrTimerRef.current);
      abortRef.current?.abort();
      visionAbortRef.current?.abort();
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        rec.onstop = null;
        rec.onerror = null;
        try { rec.stop(); } catch {}
      }
      stopStream();
    };
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
    if (pendingFocusRef.current) {
      pendingFocusRef.current = false;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [value]);

  useEffect(() => {
    if (wasBusyRef.current && !busy) {
      textareaRef.current?.focus();
    }
    wasBusyRef.current = busy;
  }, [busy]);

  async function transcribeBlob(blob) {
    if (!blob || blob.size === 0) {
      showVoiceError("لم يتم التقاط صوت. جرّب تاني.");
      setVoiceState("idle");
      return;
    }
    if (blob.size > MAX_AUDIO_BYTES) {
      showVoiceError("حجم التسجيل أكبر من 25 ميجابايت.");
      setVoiceState("idle");
      return;
    }

    setVoiceState("transcribing");
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch("/api/transcribe", {
        method: "POST",
        headers: { "Content-Type": blob.type || "application/octet-stream" },
        body: blob,
        signal: ac.signal,
      });

      if (ac.signal.aborted) return;

      if (res.status === 429) {
        showVoiceError("خدمة التفريغ مشغولة حاليًا. انتظر لحظة وجرّب تاني.");
        return;
      }
      if (res.status === 413) {
        showVoiceError("حجم التسجيل أكبر من الحد المسموح (25 ميجابايت).");
        return;
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        if (errData?.error) console.error("Transcribe error:", errData.error);
        showVoiceError(
          res.status === 504
            ? "انتهت مهلة تفريغ الصوت. جرّب تسجيلاً أقصر."
            : "حدث خطأ في الخادم أثناء تفريغ الصوت."
        );
        return;
      }

      const data = await res.json();
      if (ac.signal.aborted) return;
      const text = String(data?.cleaned ?? data?.raw ?? "").trim();
      if (!text) {
        showVoiceError("لم يتم التعرف على كلام واضح. جرّب تاني.");
        return;
      }

      pendingFocusRef.current = true;
      onTranscript?.(text);
    } catch (e) {
      if (e?.name !== "AbortError" && !ac.signal.aborted) {
        showVoiceError("تعذّر الاتصال بالخادم. تأكد من تشغيل السيرفر.");
      }
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = null;
        if (!unmountedRef.current) setVoiceState("idle");
      }
    }
  }

  function cancelVoice() {
    if (voiceState === "recording") {
      discardRecordingRef.current = true;
      clearInterval(timerRef.current);
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        rec.onstop = null;
        rec.onerror = null;
        try { rec.stop(); } catch {}
      }
      recorderRef.current = null;
      chunksRef.current = [];
      stopStream();
      setRecSeconds(0);
      setVoiceState("idle");
      setVoiceError("");
      textareaRef.current?.focus();
      return;
    }

    if (voiceState === "transcribing" || abortRef.current) {
      const ac = abortRef.current;
      abortRef.current = null;
      ac?.abort();
      setVoiceState("idle");
      setVoiceError("");
      fetch("/api/transcribe/cancel", { method: "POST" }).catch(() => {});
      textareaRef.current?.focus();
    }
  }

  async function handleMicClick() {
    if (voiceState === "transcribing" || busy || startingRef.current) return;

    if (voiceState === "recording") {
      clearInterval(timerRef.current);
      const rec = recorderRef.current;
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          stopStream();
          setVoiceState("idle");
          showVoiceError("تعذّر إيقاف التسجيل.");
        }
      } else {
        stopStream();
        setVoiceState("idle");
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      showVoiceError("المتصفح لا يدعم التسجيل الصوتي.");
      return;
    }

    setVoiceError("");
    clearTimeout(errTimerRef.current);
    discardRecordingRef.current = false;
    startingRef.current = true;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (unmountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      streamRef.current = stream;
      chunksRef.current = [];

      const mimeType = MIME_TYPES.find((t) => MediaRecorder.isTypeSupported?.(t));
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onerror = () => {
        clearInterval(timerRef.current);
        stopStream();
        recorderRef.current = null;
        chunksRef.current = [];
        if (!unmountedRef.current && !discardRecordingRef.current) {
          setVoiceState("idle");
          showVoiceError("حدث خطأ أثناء التسجيل الصوتي.");
        }
      };
      recorder.onstop = () => {
        clearInterval(timerRef.current);
        stopStream();
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || mimeType || "audio/webm",
        });
        chunksRef.current = [];
        recorderRef.current = null;
        if (!unmountedRef.current && !discardRecordingRef.current) {
          void transcribeBlob(blob);
        }
      };

      recorderRef.current = recorder;
      setRecSeconds(0);
      setVoiceState("recording");
      clearInterval(timerRef.current);
      timerRef.current = setInterval(() => {
        setRecSeconds((s) => s + 1);
      }, 1000);
      recorder.start();
    } catch (err) {
      stopStream();
      showVoiceError(getMicErrorMessage(err));
      setVoiceState("idle");
    } finally {
      startingRef.current = false;
    }
  }

  // Keep refs up to date so parent and Escape shortcut always call latest handlers
  micClickRef.current = handleMicClick;
  cancelVoiceRef.current = cancelVoice;

  useEffect(() => {
    if (voiceState === "idle") return;
    function onWindowKeyDown(e) {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        cancelVoiceRef.current?.();
      }
    }
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [voiceState]);

  async function handleImageSelected(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || visionLoading || busy) return;

    setVisionError("");
    clearTimeout(visionErrTimerRef.current);
    setVisionLoading(true);
    const ac = new AbortController();
    visionAbortRef.current = ac;

    try {
      const res = await analyzeVisionImage(file, ac.signal);
      if (unmountedRef.current) return;
      pendingFocusRef.current = true;
      onVisionResult?.(res.text, file.name);
    } catch (err) {
      if (err?.name !== "AbortError" && !unmountedRef.current) {
        showVisionError(err?.message || "تعذّر تحليل الصورة.");
      }
    } finally {
      visionAbortRef.current = null;
      if (!unmountedRef.current) setVisionLoading(false);
    }
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (!busy && value.trim()) {
      onSend(value);
    }
  }

  function handleKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!busy && value.trim()) {
        onSend(value);
      }
    }
  }

  const mm = String(Math.floor(recSeconds / 60)).padStart(2, "0");
  const ss = String(recSeconds % 60).padStart(2, "0");
  const isRecording = voiceState === "recording";
  const isTranscribing = voiceState === "transcribing";

  const modeHint =
    currentMode === "deep"
      ? "🎯 وضع الدقة · بحث أعمق (5 مقاطع) وشرح مفصل 📚"
      : "⚡ وضع السرعة · إجابة سريعة ومباشرة (3 مقاطع) 📚";

  return (
    <footer>
      <AnimatePresence>
        {(activeAttach || activePdfDocs.length > 0 || isRecording || isTranscribing || visionLoading || voiceError || visionError) && (
          <motion.div
            className="attach-tray"
            initial={{ opacity: 0, y: 8, height: 0 }}
            animate={{ opacity: 1, y: 0, height: "auto" }}
            exit={{ opacity: 0, y: 6, height: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            {activePdfDocs.map((doc) => (
              <div key={doc.id} className="attach-pill pdf-active-pill">
                <button
                  type="button"
                  className="pdf-pill-link"
                  title="عرض الصفحات وشرح الرسومات"
                  onClick={() => onOpenPdfModal?.({ docId: doc.id, page: 1 })}
                >
                  <span>📄 {doc.title || doc.filename}</span>
                  <span className="pdf-pill-count">({doc.pageCount}ص)</span>
                </button>
                <button
                  type="button"
                  className="attach-x"
                  aria-label="إلغاء تفعيل الملف"
                  onClick={() => onRemoveActivePdf?.(doc.id)}
                >
                  ✕
                </button>
              </div>
            ))}

            {activePdfDocs.length > 0 && (
              <button
                type="button"
                className="pdf-scope-pill"
                title="تبديل نطاق البحث بين الملفات المرفوعة فقط أو مع كتب الكلية"
                onClick={onToggleRagScope}
              >
                {ragScope === "both" ? "📚 الملف + كتب الكلية" : "🎯 الملف المرفوع فقط"}
              </button>
            )}

            {activeAttach && (
              <div className="attach-pill">
                <span>📎 {activeAttach.name}</span>
                <button
                  type="button"
                  className="attach-x"
                  aria-label="إزالة المرفق"
                  onClick={onClearAttach}
                >
                  ✕
                </button>
              </div>
            )}

            {isRecording && (
              <div className="voice-pill is-recording" role="status" aria-live="polite">
                <span className="rec-dot" aria-hidden="true" />
                <span>جاري التسجيل…</span>
                <span className="rec-timer" dir="ltr">
                  {mm}:{ss}
                </span>
                <button
                  type="button"
                  className="voice-cancel-btn"
                  aria-label="إلغاء التسجيل"
                  title="إلغاء التسجيل بدون تفريغ"
                  onClick={cancelVoice}
                >
                  <span>إلغاء</span>
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
            )}

            {isTranscribing && (
              <div className="voice-pill is-transcribing" role="status" aria-live="polite">
                <span className="transcribe-spinner" aria-hidden="true" />
                <span>جاري التفريغ...</span>
                <button
                  type="button"
                  className="voice-cancel-btn"
                  aria-label="إلغاء التفريغ"
                  title="إلغاء التفريغ الصوتي"
                  onClick={cancelVoice}
                >
                  <span>إلغاء</span>
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
            )}

            {visionLoading && (
              <div className="voice-pill is-transcribing" role="status" aria-live="polite">
                <span className="transcribe-spinner" aria-hidden="true" />
                <span>جاري قراءة الصورة...</span>
              </div>
            )}

            {(voiceError || visionError) && (
              <div className="voice-pill is-error" role="alert">
                <span>{visionError || voiceError}</span>
                <button
                  type="button"
                  className="attach-x"
                  aria-label="إغلاق التنبيه"
                  onClick={() => {
                    setVoiceError("");
                    setVisionError("");
                  }}
                >
                  ✕
                </button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <form onSubmit={handleSubmit} autoComplete="off">
        <div className={`composer ${busy ? "is-busy" : ""} ${isRecording ? "is-recording" : ""}`}>
          <div className="comp-tools">
            <motion.button
              type="button"
              className={`comp-btn ${isRecording ? "is-recording" : ""} ${isTranscribing ? "is-transcribing" : ""}`}
              title={isRecording ? "إيقاف التسجيل" : isTranscribing ? "جاري التفريغ..." : "تسجيل صوتي"}
              aria-label={isRecording ? "إيقاف التسجيل" : isTranscribing ? "جاري التفريغ..." : "تسجيل صوتي"}
              aria-pressed={isRecording}
              disabled={isTranscribing || visionLoading || busy}
              whileTap={isTranscribing || visionLoading || busy ? undefined : { scale: 0.92 }}
              onClick={handleMicClick}
            >
              {isRecording ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="6" width="12" height="12" rx="2.5" />
                </svg>
              ) : isTranscribing ? (
                <span className="transcribe-spinner" aria-hidden="true" />
              ) : (
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                >
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                </svg>
              )}
            </motion.button>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              hidden
              onChange={handleImageSelected}
            />
            <motion.button
              type="button"
              className={`comp-btn ${visionLoading ? "is-transcribing" : ""}`}
              title={visionLoading ? "جاري قراءة الصورة..." : "رفع صورة (سلايد / ملاحظات)"}
              aria-label={visionLoading ? "جاري قراءة الصورة..." : "رفع صورة"}
              disabled={visionLoading || isRecording || isTranscribing || busy}
              whileTap={visionLoading || isRecording || isTranscribing || busy ? undefined : { scale: 0.92 }}
              onClick={() => imageInputRef.current?.click()}
            >
              {visionLoading ? (
                <span className="transcribe-spinner" aria-hidden="true" />
              ) : (
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <circle cx="9" cy="10" r="2" />
                  <path d="m21 16-5-5-9 9" />
                </svg>
              )}
            </motion.button>
            <motion.button
              type="button"
              className={`comp-btn pdf-comp-btn ${activePdfDocs.length > 0 ? "has-active-pdf" : ""}`}
              title={
                activePdfDocs.length > 0
                  ? `ملفات PDF نشطة (${activePdfDocs.length}) — إدارة وشرح الرسومات`
                  : totalPdfCount > 0
                    ? `رفع أو إدارة ملفات PDF (${totalPdfCount})`
                    : "رفع ملف PDF (محاضرة / سلايدات)"
              }
              aria-label="رفع أو إدارة ملفات PDF"
              disabled={visionLoading || isRecording || isTranscribing || busy}
              whileTap={visionLoading || isRecording || isTranscribing || busy ? undefined : { scale: 0.92 }}
              onClick={() => onOpenPdfModal?.(null)}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="8" y1="13" x2="16" y2="13" />
                <line x1="8" y1="17" x2="13" y2="17" />
              </svg>
              {activePdfDocs.length > 0 && (
                <span className="pdf-btn-badge">{activePdfDocs.length}</span>
              )}
            </motion.button>
          </div>

          <textarea
            ref={textareaRef}
            id="input"
            rows={1}
            disabled={busy}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="اسأل سؤالك هنا…"
          />

          <AnimatePresence mode="wait" initial={false}>
            {!busy ? (
              <motion.button
                key="send"
                type="submit"
                className="send-btn"
                title="إرسال"
                disabled={!value.trim()}
                initial={{ opacity: 0, scale: 0.82, rotate: -12 }}
                animate={{ opacity: 1, scale: 1, rotate: 0 }}
                exit={{ opacity: 0, scale: 0.82, rotate: 12 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="22" y1="2" x2="11" y2="13" />
                  <polygon points="22 2 15 22 11 13 2 9 22 2" />
                </svg>
              </motion.button>
            ) : (
              <motion.button
                key="stop"
                type="button"
                className="stop-btn"
                title="إيقاف"
                onClick={onStop}
                initial={{ opacity: 0, scale: 0.82, rotate: 12 }}
                animate={{ opacity: 1, scale: 1, rotate: 0 }}
                exit={{ opacity: 0, scale: 0.82, rotate: -12 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="6" width="12" height="12" rx="2" />
                </svg>
              </motion.button>
            )}
          </AnimatePresence>
        </div>
      </form>

      <div className="comp-hint">
        <span>Enter لإرسال · Shift+Enter لسطر جديد</span>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={currentMode}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18 }}
          >
            {modeHint}
          </motion.span>
        </AnimatePresence>
      </div>
    </footer>
  );
});

export default Composer;
