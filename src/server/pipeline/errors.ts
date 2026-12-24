// İşi durduran hatalar ve sınıflandırması: hangisi kendiliğinden sürer, hangisi insana düşer.
import type { Stage } from "./context.ts";

/** İnsana düşen hata. resumeStage: "Yeniden dene" denince işin döneceği aşama (boş: kaldığı aşama). */
export class BlockError extends Error {
  readonly resumeStage?: Stage;
  constructor(msg: string, resumeStage?: Stage) { super(msg); this.resumeStage = resumeStage; }
}
/** Geçici hata (ağ, TLS, oran sınırı, model aşırı yük, zaman aşımı): önce kendiliğinden yeniden denenir. */
export class TransientError extends BlockError {}
/** Hesap hatası (kullanım limiti, oturum süresi): kod sorunu değildir. resumeAt varsa iş o saatte kendiliğinden sürer. */
export class AccountError extends BlockError {
  readonly resumeAt: Date | null;
  constructor(msg: string, resumeAt: Date | null) { super(msg); this.resumeAt = resumeAt; }
}

export const ACCOUNT = /hit your .*limit|usage limit|limit reached|limit will reset|credit balance|quota (exceeded|exhausted)|failed to authenticate|oauth (session|token)|not logged in|login required|invalid api key|\b401\b/i;
export const TRANSIENT = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network|tls|x509|certificate|rate.?limit|too many requests|\b(429|502|503|504|529)\b|overloaded|temporarily unavailable|timed? ?out|zaman aşımı|error connecting|could ?n[o']t resolve host|connection (refused|reset|closed)/i;

/** "resets 2:10am", "resets at 14:30" → bir sonraki o saat (yerel saat). Bulunamazsa null. */
export function parseResetTime(text: string, from = new Date()): Date | null {
  const m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0), ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  const d = new Date(from);
  d.setHours(h, min, 0, 0);
  if (d <= from) d.setDate(d.getDate() + 1);
  return d;
}

/** Ajanın hata metnini sınıflandırır. Limit dolduysa ama saat okunamıyorsa saat başı yeniden denenir. */
export function agentError(msg: string, error: string, from = new Date()): BlockError {
  if (ACCOUNT.test(error)) {
    const isLimit = /limit|quota/i.test(error);
    return new AccountError(msg, parseResetTime(error, from) ?? (isLimit ? new Date(from.getTime() + 60 * 60_000) : null));
  }
  return TRANSIENT.test(error) ? new TransientError(msg) : new BlockError(msg);
}
