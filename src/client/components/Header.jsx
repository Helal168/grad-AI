import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, ChevronDown } from "lucide-react";

const MODE_OPTIONS = [
  { id: "fast", label: "⚡ سريع", title: "إجابة سريعة ومباشرة" },
  { id: "deep", label: "🎯 دقيق", title: "إجابة مفصلة بأمثلة ومقارنات" },
];

function extractModelSize(name) {
  const m = String(name ?? "").match(/(\d+(?:\.\d+)?b)/i);
  return m ? m[1].toUpperCase() : null;
}

export default function Header({
  ollamaOnline,
  models,
  selectedModel,
  onModelChange,
  currentMode,
  onModeChange,
  geminiOn,
  onClear,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const dropdownRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return;
    function handleOutside(e) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    }
    function handleKey(e) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (models.length === 0) setMenuOpen(false);
  }, [models.length]);

  const statusText =
    ollamaOnline === null ? "جاري الفحص…" : ollamaOnline ? "متصل" : "غير متصل";
  const activeSize = extractModelSize(selectedModel);
  const triggerLabel =
    models.length === 0
      ? ollamaOnline === null
        ? "جاري التحميل…"
        : "لا توجد نماذج"
      : selectedModel;

  return (
    <header>
      <div className="brand">
        <div className="brand-mark">G</div>
        <div>
          <h1>
            Grad AI <span className="brand-tag">مساعد المذاكرة</span>
          </h1>
          <div className="brand-sub">
            {geminiOn
              ? "مواد الكلية محليًا + أسئلة خارج المنهج عبر Gemini"
              : "مواد الكلية تُجاب محليًا من الكتب"}
          </div>
        </div>
      </div>

      <div className="hdr-actions">
        <div className="status-chip">
          <span
            className={`status-dot ${
              ollamaOnline === null ? "" : ollamaOnline ? "on" : "off"
            }`}
          />
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={statusText}
              initial={{ opacity: 0, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.18 }}
            >
              {statusText}
            </motion.span>
          </AnimatePresence>
        </div>

        <div className="model-dropdown" ref={dropdownRef}>
          <button
            type="button"
            className={`model-trigger ${menuOpen ? "open" : ""}`}
            title="النموذج"
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            disabled={models.length === 0}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <span className="model-trigger-name" dir="ltr">
              {triggerLabel}
            </span>
            {activeSize && models.length > 0 && (
              <span className="model-size-badge" dir="ltr">
                {activeSize}
              </span>
            )}
            <motion.span
              className="model-chevron"
              animate={{ rotate: menuOpen ? 180 : 0 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            >
              <ChevronDown size={14} />
            </motion.span>
          </button>

          <AnimatePresence>
            {menuOpen && models.length > 0 && (
              <motion.ul
                className="model-menu"
                role="listbox"
                aria-label="اختيار النموذج"
                initial={{ opacity: 0, y: -6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.96 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              >
                {models.map((m) => {
                  const isActive = m === selectedModel;
                  const size = extractModelSize(m);
                  return (
                    <li key={m} role="option" aria-selected={isActive}>
                      <button
                        type="button"
                        className={`model-option ${isActive ? "active" : ""}`}
                        onClick={() => {
                          onModelChange(m);
                          setMenuOpen(false);
                        }}
                      >
                        {isActive && (
                          <motion.span
                            layoutId="model-active-bg"
                            className="model-active-bg"
                            transition={{
                              type: "spring",
                              stiffness: 420,
                              damping: 32,
                            }}
                          />
                        )}
                        <span className="model-option-main" dir="ltr">
                          {m}
                        </span>
                        <span className="model-option-meta">
                          {size && (
                            <span className="model-size-badge" dir="ltr">
                              {size}
                            </span>
                          )}
                          {isActive && (
                            <Check size={13} className="model-check-icon" />
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </motion.ul>
            )}
          </AnimatePresence>
        </div>

        <div className="mode-switch" role="group" aria-label="وضع الإجابة">
          {MODE_OPTIONS.map((opt) => {
            const active = currentMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`mode-opt ${active ? "active" : ""}`}
                title={opt.title}
                onClick={() => onModeChange(opt.id)}
              >
                {active && (
                  <motion.span
                    layoutId="mode-active-pill"
                    className="mode-pill-bg"
                    transition={{
                      type: "spring",
                      stiffness: 430,
                      damping: 32,
                      mass: 0.78,
                    }}
                  />
                )}
                <motion.span
                  className="mode-opt-label"
                  animate={{ scale: active ? 1.03 : 1 }}
                  transition={{ type: "spring", stiffness: 500, damping: 28 }}
                >
                  {opt.label}
                </motion.span>
              </button>
            );
          })}
        </div>

        <button className="ghost-btn" type="button" onClick={onClear}>
          محادثة جديدة
        </button>
      </div>
    </header>
  );
}
