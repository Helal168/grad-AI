import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";
import Header from "./components/Header";
import WelcomeHero from "./components/WelcomeHero";
import ChatMessages from "./components/ChatMessages";
import Composer from "./components/Composer";
import { VisionModal } from "./components/Modals";
import PdfModal from "./components/PdfModal";
import FlyingStars from "./components/FlyingStars";
import { listPdfs } from "./utils/pdf";

export default function App() {
  const [ollamaOnline, setOllamaOnline] = useState(null);
  const [models, setModels] = useState([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [geminiOn, setGeminiOn] = useState(false);
  const [currentMode, setCurrentMode] = useState("fast");

  const [messages, setMessages] = useState([]);
  const [history, setHistory] = useState([]);
  const [inputValue, setInputValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [activeAttach, setActiveAttach] = useState(null);

  const [voiceStatus, setVoiceStatus] = useState({ state: "idle", seconds: 0 });
  const [visionOpen, setVisionOpen] = useState(false);
  const [pdfOpen, setPdfOpen] = useState(false);
  const [pdfModalFocus, setPdfModalFocus] = useState(null);
  const [pdfDocs, setPdfDocs] = useState([]);
  const [activeDocIds, setActiveDocIds] = useState([]);
  const [ragScope, setRagScope] = useState("uploaded"); // "uploaded" | "both"
  const [pdfLimits, setPdfLimits] = useState(null);
  const [visionModel, setVisionModel] = useState("qwen3.5:2b");
  const [welcomeKey, setWelcomeKey] = useState(0);

  const controllerRef = useRef(null);
  const chatRef = useRef(null);
  const composerRef = useRef(null);

  const scrollDown = useCallback(() => {
    const el = chatRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  useEffect(() => {
    if (messages.length === 0) {
      if (chatRef.current) chatRef.current.scrollTop = 0;
    } else {
      scrollDown();
    }
  }, [messages, scrollDown]);

  const applyMode = useCallback(
    (mode, syncModel = true, modelList = models) => {
      const next = mode === "deep" ? "deep" : "fast";
      setCurrentMode(next);
      if (syncModel && modelList.length > 1) {
        const bySize = [...modelList].sort((a, b) => {
          const sa = parseFloat((a.match(/(\d+(?:\.\d+)?)b/i) || [, 99])[1]);
          const sb = parseFloat((b.match(/(\d+(?:\.\d+)?)b/i) || [, 99])[1]);
          return sa - sb;
        });
        setSelectedModel(next === "fast" ? bySize[0] : bySize[bySize.length - 1]);
      }
    },
    [models]
  );

  useEffect(() => {
    let active = true;
    async function loadStatus() {
      try {
        const res = await fetch("/api/status");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const s = await res.json();
        if (!active) return;
        const names = s.models?.length ? s.models : [s.defaultModel].filter(Boolean);
        setModels(names);
        if (names.includes(s.defaultModel)) {
          setSelectedModel(s.defaultModel);
        } else if (names.length) {
          setSelectedModel(names[0]);
        }
        setGeminiOn(Boolean(s.gemini));
        setOllamaOnline(Boolean(s.ollama));
        if (s.pdfLimits) setPdfLimits(s.pdfLimits);
        if (s.visionModel) setVisionModel(s.visionModel);
      } catch {
        if (!active) return;
        setOllamaOnline(false);
      }
      try {
        const docs = await listPdfs();
        if (!active) return;
        setPdfDocs(docs);
      } catch {
        // ignore if server is starting up
      }
    }
    loadStatus();
    return () => {
      active = false;
    };
  }, []);

  async function handleSend(rawText) {
    const text = (rawText ?? "").trim();
    if (!text || busy) return;

    const userMsgId = `u-${Date.now()}`;
    const botMsgId = `b-${Date.now() + 1}`;
    const attachmentName = activeAttach?.name ?? null;

    setBusy(true);
    setActiveAttach(null);
    setInputValue("");

    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: "user", content: text, attachment: attachmentName },
      {
        id: botMsgId,
        role: "bot",
        content: "",
        tools: [],
        thinkingLabel: "بيفكر…",
        stats: "",
        error: null,
      },
    ]);

    const ac = new AbortController();
    controllerRef.current = ac;
    let acc = "";
    let done = false;

    const patchBot = (updater) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === botMsgId ? updater(m) : m))
      );
    };

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: text,
          history: history.slice(-10),
          model: selectedModel,
          mode: currentMode,
          ...(activeDocIds.length ? { docIds: activeDocIds, scope: ragScope } : {}),
        }),
        signal: ac.signal,
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";

      while (true) {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) break;
        buf += dec.decode(value, { stream: true });

        let nlIndex;
        while ((nlIndex = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nlIndex).trim();
          buf = buf.slice(nlIndex + 1);
          if (!line) continue;

          const ev = JSON.parse(line);
          if (ev.type === "token") {
            acc += ev.text;
            patchBot((m) => ({
              ...m,
              content: acc,
              thinkingLabel: "بيكتب…",
            }));
          } else if (ev.type === "reset") {
            acc = "";
            patchBot((m) => ({ ...m, content: "" }));
          } else if (ev.type === "tool") {
            patchBot((m) => ({
              ...m,
              tools: [...m.tools, ev],
              thinkingLabel: "بيراجع الكتب…",
            }));
          } else if (ev.type === "done") {
            done = true;
            const n = (ev.toolsCalled || []).length;
            const sp =
              ev.tokensPerSec > 0 ? `${ev.tokensPerSec.toFixed(1)} رمز/ث` : "";
            const stats = [
              `${Math.round(ev.seconds)}ث`,
              sp,
              n ? `${n} مرجع` : "",
            ]
              .filter(Boolean)
              .join(" · ");

            patchBot((m) => ({
              ...m,
              content: ev.answer || "",
              thinkingLabel: null,
              stats,
            }));

            setHistory((prev) => [
              ...prev,
              { role: "user", content: text },
              { role: "assistant", content: ev.answer || "" },
            ]);
          } else if (ev.type === "error") {
            done = true;
            patchBot((m) => ({
              ...m,
              thinkingLabel: null,
              error: ev.message,
            }));
          }
        }
      }

      if (!done) {
        patchBot((m) => ({
          ...m,
          thinkingLabel: null,
          error: !acc ? "انقطع الاتصال قبل اكتمال الرد." : m.error,
        }));
      }
    } catch (e) {
      if (e.name === "AbortError") {
        patchBot((m) => ({
          ...m,
          thinkingLabel: null,
          stats: "تم إيقاف الإجابة.",
        }));
      } else {
        patchBot((m) => ({
          ...m,
          thinkingLabel: null,
          error: e.message,
        }));
      }
    } finally {
      controllerRef.current = null;
      setBusy(false);
    }
  }

  function handleStop() {
    controllerRef.current?.abort();
  }

  function handleClear() {
    controllerRef.current?.abort();
    setMessages([]);
    setHistory([]);
    setWelcomeKey((k) => k + 1);
  }

  const handleTranscript = useCallback((text) => {
    const clean = (text ?? "").trim();
    if (!clean) return;
    setInputValue((prev) => {
      if (!prev.trim()) return clean;
      return /\s$/.test(prev) ? `${prev}${clean}` : `${prev} ${clean}`;
    });
  }, []);

  const handleVisionResult = useCallback((text, fileName) => {
    const clean = (text ?? "").trim();
    if (!clean) return;
    setInputValue((prev) => {
      if (!prev.trim()) return clean;
      return `${prev.trimEnd()}\n\n${clean}`;
    });
    if (fileName) {
      setActiveAttach({ name: fileName });
    }
  }, []);

  const handleOpenPdfModal = useCallback((focus = null) => {
    setPdfModalFocus(focus);
    setPdfOpen(true);
  }, []);

  const handlePdfUploaded = useCallback((doc) => {
    setPdfDocs((prev) => [doc, ...prev.filter((d) => d.id !== doc.id)]);
    setActiveDocIds((prev) => (prev.includes(doc.id) ? prev : [doc.id, ...prev].slice(0, 5)));
  }, []);

  const handlePdfUpdated = useCallback((doc) => {
    setPdfDocs((prev) => prev.map((d) => (d.id === doc.id ? doc : d)));
  }, []);

  const handlePdfDeleted = useCallback((docId) => {
    setPdfDocs((prev) => prev.filter((d) => d.id !== docId));
    setActiveDocIds((prev) => prev.filter((id) => id !== docId));
  }, []);

  const handleToggleActiveDoc = useCallback((docId) => {
    setActiveDocIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId].slice(0, 5)
    );
  }, []);

  const handleAskAboutPdfPage = useCallback((docId, promptText) => {
    if (docId) {
      setActiveDocIds((prev) => (prev.includes(docId) ? prev : [docId, ...prev].slice(0, 5)));
    }
    setInputValue(promptText);
  }, []);

  const activePdfDocs = pdfDocs.filter((d) => activeDocIds.includes(d.id));
  const showWelcome = messages.length === 0;

  return (
    <MotionConfig reducedMotion="user">
      <div className="app">
        <FlyingStars />
        <Header
          ollamaOnline={ollamaOnline}
          models={models}
          selectedModel={selectedModel}
          onModelChange={setSelectedModel}
          currentMode={currentMode}
          onModeChange={(m) => applyMode(m, true)}
          geminiOn={geminiOn}
          onClear={handleClear}
        />

        <main ref={chatRef} className={showWelcome ? "is-welcome" : ""}>
          <AnimatePresence mode="wait">
            {showWelcome ? (
              <motion.div
                key={`welcome-${welcomeKey}`}
                className="stage-view stage-welcome"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, y: -18, scale: 0.985 }}
                transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
              >
                <WelcomeHero
                  currentMode={currentMode}
                  voiceStatus={voiceStatus}
                  pdfCount={pdfDocs.length}
                  onSend={handleSend}
                  onOpenVoice={() => composerRef.current?.triggerMic()}
                  onCancelVoice={() => composerRef.current?.cancelVoice()}
                  onOpenVision={() => setVisionOpen(true)}
                  onOpenPdf={() => handleOpenPdfModal(null)}
                />
              </motion.div>
            ) : (
              <motion.div
                key="chat-stage"
                className="stage-view stage-chat"
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 10 }}
                transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
              >
                <ChatMessages
                  messages={messages}
                  onExplainPdfPage={(docId, page) => handleOpenPdfModal({ docId, page })}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </main>

        <Composer
          ref={composerRef}
          value={inputValue}
          onChange={setInputValue}
          onSend={handleSend}
          onStop={handleStop}
          busy={busy}
          activeAttach={activeAttach}
          onClearAttach={() => setActiveAttach(null)}
          activePdfDocs={activePdfDocs}
          totalPdfCount={pdfDocs.length}
          ragScope={ragScope}
          onToggleRagScope={() => setRagScope((s) => (s === "uploaded" ? "both" : "uploaded"))}
          onRemoveActivePdf={handleToggleActiveDoc}
          onOpenPdfModal={handleOpenPdfModal}
          onTranscript={handleTranscript}
          onVisionResult={handleVisionResult}
          onVoiceStateChange={setVoiceStatus}
          currentMode={currentMode}
        />

        <VisionModal
          open={visionOpen}
          onClose={() => setVisionOpen(false)}
          onExtract={handleVisionResult}
        />

        <PdfModal
          open={pdfOpen}
          onClose={() => setPdfOpen(false)}
          docs={pdfDocs}
          activeDocIds={activeDocIds}
          onToggleActiveDoc={handleToggleActiveDoc}
          onDocUploaded={handlePdfUploaded}
          onDocUpdated={handlePdfUpdated}
          onDocDeleted={handlePdfDeleted}
          onAskAboutPage={handleAskAboutPdfPage}
          initialFocus={pdfModalFocus}
          pdfLimits={pdfLimits}
          visionModel={visionModel}
        />
      </div>
    </MotionConfig>
  );
}
