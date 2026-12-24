// Otonom karar: analistin soruları kritik değilse factory önerilen seçenekle ilerler; kritikse insana sorar.
// Kritiklik yalnız modelin beyanına bırakılmaz: risk/migration bayrakları ve konu listesi her zaman sordurur.
import type { ProjectConfig } from "../config.ts";

export type Question = { q: string; options: string[]; recommend: string; why: string; critical: boolean; criticalWhy: string };

/** Hangi projede olursa olsun her zaman insana sorulan konular (kelime başı eşleşir, büyük/küçük harf duyarsız). */
export const BUILTIN_CRITICAL_TOPICS = [
  "migration", "şema", "schema", "veritabanı", "veri silme", "kalıcı sil", "silinsin", "geri alınamaz", "geri dönüşsüz",
  "ödeme", "para", "ücret", "fatura", "abonelik", "yetki", "kimlik doğrulama", "parola", "şifre", "güvenlik",
  "kişisel veri", "kvkk", "gdpr", "gizlilik", "yasal", "sözleşme", "kullanım koşulları", "production", "canlı veri",
];

export function normalizeQuestion(x: unknown): Question {
  if (typeof x === "string") return { q: x, options: [], recommend: "", why: "", critical: false, criticalWhy: "" };
  const o = (x ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    q: str(o.q) || str(o.question) || JSON.stringify(o),
    options: Array.isArray(o.options) ? o.options.filter((v): v is string => typeof v === "string") : [],
    recommend: str(o.recommend) || str(o.recommendation),
    why: str(o.why),
    critical: o.critical === true,
    criticalWhy: str(o.criticalWhy),
  };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Konu metinde kelime başı olarak geçiyor mu ("para" → "para iadesi" evet, "parametre" hayır, "kalıcı sil" → "kalıcı silme" evet). */
export function mentions(text: string, topic: string) {
  const t = topic.toLocaleLowerCase("tr").trim();
  if (!t) return false;
  const end = t.length <= 4 ? "(?![\\p{L}\\p{N}])" : "";
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc(t)}${end}`, "u").test(text.toLocaleLowerCase("tr"));
}

export type Assessment = { auto: boolean; reasons: string[] };

export function assess(cfg: ProjectConfig["autonomy"], meta: { risk?: string; needsMigration?: boolean }, qs: Question[], autoRoundsSoFar: number): Assessment {
  const reasons: string[] = [];
  if (cfg.decisions !== "auto") return { auto: false, reasons: ["otonom karar kapalı"] };
  if (autoRoundsSoFar >= cfg.maxAutoRounds) reasons.push(`${cfg.maxAutoRounds} tur otomatik karar verildi, analist hâlâ soruyor`);
  if (meta.risk === "high") reasons.push("analist riski yüksek buldu");
  if (meta.needsMigration) reasons.push("migration / şema değişikliği var");
  const topics = [...BUILTIN_CRITICAL_TOPICS, ...cfg.criticalTopics];
  qs.forEach((q, i) => {
    const n = i + 1;
    if (q.critical) reasons.push(`soru ${n}: analist kritik dedi${q.criticalWhy ? ` (${q.criticalWhy})` : ""}`);
    if (!q.recommend) reasons.push(`soru ${n}: önerilen seçenek yok`);
    const text = [q.q, ...q.options, q.recommend].join("\n");
    const hit = topics.filter((t) => mentions(text, t));
    if (hit.length) reasons.push(`soru ${n}: kritik konu (${[...new Set(hit)].join(", ")})`);
  });
  return { auto: reasons.length === 0, reasons };
}

export function questionsText(qs: Question[]) {
  return qs.map((q, i) => [
    `${i + 1}. ${q.q}`,
    ...q.options.map((o, j) => `   ${String.fromCharCode(65 + j)}) ${o}`),
    ...(q.recommend ? [`   → Öneri: ${q.recommend}${q.why ? ` — ${q.why}` : ""}`] : []),
  ].join("\n")).join("\n");
}

export function autoAnswerText(qs: Question[]) {
  return qs.map((q, i) => `${i + 1}. ${q.recommend}${q.why ? ` (gerekçe: ${q.why})` : ""}`).join("\n");
}
