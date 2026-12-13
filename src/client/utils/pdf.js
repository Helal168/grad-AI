export const DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024;

async function readNdjsonStream(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      onEvent(JSON.parse(line));
    }
  }
  const tail = buf.trim();
  if (tail) {
    onEvent(JSON.parse(tail));
  }
}

export async function listPdfs() {
  const res = await fetch("/api/pdf");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.docs) ? data.docs : [];
}

export async function getPdf(docId) {
  const res = await fetch(`/api/pdf/${encodeURIComponent(docId)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return data?.doc ?? null;
}

export async function deletePdf(docId) {
  const res = await fetch(`/api/pdf/${encodeURIComponent(docId)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.error || "تعذّر حذف الملف.");
  }
  return res.json();
}

export function getPdfPagePreviewUrl(docId, page) {
  return `/api/pdf/${encodeURIComponent(docId)}/page/${encodeURIComponent(page)}/preview`;
}

export async function uploadPdfStream(file, opts = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_PDF_BYTES;
  if (!file) throw new Error("لم يتم اختيار ملف PDF.");
  const isPdf =
    file.type === "application/pdf" ||
    String(file.name ?? "").toLowerCase().endsWith(".pdf");
  if (!isPdf) {
    throw new Error("الملف المختار ليس PDF صالح.");
  }
  if (file.size > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`حجم ملف الـ PDF أكبر من الحد المسموح (${mb} ميجابايت).`);
  }

  const form = new FormData();
  form.append("file", file, file.name || "document.pdf");
  if (opts.title) form.append("title", opts.title);

  const res = await fetch("/api/pdf/upload", {
    method: "POST",
    body: form,
    signal: opts.signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => null);
    throw new Error(errData?.error || `حدث خطأ أثناء رفع الملف (HTTP ${res.status}).`);
  }

  let finalDoc = null;
  let finalWarnings = [];
  let streamErr = null;

  await readNdjsonStream(res, (ev) => {
    if (ev.type === "progress") {
      opts.onProgress?.(ev);
    } else if (ev.type === "warning") {
      opts.onWarning?.(ev.message);
    } else if (ev.type === "done") {
      finalDoc = ev.doc ?? null;
      finalWarnings = Array.isArray(ev.warnings) ? ev.warnings : [];
    } else if (ev.type === "error") {
      streamErr = ev.message || "تعذّرت معالجة ملف الـ PDF.";
    }
  });

  if (streamErr) throw new Error(streamErr);
  if (!finalDoc) throw new Error("انقطع الاتصال قبل اكتمال معالجة الـ PDF.");
  return { doc: finalDoc, warnings: finalWarnings };
}

export async function explainPdfDiagramStream(docId, opts = {}) {
  const res = await fetch(`/api/pdf/${encodeURIComponent(docId)}/explain-diagram`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      page: opts.page,
      prompt: opts.prompt || "",
      force: Boolean(opts.force),
      model: opts.model || "",
      indexInRag: opts.indexInRag !== false,
    }),
    signal: opts.signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => null);
    throw new Error(errData?.error || `تعذّر شرح الرسمة (HTTP ${res.status}).`);
  }

  let donePayload = null;
  let streamErr = null;

  await readNdjsonStream(res, (ev) => {
    if (ev.type === "status") {
      opts.onStatus?.(ev);
    } else if (ev.type === "token") {
      opts.onToken?.(ev.text);
    } else if (ev.type === "done") {
      donePayload = ev;
    } else if (ev.type === "error") {
      streamErr = ev.message || "تعذّر شرح الرسمة.";
    }
  });

  if (streamErr) throw new Error(streamErr);
  if (!donePayload) throw new Error("انقطع الاتصال قبل اكتمال شرح الرسمة.");
  return donePayload;
}
