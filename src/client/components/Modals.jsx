import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { analyzeVisionImage } from "../utils/vision";

const PRESETS = [
  {
    label: "اشرحلي الـ Overfitting",
    text: "اشرحلي الـ Overfitting بالبلدي وإزاي أعالجه؟",
  },
  {
    label: "يعني إيه Broker في MQTT؟",
    text: "يعني إيه Broker في بروتوكول MQTT وليه بنستخدمه؟",
  },
];

export function VoiceModal({ open, onClose, onApply }) {
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [statusMsg, setStatusMsg] = useState("اضغط للتسجيل بالعامية");
  const [recText, setRecText] = useState("");
  const timerRef = useRef(null);

  useEffect(() => {
    if (!open) {
      clearInterval(timerRef.current);
      setRecording(false);
    }
    return () => clearInterval(timerRef.current);
  }, [open]);

  function toggleRecord() {
    if (!recording) {
      setRecording(true);
      setStatusMsg("جارٍ الاستماع… تكلم دلوقتي");
      setSeconds(0);
      timerRef.current = setInterval(() => {
        setSeconds((s) => s + 1);
      }, 1000);
    } else {
      setRecording(false);
      clearInterval(timerRef.current);
      setStatusMsg("جارٍ تحويل الصوت لنص…");
      setTimeout(() => {
        const next = recText || "اشرحلي إزاي الـ Broker بيشتغل في بروتوكول MQTT";
        setRecText(next);
        setStatusMsg(`"${next}"`);
      }, 500);
    }
  }

  function selectPreset(text) {
    setRecText(text);
    setStatusMsg(`"${text}"`);
  }

  const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="overlay show"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            className="modal"
            initial={{ opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.96 }}
            transition={{ type: "spring", stiffness: 320, damping: 28 }}
          >
            <div className="modal-head">
              <div className="modal-title">
                🎙️ تسجيل صوتي <span className="feat-badge">تجريبي</span>
              </div>
              <button className="icon-btn" type="button" onClick={onClose}>
                ✕
              </button>
            </div>

            <div className={`voice-viz ${recording ? "rec" : ""}`}>
              <div className="waveform">
                {Array.from({ length: 7 }).map((_, i) => (
                  <div key={i} className="wave-bar" />
                ))}
              </div>
              <motion.button
                type="button"
                className="mic-btn-big"
                whileTap={{ scale: 0.92 }}
                onClick={toggleRecord}
              >
                {recording ? "⏹️" : "🎙️"}
              </motion.button>
              <AnimatePresence mode="wait">
                <motion.div
                  key={statusMsg}
                  className="voice-status"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16 }}
                >
                  {statusMsg}
                </motion.div>
              </AnimatePresence>
              <div className="voice-time">
                {mm}:{ss}
              </div>
            </div>

            <div>
              <div className="modal-sub-label">أو جرّب سؤال جاهز:</div>
              <div className="preset-chips">
                {PRESETS.map((p) => (
                  <motion.button
                    key={p.label}
                    type="button"
                    className="preset-chip"
                    whileHover={{ y: -1 }}
                    whileTap={{ scale: 0.95 }}
                    onClick={() => selectPreset(p.text)}
                  >
                    {p.label}
                  </motion.button>
                ))}
              </div>
            </div>

            <div className="notice warn">
              ميزة التعرف على الصوت المحلي (STT) قيد التطوير. حالياً يمكنك
              اختيار سؤال جاهز أو تسجيل تجريبي.
            </div>

            <div className="modal-footer">
              <button className="ghost-btn" type="button" onClick={onClose}>
                إلغاء
              </button>
              <button
                className="amber-btn"
                type="button"
                disabled={!recText}
                onClick={() => {
                  if (recText) {
                    onApply(recText);
                    onClose();
                  }
                }}
              >
                استخدام النص
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function VisionModal({ open, onClose, onExtract }) {
  const fileInRef = useRef(null);
  const abortRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setDragOver(false);
      setLoading(false);
      setError("");
    }
  }, [open]);

  async function processFile(file) {
    if (!file || loading) return;
    setError("");
    setLoading(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await analyzeVisionImage(file, ac.signal);
      onExtract?.(res.text, file.name);
      onClose();
    } catch (err) {
      if (err?.name !== "AbortError") {
        setError(err?.message || "تعذّر تحليل الصورة.");
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  }

  function handleDrop(e) {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) void processFile(file);
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="overlay show"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !loading) onClose();
          }}
        >
          <motion.div
            className="modal"
            initial={{ opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.96 }}
            transition={{ type: "spring", stiffness: 320, damping: 28 }}
          >
            <div className="modal-head">
              <div className="modal-title">
                📷 تحليل السلايدات <span className="feat-badge">Vision</span>
              </div>
              <button className="icon-btn" type="button" onClick={onClose}>
                ✕
              </button>
            </div>

            <motion.div
              className={`drop-area ${dragOver ? "is-dragover" : ""} ${loading ? "is-loading" : ""}`}
              animate={{ scale: dragOver ? 1.02 : 1 }}
              transition={{ type: "spring", stiffness: 380, damping: 26 }}
              onClick={() => !loading && fileInRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                if (!loading) setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
            >
              {loading ? (
                <>
                  <span className="transcribe-spinner" aria-hidden="true" />
                  <div className="drop-title">جاري قراءة النص وفهم الموضوع…</div>
                  <div className="drop-hint">يتم تصغير الصورة وتحليلها محلياً</div>
                </>
              ) : (
                <>
                  <motion.svg
                    className="drop-icon"
                    width="36"
                    height="36"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    animate={{ y: dragOver ? -5 : 0 }}
                    transition={{ type: "spring", stiffness: 320, damping: 20 }}
                  >
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </motion.svg>
                  <div className="drop-title">
                    {dragOver ? "افلت الصورة هنا ✨" : "اسحب صورة السلايد أو الملاحظات هنا"}
                  </div>
                  <div className="drop-hint">PNG · JPG · WebP · حتى 10MB</div>
                </>
              )}
              <input
                ref={fileInRef}
                type="file"
                accept="image/*"
                hidden
                disabled={loading}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void processFile(file);
                }}
              />
            </motion.div>

            {error && (
              <div className="notice warn" role="alert">
                <span>⚠️ {error}</span>
              </div>
            )}

            <div className="notice ok">
              سيتم استخراج النص العربي والإنجليزي وتحديد الموضوع ووضعه في مربع الكتابة لتراجعه قبل الإرسال.
            </div>

            <div className="modal-footer">
              <button className="ghost-btn" type="button" onClick={onClose}>
                {loading ? "إلغاء" : "إغلاق"}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
