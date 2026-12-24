// Çalıştırıcılar: "local" komutları doğrudan worktree'de koşar; "podman" her iş için yalıtılmış servis
// konteynerleri (ör. geçici PostgreSQL) açar, portları ve sırları ortama verir, iş bitince siler.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { dataDir, type Check, type ProjectConfig } from "../config.ts";
import { registerSecret } from "../events.ts";
import { withLocks } from "../locks.ts";
import { must, run, sh, sleep, type RunResult } from "../proc.ts";

export type TaskEnv = { vars: Record<string, string>; containers: string[] };

export interface Runner {
  /** Servisleri başlatır, ortam değişkenlerini üretir. */
  prepare(projectId: string, taskId: number, p: ProjectConfig, onLog: (m: string) => void): Promise<TaskEnv>;
  /** Servisler hâlâ ayakta mı? */
  alive(env: TaskEnv): Promise<boolean>;
  teardown(env: TaskEnv, onLog: (m: string) => void): Promise<void>;
}

function render(tpl: string, ctx: { services: Record<string, { port: number; host: string }>; secret: (k: string) => string }) {
  return tpl.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) => {
    const [a, b, c] = key.split(".");
    if (a === "secret" && b) return ctx.secret(b);
    if (a === "services" && b && c) {
      const s = ctx.services[b];
      if (!s) throw new Error(`tanımsız servis: ${b}`);
      return String((s as Record<string, unknown>)[c] ?? "");
    }
    throw new Error(`tanımsız şablon: ${key}`);
  });
}

function secretBag() {
  const bag: Record<string, string> = {};
  return (k: string) => {
    if (!bag[k]) { bag[k] = randomBytes(18).toString("base64url"); registerSecret(bag[k]); }
    return bag[k];
  };
}

const localRunner: Runner = {
  async prepare(_pid, _tid, p) {
    const secret = secretBag();
    const vars: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.env)) vars[k] = render(v, { services: {}, secret });
    return { vars, containers: [] };
  },
  async alive() { return true; },
  async teardown() {},
};

/** Mac yeniden başlayınca Podman makinesi kapalı kalır: bütün işleri durdurmak yerine açılır. */
async function ensurePodman(onLog: (m: string) => void) {
  const up = async () => (await run("podman", ["info"], { timeoutMs: 30_000 })).code === 0;
  if (await up()) return;
  onLog("podman: makine çalışmıyor, başlatılıyor");
  const r = await run("podman", ["machine", "start"], { timeoutMs: 180_000 });
  if (!(await up())) throw new Error(`Podman makinesi başlatılamadı: ${(r.stderr || r.stdout).trim().slice(-500)}`);
}

/** Konteynerin hangi factory'ye (veri klasörüne) ait olduğu: aynı makinedeki başka bir factory'ninkine dokunulmaz. */
const LABEL = `ai-factory=${dataDir}`;

