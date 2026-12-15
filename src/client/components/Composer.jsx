import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";

const Composer = forwardRef(function Composer(
  {
    value,
    onChange,
    onSend,
    onStop,
    busy,
    activeAttach,
    onClearAttach,
    onOpenVoice,
    onOpenVision,
    currentMode,
  },
  ref
) {
  const textareaRef = useRef(null);
  const wasBusyRef = useRef(false);

  useImperativeHandle(ref, () => ({
    focus: () => textareaRef.current?.focus(),
  }));

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [value]);

  useEffect(() => {
    if (wasBusyRef.current && !busy) {
      textareaRef.current?.focus();
    }
    wasBusyRef.current = busy;
  }, [busy]);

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

  const modeHint =
    currentMode === "deep"
      ? "🎯 وضع الدقة · بحث أعمق وشرح مفصل 📚"
      : "⚡ وضع السرعة · إجابة سريعة ومباشرة 📚";

  return (
    <footer>
      <AnimatePresence>
        {activeAttach && (
          <motion.div
            className="attach-tray"
            initial={{ opacity: 0, y: 8, height: 0 }}
            animate={{ opacity: 1, y: 0, height: "auto" }}
            exit={{ opacity: 0, y: 6, height: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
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
          </motion.div>
        )}
      </AnimatePresence>

      <form onSubmit={handleSubmit} autoComplete="off">
        <div className={`composer ${busy ? "is-busy" : ""}`}>
          <div className="comp-tools">
            <motion.button
              type="button"
              className="comp-btn"
              title="تسجيل صوتي"
              aria-label="تسجيل صوتي"
              disabled={busy}
              whileTap={busy ? undefined : { scale: 0.92 }}
              onClick={onOpenVoice}
            >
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
            </motion.button>

            <motion.button
              type="button"
              className="comp-btn"
              title="رفع صورة (سلايد / ملاحظات)"
              aria-label="رفع صورة"
              disabled={busy}
              whileTap={busy ? undefined : { scale: 0.92 }}
              onClick={onOpenVision}
            >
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
