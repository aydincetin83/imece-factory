// Kapı kuralları: hangi kapı koşar, hangi bulgu işi durdurur. Yan etkisi yoktur.
import type { ResolvedProject } from "../config.ts";
import type { SpecMeta } from "./context.ts";

export const isBug = (labels: string) => { try { return (JSON.parse(labels || "[]") as string[]).includes("bug"); } catch { return false; } };

/**
 * Kırmızı kanıtı olmayan iş kullanıcıya mı sorulsun? Yalnız hata (bug) işlerinde: test yazarı "yeniden üretemedim" dediyse
 * ya da son denemede de kırmızı test yoksa. Diğer işlerde kırmızı kanıtı zorunludur (geri bildirimle döner, sınırda takılır).
 */
export function askRepro(o: { bug: boolean; proven: boolean; declared: boolean; lastAttempt: boolean }) {
  return o.bug && !o.proven && (o.declared || o.lastAttempt);
}

/** Güvenlik ajanını gerektiren dosya yolları (standard profil): yetki, API, migration, gizli bilgi, ödeme. */
const SENSITIVE_PATH = /(^|\/)(auth\w*|login|session\w*|tokens?|passw\w*|permissions?|roles?|rbac|acl|security|crypto|secrets?|payments?|billing|migrations?|middleware|api|routes?)(\/|\.|-|_|$)|\.sql$/i;

type Gate = "testWrite" | "security" | "prReview" | "targeted";
/** Profil ve ayara göre bir kapının bu işte koşup koşmayacağı. stages.<aşama>: off her zaman kapatır. */
export function gateOn(p: ResolvedProject, gate: Gate, spec: SpecMeta, changedFiles: string[] = []): { on: boolean; why: string } {
  if (gate !== "targeted" && p.stagesResolved[gate] === "off") return { on: false, why: "ayarda kapalı" };
  if (p.profile === "strict") return { on: true, why: "sıkı profil" };
  if (p.profile === "lite") return { on: false, why: "hafif profil" };
  if (gate === "testWrite" && spec.risk === "low") return { on: false, why: "standart profil, düşük riskli iş" };
  if (gate === "security") {
    const hits = changedFiles.filter((f) => SENSITIVE_PATH.test(f));
    if (spec.risk === "high") return { on: true, why: "yüksek risk" };
    if (spec.needsMigration) return { on: true, why: "migration var" };
    if (hits.length) return { on: true, why: `hassas dosyalar: ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? "…" : ""}` };
    return { on: false, why: "standart profil, hassas dosya/migration/yüksek risk yok" };
  }
  return { on: true, why: "standart profil" };
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["AWS anahtarı", /AKIA[0-9A-Z]{16}/], ["Özel anahtar", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["GitHub token", /gh[pousr]_[A-Za-z0-9]{30,}/], ["Anthropic/OpenAI anahtarı", /sk-(ant-)?[A-Za-z0-9_-]{20,}/],
  ["Google API anahtarı", /AIza[0-9A-Za-z_-]{35}/], ["Slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
];
const ASSIGNMENT = /(?:password|passwd|secret|api[_-]?key)\s*[:=]\s*["']([^"'\s]{8,})["']/gi;
/** Arayüz metni sır değildir (password: "Password"): yalnız harflerden oluşan değer sayılmaz; gerçek sırda rakam ya da simge olur. */
const looksSecret = (v: string) => !/^[\p{L}.…:!?-]+$/u.test(v);

/** Farkın eklenen satırlarında olası sırları "dosya:satır — tür" olarak listeler. */
export function scanSecrets(diff: string) {
  const hits: string[] = [];
  let file = "", line = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) { file = l.replace(/^\+\+\+ (b\/)?/, ""); continue; }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (l.startsWith("+")) {
      for (const [name, re] of SECRET_PATTERNS) if (re.test(l)) hits.push(`${file}:${line} — ${name}`);
      if ([...l.matchAll(ASSIGNMENT)].some((m) => looksSecret(m[1]))) hits.push(`${file}:${line} — Parola ataması`);
    }
    if (!l.startsWith("-")) line++;
  }
  return hits;
}
