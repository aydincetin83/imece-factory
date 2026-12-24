// Süreç çalıştırma: satır satır akış, zaman aşımı, iptal. Kabuk yalnız yapılandırmadaki komutlar için kullanılır.
import { spawn } from "node:child_process";
import path from "node:path";

export type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean };
export type RunOpts = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  maxBuffer?: number;
  /** Komut bitince arka planda bıraktığı süreçleri de öldürür (ajanlar ve proje komutları; ör. "next start &"). */
  reap?: boolean;
};

// Alt süreçler factory'yi çalıştıran Node sürümünü kullanır (ör. node@22), kullanıcının PATH'indeki eski sürümü değil.
const NODE_BIN = path.dirname(process.execPath);
const basePath = `${NODE_BIN}:${process.env.PATH ?? ""}`;

/** Çalışan süreç grupları: factory kapanırken geride test sunucusu ya da ajan kalmasın diye öldürülür. */
const groups = new Set<number>();
function signalGroup(pid: number, sig: NodeJS.Signals) {
  try { process.kill(-pid, sig); } catch { /* grup zaten bitti */ }
}
function killAll() { for (const pid of groups) signalGroup(pid, "SIGKILL"); }
process.on("exit", killAll);

export function run(cmd: string, args: string[], o: RunOpts = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) { reject(new Error("iptal edildi")); return; }
    const env = { ...process.env, PATH: basePath, ...o.env } as NodeJS.ProcessEnv;
    // detached: her komut kendi süreç grubundadır; durdurunca yalnız kabuk değil, başlattığı test/sunucu süreçleri de ölür.
    // Yoksa torun süreçler portları tutar ve çıktı kanalları açık kaldığı için iş sonsuza dek bekler.
    const child = spawn(cmd, args, { cwd: o.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const pid = child.pid;
    if (pid) groups.add(pid);
    let timedOut = false;
    const max = o.maxBuffer ?? 4_000_000;
    const out = { stdout: "", stderr: "" }, partial = { stdout: "", stderr: "" };
    for (const s of ["stdout", "stderr"] as const) {
      child[s].setEncoding("utf8"); // çok baytlı karakterler parça sınırında bozulmasın
      child[s].on("data", (text: string) => {
        if (out[s].length < max) out[s] += text;
        if (!o.onLine) return;
        const lines = (partial[s] + text).split("\n");
        partial[s] = lines.pop()!;
        for (const l of lines) o.onLine(l, s);
      });
    }
    const kill = () => {
      if (!pid) return;
      signalGroup(pid, "SIGTERM");
      setTimeout(() => signalGroup(pid, "SIGKILL"), 5000).unref();
    };
    const timer = o.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, o.timeoutMs) : undefined;
    o.signal?.addEventListener("abort", kill, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", kill);
      if (pid) groups.delete(pid);
    };
    child.stdin.on("error", () => { /* süreç girdiyi okumadan kapandı (EPIPE); sonucu çıkış kodu söyler */ });
    child.on("error", (e) => { cleanup(); reject(e); });
    // Komut bitti ama arka planda bıraktığı süreç çıktı kanalını tutuyorsa "close" hiç gelmez: kalanları temizle.
    if (o.reap) child.on("exit", () => { if (pid) setTimeout(() => { if (groups.has(pid)) signalGroup(pid, "SIGKILL"); }, 3000).unref(); });
    child.on("close", (code) => {
      cleanup();
      if (pid && o.reap) signalGroup(pid, "SIGKILL"); // kalan sunucular sonraki adımın portunu tutmasın
      if (o.onLine) for (const s of ["stdout", "stderr"] as const) if (partial[s]) o.onLine(partial[s], s);
      resolve({ code: code ?? (timedOut ? 124 : 1), ...out, timedOut });
    });
    child.stdin.end(o.input);
  });
}

export function sh(script: string, o: RunOpts = {}) {
  return run("/bin/bash", ["-lc", script], { reap: true, ...o });
}

export async function must(cmd: string, args: string[], o: RunOpts = {}) {
  const r = await run(cmd, args, o);
  if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} → ${r.code}: ${(r.stderr || r.stdout).trim().slice(-800)}`);
  return r.stdout;
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(new Error("iptal edildi")); return; }
  const stop = () => { clearTimeout(t); reject(new Error("iptal edildi")); };
  const t = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  signal?.addEventListener("abort", stop, { once: true });
});

export async function which(cmd: string) {
  const r = await run("/bin/bash", ["-lc", `command -v ${JSON.stringify(cmd)}`]).catch(() => null);
  return r && r.code === 0 ? r.stdout.trim() : null;
}

export const tail = (s: string, n = 6000) => (s.length > n ? "…" + s.slice(-n) : s);
export const head = (s: string, n = 6000) => (s.length > n ? s.slice(0, n) + "…" : s);

const TAP_FAIL = /^\s*not ok \d+/;
const TAP_NEXT = /^\s*(# Subtest:|ok \d+|not ok \d+|# (tests|pass|fail) \d+)/;
const OTHER_FAIL = /error TS\d+|^\s*\d+\) .+›|^\s*✘ /;

/**
 * Test çıktısının ajana gidecek özeti: önce başarısız test blokları (TAP "not ok", tsc "error TS", Playwright ✘),
 * sonra çıktının sonu. Yalnız son kısmı göndermek, uzun çıktılarda kırılan testi kesip atıyordu.
 */
export function failureExcerpt(out: string, n = 6000) {
  const lines = out.split("\n");
  const blocks: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const tap = TAP_FAIL.test(lines[i]);
    if (!tap && !OTHER_FAIL.test(lines[i])) continue;
    const block = [lines[i]];
    if (tap) {
      for (let j = i + 1; j < lines.length && block.length < 40 && !TAP_NEXT.test(lines[j]); j++) block.push(lines[j]);
    }
    const key = block.join("\n").replace(/duration_ms: [\d.]+/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    blocks.push(block.join("\n"));
  }
  if (!blocks.length) return tail(out, n);
  const fails = head(blocks.join("\n\n"), Math.floor(n * 0.7));
  return `Başarısız olanlar:\n${fails}\n\nÇıktının sonu:\n${tail(out, Math.max(800, n - fails.length))}`;
}
