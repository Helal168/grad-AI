export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export async function analyzeVisionImage(file, signal) {
  if (!file) {
    throw new Error("لم يتم اختيار صورة.");
  }
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error("الملف المختار ليس صورة صالحة (PNG / JPG / WebP).");
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error("حجم الصورة أكبر من الحد المسموح (10 ميجابايت).");
  }

  const form = new FormData();
  form.append("image", file, file.name || "image.png");

  const res = await fetch("/api/vision", {
    method: "POST",
    body: form,
    signal,
  });

  if (res.status === 429) {
    throw new Error("تحليل صورة آخر قيد التنفيذ الآن. انتظر لحظة وجرّب تاني.");
  }
  if (res.status === 413) {
    throw new Error("حجم الصورة أكبر من الحد المسموح (10 ميجابايت).");
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "حدث خطأ أثناء تحليل الصورة.");
  }

  const text = String(data?.formatted ?? data?.cleaned ?? data?.raw ?? "").trim();
  if (!text) {
    throw new Error("لم يتم استخراج نص واضح من الصورة. جرّب صورة أوضح.");
  }

  return {
    text,
    topic: data?.topic ?? "",
    raw: data?.raw ?? "",
    cleaned: data?.cleaned ?? "",
    model: data?.model ?? "",
    latencyMs: data?.latencyMs ?? null,
  };
}
