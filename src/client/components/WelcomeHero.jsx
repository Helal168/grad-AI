import { useEffect, useMemo, useRef, useState } from "react";
import {
  AnimatePresence,
  LayoutGroup,
  motion,
  useMotionValue,
  useSpring,
} from "framer-motion";
import { ArrowRight, Send, Sparkles, X } from "lucide-react";
import { QUICK_TWEAKS, SUBJECT_CHIPS, SUGGESTION_CARDS } from "../data/cards";

function buildScatterMap(selectedId) {
  const ids = [...SUGGESTION_CARDS.map((c) => c.id), "feat-voice", "feat-vision", "feat-pdf"];
  const map = {};
  const total = Math.max(1, ids.length - 1);
  let idx = 0;

  for (const id of ids) {
    if (id === selectedId) continue;
    // Spread angles around the circle with randomness so cards scatter outward naturally
    const baseAngle = (idx / total) * Math.PI * 2;
    const angle = baseAngle + (Math.random() - 0.5) * 0.85;
    const dist = 540 + Math.random() * 440;
    map[id] = {
      x: Math.round(Math.cos(angle) * dist),
      y: Math.round(Math.sin(angle) * dist),
      rotate: Math.round((Math.random() - 0.5) * 44),
      delay: Number((Math.random() * 0.1).toFixed(3)),
    };
    idx++;
  }
  return map;
}

function getCardEntrance(index, dropY, sideX) {
  if (index < 2) {
    return { opacity: 0, x: 0, y: -dropY, scale: 0.88 };
  }
  if (index === 2) {
    return { opacity: 0, x: sideX, y: 0, scale: 0.88 };
  }
  if (index === 3) {
    return { opacity: 0, x: -sideX, y: 0, scale: 0.88 };
  }
  return { opacity: 0, x: 0, y: dropY, scale: 0.88 };
}