const podmanRunner: Runner = {
  async prepare(projectId, taskId, p, onLog) {
    const secret = secretBag();
    const services: Record<string, { port: number; host: string }> = {};
    const containers: string[] = [];
    await ensurePodman(onLog);
    try {
      for (const [name, s] of Object.entries(p.services)) {
        const cname = `af-${projectId}-${taskId}-${name}`;
        await run("podman", ["rm", "-f", "-v", cname]);
        containers.push(cname); // başlatma yarıda kalsa da temizlensin
        const args = ["run", "-d", "--name", cname, "--label", LABEL, "-p", `127.0.0.1::${s.port}`];
        for (const [k, v] of Object.entries(s.env)) args.push("-e", `${k}=${render(v, { services, secret })}`);
        args.push(s.image);
        onLog(`podman: ${name} başlatılıyor (${s.image})`);
        await must("podman", args, { timeoutMs: 10 * 60_000 }); // imaj indirme dahil
        const portOut = await must("podman", ["port", cname, String(s.port)]);
        const hostPort = Number(portOut.trim().split("\n")[0].split(":").pop());
        services[name] = { port: hostPort, host: "127.0.0.1" };
        if (s.ready) {
          let ok = false;
          for (let i = 0; i < 60 && !ok; i++) {
            ok = (await run("podman", ["exec", cname, "sh", "-c", s.ready])).code === 0;
            if (!ok) await sleep(1000);
          }
          if (!ok) throw new Error(`${name} hazır olmadı`);
        }
        onLog(`podman: ${name} hazır → 127.0.0.1:${hostPort}`);
        // Mac ile Podman VM saati farklıysa zamana bağlı testler (TTL, saat koruması) yanlış kırılır.
        const t = await run("podman", ["exec", cname, "date", "+%s"]);
        const skew = Number(t.stdout.trim()) - Math.floor(Date.now() / 1000);
        if (t.code === 0 && Math.abs(skew) >= 2) {
          onLog(`⚠️ podman: konteyner saati Mac'ten ${skew > 0 ? "+" : ""}${skew} sn farklı; zamana bağlı testler yanlış kırılabilir. Hangisinin kaydığını görmek için: \`sntp time.apple.com\` (Mac) ve \`podman machine ssh chronyc tracking\` (VM). Mac için: sudo sntp -sS time.apple.com; VM için: podman machine ssh "sudo chronyc -a makestep"`);
        }
      }
      const vars: Record<string, string> = {};
      for (const [k, v] of Object.entries(p.env)) vars[k] = render(v, { services, secret });
      return { vars, containers };
    } catch (e) {
      for (const c of containers) await run("podman", ["rm", "-f", "-v", c]);
      throw e;
    }
  },
  async alive(env) {
    const r = await run("podman", ["inspect", "--format", "{{.State.Running}}", ...env.containers], { timeoutMs: 30_000 });
    return r.code === 0 && !r.stdout.includes("false");
  },
  async teardown(env, onLog) {
    for (const c of env.containers) {
      await run("podman", ["rm", "-f", "-v", c]);
      onLog(`podman: ${c} silindi`);
    }
  },
};

/** Projenin çalıştırıcısı. Servis tanımlı değilse Podman'a gerek yoktur; tanımlıysa Podman şarttır. */
export function runnerFor(p: ProjectConfig): Runner {
  const hasServices = Object.keys(p.services).length > 0;
  if (hasServices && p.runner === "local") throw new Error("Bu projede servis tanımlı (ör. PostgreSQL); Ayarlar → Çalıştırıcı: Podman seçin.");
  return hasServices ? podmanRunner : localRunner;
}

/** Bu factory'nin önceki çalışmasından kalan iş konteynerlerini siler (sunucu açılışı). */
export async function removeStaleContainers() {
  const r = await run("podman", ["ps", "-aq", "--filter", `label=${LABEL}`], { timeoutMs: 30_000 }).catch(() => null);
  const ids = r?.stdout.trim().split("\n").filter(Boolean) ?? [];
  if (ids.length) await run("podman", ["rm", "-f", "-v", ...ids], { timeoutMs: 60_000 });
}

export async function podmanStatus() {
  const r = await run("podman", ["machine", "list", "--format", "{{.Name}} {{.Running}} {{.CPUs}} {{.Memory}}"], { timeoutMs: 15_000 }).catch(() => null);
  if (!r || r.code !== 0) return { ok: false, detail: "podman yok ya da makine çalışmıyor" };
  return { ok: /true/.test(r.stdout), detail: r.stdout.trim() };
}

/** factory.yaml'daki bir kontrol komutunu worktree'de, iş ortamıyla ve kilitleriyle çalıştırır. `ready` kilit alındıktan sonra beklenir. */
export async function execCheck(projectId: string, worktree: string, workdir: string, c: Check, env: TaskEnv, signal: AbortSignal,
  onLine: (l: string) => void, ready?: () => Promise<void>): Promise<RunResult> {
  const cwd = path.join(worktree, c.cwd ?? workdir);
  return withLocks(c.locks.map((l) => `${projectId}:${l}`), async () => {
    await ready?.();
    return sh(c.run, { cwd, env: { ...env.vars, CI: "1", FORCE_COLOR: "0" }, timeoutMs: c.timeoutMin * 60_000, signal, onLine: (l) => onLine(l) });
  });
}