export default function WelcomeHero({
  currentMode = "fast",
  voiceStatus = { state: "idle", seconds: 0 },
  pdfCount = 0,
  onSend,
  onOpenVoice,
  onCancelVoice,
  onOpenVision,
  onOpenPdf,
}) {
  const [selectedCard, setSelectedCard] = useState(null);
  const [draftText, setDraftText] = useState("");
  const [scatterMap, setScatterMap] = useState({});
  const [entranceDone, setEntranceDone] = useState(false);
  const [tweakFlash, setTweakFlash] = useState(false);
  const editorRef = useRef(null);
  const flashTimerRef = useRef(null);

  const rawX = useMotionValue(0);
  const rawY = useMotionValue(0);
  const orbX = useSpring(rawX, { stiffness: 120, damping: 18, mass: 0.6 });
  const orbY = useSpring(rawY, { stiffness: 120, damping: 18, mass: 0.6 });
  const wmX = useSpring(rawX, { stiffness: 70, damping: 22 });
  const wmY = useSpring(rawY, { stiffness: 70, damping: 22 });

  useEffect(() => {
    return () => clearTimeout(flashTimerRef.current);
  }, []);

  function handleHeroPointerMove(e) {
    if (selectedCard) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    rawX.set(nx * 18);
    rawY.set(ny * 14);
  }

  function handleHeroPointerLeave() {
    rawX.set(0);
    rawY.set(0);
  }

  const { initialDropY, initialSideX } = useMemo(() => {
    if (typeof window === "undefined") return { initialDropY: 380, initialSideX: 440 };
    return {
      initialDropY: Math.round(Math.min(Math.max(window.innerHeight * 0.46, 260), 480)),
      initialSideX: Math.round(Math.min(Math.max(window.innerWidth * 0.38, 280), 540)),
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setEntranceDone(true), 850);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (selectedCard && editorRef.current) {
      const t = setTimeout(() => {
        editorRef.current?.focus();
        const len = editorRef.current?.value?.length ?? 0;
        editorRef.current?.setSelectionRange(len, len);
      }, 220);
      return () => clearTimeout(t);
    }
  }, [selectedCard]);

  function handleSelectCard(card) {
    setScatterMap(buildScatterMap(card.id));
    setSelectedCard(card);
    setDraftText(card.text);
  }

  function handleCancelSelection() {
    setSelectedCard(null);
  }

  function handleConfirmSend(e) {
    e?.preventDefault();
    const finalText = draftText.trim();
    if (!finalText) return;
    setSelectedCard(null);
    onSend(finalText);
  }

  function handleApplyTweak(append) {
    setDraftText((prev) => {
      const clean = prev.trim();
      if (!clean) return append;
      if (clean.includes(append)) return clean;
      return `${clean} — ${append}`;
    });
    setTweakFlash(true);
    clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setTweakFlash(false), 380);
    editorRef.current?.focus();
  }

  const isSelecting = Boolean(selectedCard);
  const isDeep = currentMode === "deep";
  const voiceState = voiceStatus?.state ?? "idle";
  const isVoiceRecording = voiceState === "recording";
  const isVoiceTranscribing = voiceState === "transcribing";
  const voiceSec = voiceStatus?.seconds ?? 0;
  const voiceTimer = `${String(Math.floor(voiceSec / 60)).padStart(2, "0")}:${String(voiceSec % 60).padStart(2, "0")}`;

  return (
    <LayoutGroup>
      <div
        className="hero"
        id="welcome"
        onPointerMove={handleHeroPointerMove}
        onPointerLeave={handleHeroPointerLeave}
      >
        {/* Background Watermark + Yellow Orb Stage */}
        <div className="hero-orb-stage">
          <motion.div
            className="hero-watermark"
            aria-hidden="true"
            style={{ x: wmX, y: wmY }}
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{
              opacity: isSelecting ? 0.45 : 1,
              scale: isSelecting ? 0.96 : 1,
            }}
            transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
          >
            Grad AI
          </motion.div>

          <motion.div
            className={`orb-wrap ${isDeep ? "is-deep" : ""}`}
            style={{ x: orbX, y: orbY }}
            initial={{ opacity: 0, scale: 0.72, y: 20 }}
            animate={{
              opacity: isSelecting ? 0.55 : 1,
              scale: isSelecting ? 0.88 : isDeep ? 1.07 : 1,
              y: 0,
            }}
            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="orb" />
          </motion.div>
        </div>

        {/* Hero Heading (preserves Reem Kufi display font under the orb) */}
        <motion.div
          className="hero-text"
          initial={{ opacity: 0, y: 24 }}
          animate={{
            opacity: isSelecting ? 0.25 : 1,
            y: isSelecting ? -10 : 0,
          }}
          transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
        >
          <h2>أهلاً، عايز تذاكر إيه النهاردة؟ 👋</h2>
          <p>
            اسألني بالعربي أو بالإنجليزي عن أي حاجة في مواد الكلية — هجاوبك من
            الكتب المقررة مع رقم الصفحة.
          </p>
        </motion.div>

        {/* Subject chips */}
        <motion.div
          className="subjects"
          initial={{ opacity: 0, y: 30 }}
          animate={{
            opacity: isSelecting ? 0 : 1,
            y: isSelecting ? -20 : 0,
            scale: isSelecting ? 0.92 : 1,
          }}
          transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
          style={{ pointerEvents: isSelecting ? "none" : "auto" }}
        >
          {SUBJECT_CHIPS.map((subj, idx) => (
            <motion.span
              key={subj}
              className="subj"
              initial={{ opacity: 0, y: 10, scale: 0.94 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{
                duration: 0.3,
                delay: 0.1 + idx * 0.045,
                ease: [0.22, 1, 0.36, 1],
              }}
              whileHover={{ y: -2, scale: 1.03 }}
            >
              {subj}
            </motion.span>
          ))}
        </motion.div>

        {/* Suggestion Cards: rise from bottom of page on load, scatter randomly on selection */}
        <div className="suggest-grid">
          {SUGGESTION_CARDS.map((card, index) => {
            const isChosen = selectedCard?.id === card.id;
            const scatter = scatterMap[card.id];

            if (isChosen) {
              return (
                <div
                  key={card.id}
                  className="suggest-card-spacer"
                  aria-hidden="true"
                />
              );
            }

            return (
              <motion.button
                key={card.id}
                layoutId={`card-shell-${card.id}`}
                type="button"
                className="suggest-card"
                onClick={() => handleSelectCard(card)}
                initial={
                  entranceDone
                    ? false
                    : getCardEntrance(index, initialDropY, initialSideX)
                }
                animate={
                  isSelecting && scatter
                    ? {
                        opacity: 0,
                        x: scatter.x,
                        y: scatter.y,
                        rotate: scatter.rotate,
                        scale: 0.72,
                        transition: {
                          duration: 0.56,
                          delay: scatter.delay,
                          ease: [0.32, 0, 0.24, 1],
                        },
                      }
                    : {
                        opacity: 1,
                        x: 0,
                        y: 0,
                        rotate: 0,
                        scale: 1,
                        transition: entranceDone
                          ? {
                              type: "spring",
                              stiffness: 260,
                              damping: 24,
                              delay: index * 0.03,
                            }
                          : {
                              type: "spring",
                              stiffness: 170,
                              damping: 22,
                              mass: 0.9,
                              delay: 0.08 + index * 0.055,
                            },
                      }
                }
                whileHover={
                  !isSelecting
                    ? { y: -4, scale: 1.015, transition: { duration: 0.18 } }
                    : undefined
                }
                whileTap={!isSelecting ? { scale: 0.98 } : undefined}
                style={{ pointerEvents: isSelecting ? "none" : "auto" }}
              >
                <span className="suggest-icon">{card.icon}</span>
                <span className="suggest-text" dir="auto">
                  {card.text}
                </span>
                <span className="suggest-hint">{card.hint}</span>
              </motion.button>
            );
          })}
        </div>

        {/* Feature banner row: also enters from bottom & scatters randomly on selection */}
        <div className="features-row">
          {[
            {
              id: "feat-voice",
              isVoice: true,
              emoji: "🎙️",
              title: isVoiceRecording
                ? "جاري التسجيل…"
                : isVoiceTranscribing
                  ? "جاري التفريغ..."
                  : "تسجيل بالعامية",
              sub: isVoiceRecording
                ? "اضغط لإيقاف والتفريغ"
                : isVoiceTranscribing
                  ? "يتم تحويل الصوت لنص"
                  : "اسأل بصوتك",
              onClick: isVoiceTranscribing ? undefined : onOpenVoice,
              delayIdx: 6,
            },
            {
              id: "feat-vision",
              isVoice: false,
              emoji: "📷",
              title: "قراءة السلايدات",
              sub: "ارفع صورة سلايد",
              onClick: onOpenVision,
              delayIdx: 7,
            },
            {
              id: "feat-pdf",
              isVoice: false,
              emoji: "📄",
              title: pdfCount > 0 ? `ملفات PDF (${pdfCount})` : "رفع ملف PDF",
              sub: "بحث بالصفحة + شرح الرسومات",
              onClick: onOpenPdf,
              delayIdx: 8,
            },
          ].map((feat) => {
            const scatter = scatterMap[feat.id];
            const voiceActive = feat.isVoice && (isVoiceRecording || isVoiceTranscribing);
            const stateClass = feat.isVoice
              ? isVoiceRecording
                ? "is-recording"
                : isVoiceTranscribing
                  ? "is-transcribing"
                  : ""
              : "";
            return (
              <motion.div
                key={feat.id}
                className={`feat-card ${stateClass}`}
                initial={{ opacity: 0, y: initialDropY, scale: 0.9 }}
                animate={
                  isSelecting && scatter
                    ? {
                        opacity: 0,
                        x: scatter.x,
                        y: scatter.y,
                        rotate: scatter.rotate,
                        scale: 0.72,
                        transition: {
                          duration: 0.56,
                          delay: scatter.delay,
                          ease: [0.32, 0, 0.24, 1],
                        },
                      }
                    : {
                        opacity: 1,
                        x: 0,
                        y: 0,
                        rotate: 0,
                        scale: 1,
                        transition: entranceDone
                          ? { type: "spring", stiffness: 250, damping: 24 }
                          : {
                              type: "spring",
                              stiffness: 165,
                              damping: 22,
                              mass: 0.92,
                              delay: 0.08 + feat.delayIdx * 0.055,
                            },
                      }
                }
                whileHover={
                  !isSelecting
                    ? { y: -3, scale: 1.01, transition: { duration: 0.18 } }
                    : undefined
                }
                style={{ pointerEvents: isSelecting ? "none" : "auto" }}
              >
                <button
                  type="button"
                  className={`feat-card-main ${voiceActive ? "is-active" : ""}`}
                  onClick={feat.onClick}
                  disabled={feat.isVoice && isVoiceTranscribing}
                >
                  <span className="feat-emoji">
                    {feat.isVoice && isVoiceRecording ? (
                      <span className="rec-dot feat-rec-dot" aria-hidden="true" />
                    ) : feat.isVoice && isVoiceTranscribing ? (
                      <span className="transcribe-spinner feat-spinner" aria-hidden="true" />
                    ) : (
                      feat.emoji
                    )}
                  </span>
                  <div className="feat-text">
                    <span className="feat-title">
                      {feat.title}
                      {feat.isVoice && isVoiceRecording && (
                        <span className="feat-voice-timer" dir="ltr">
                          {voiceTimer}
                        </span>
                      )}
                    </span>
                    <span className="feat-sub">{feat.sub}</span>
                  </div>
                </button>
                {voiceActive && (
                  <button
                    type="button"
                    className="feat-voice-cancel"
                    onClick={onCancelVoice}
                    aria-label={isVoiceRecording ? "إلغاء التسجيل" : "إلغاء التفريغ"}
                    title={isVoiceRecording ? "إلغاء التسجيل بدون تفريغ" : "إلغاء التفريغ الصوتي"}
                  >
                    <span>إلغاء</span>
                    <span aria-hidden="true">✕</span>
                  </button>
                )}
              </motion.div>
            );
          })}
        </div>
      </div>

      {/* Expanded Focused Card Stage ("عايز تعدل حاجة ولا لأ؟") */}
      <AnimatePresence>
        {selectedCard && (
          <motion.div
            key="focus-dim"
            className="card-focus-backdrop-dim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.24 }}
            onClick={handleCancelSelection}
          />
        )}
      </AnimatePresence>

      {selectedCard && (
        <div
          className="card-focus-stage"
          onClick={handleCancelSelection}
        >
          <motion.form
            layoutId={`card-shell-${selectedCard.id}`}
            className="card-focus-panel"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleConfirmSend}
            transition={{
              type: "spring",
              stiffness: 290,
              damping: 26,
              mass: 0.9,
            }}
          >
            <div className="focus-top">
              <div className="focus-badge-row">
                <span className="focus-icon">{selectedCard.icon}</span>
                <div>
                  <div className="focus-eyebrow">
                    <Sparkles size={13} />
                    <span>تحضير السؤال</span>
                  </div>
                  <h3 className="focus-title">
                    عايز تعدّل حاجة قبل ما نبدأ؟
                  </h3>
                </div>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="رجوع"
                onClick={handleCancelSelection}
              >
                <X size={16} />
              </button>
            </div>

            <p className="focus-desc">
              تقدر تعدّل صيغة السؤال أو تضيف أي تفاصيل، أو تبعته زي ما هو
              على طول.
            </p>

            <div className={`focus-editor-wrap ${tweakFlash ? "is-flash" : ""}`}>
              <textarea
                ref={editorRef}
                className="focus-textarea"
                dir="auto"
                rows={3}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                    e.preventDefault();
                    handleConfirmSend();
                  } else if (e.key === "Escape") {
                    handleCancelSelection();
                  }
                }}
                placeholder="اكتب تعديلك هنا…"
              />
              <span className="focus-hint-tag">{selectedCard.hint}</span>
            </div>

            <div className="focus-tweaks">
              <span className="tweaks-label">إضافات سريعة:</span>
              <div className="tweaks-list">
                {QUICK_TWEAKS.map((tweak) => (
                  <motion.button
                    key={tweak.label}
                    type="button"
                    className="tweak-chip"
                    whileHover={{ y: -1 }}
                    whileTap={{ scale: 0.94 }}
                    onClick={() => handleApplyTweak(tweak.append)}
                  >
                    + {tweak.label}
                  </motion.button>
                ))}
              </div>
            </div>

            <div className="focus-actions">
              <button
                type="button"
                className="ghost-btn focus-back-btn"
                onClick={handleCancelSelection}
              >
                <ArrowRight size={15} />
                <span>رجوع للكروت</span>
              </button>
              <button
                type="submit"
                className="amber-btn focus-send-btn"
                disabled={!draftText.trim()}
              >
                <span>ابعت السؤال</span>
                <Send size={15} />
              </button>
            </div>
          </motion.form>
        </div>
      )}
    </LayoutGroup>
  );
}
