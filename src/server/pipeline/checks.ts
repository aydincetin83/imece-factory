// İşin çalışma ortamı: servisler, kurulum, ana dalla eşitleme ve proje kontrollerinin koşulması.
import { existsSync } from "node:fs";
import path from "node:path";
import type { Check } from "../config.ts";
import { emit } from "../events.ts";
import { sleep, tail } from "../proc.ts";
import { execCheck } from "../runners/index.ts";
import * as ws from "../workspace.ts";
import { log, readRun, rmRun, writeRun, type Ctx } from "./context.ts";
import { BlockError, TRANSIENT, TransientError } from "./errors.ts";
import * as T from "./tests.ts";

/** Kurulumun eksiksiz bittiği ana dal commit'i. Dal başka bir tabana geçtiyse (ya da kurulum yarım kaldıysa) baştan kurulur. */
const SETUP_DONE = "setup-done.txt";

async function runCheck(c: Ctx, ch: Check, label: string, ready?: () => Promise<void>) {
  log(c.task.id, label);
  let out = "";
  const r = await execCheck(c.task.project_id, c.task.worktree!, c.p.workdir, ch, c.env, c.signal, (l) => {
    out += l + "\n";
    emit({ task_id: c.task.id, kind: "log", agent: "runner", message: l });
  }, ready);
  c.signal.throwIfAborted();
  const code = r.timedOut ? 124 : r.code;
  log(c.task.id, `${ch.name} → rc=${code}${r.timedOut ? " (zaman aşımı)" : ""}`);
  // Servis çalışırken kapandıysa (Podman yeniden başladı, konteyner silindi) kırık koda ait değildir; deneme hakkı harcanmaz.
  if (code !== 0 && !(await alive(c))) {
    await closeEnv(c);
    throw new TransientError(`${ch.name} sırasında servis konteyneri kapandı; ortam yeniden kurulacak`);
  }
  return { name: ch.name, code, out };
}

/** Kontrolleri sırayla koşar; zorunlu bir kontrol kırılınca durur. */
export async function runChecks(c: Ctx, list: Check[], label: string, o: { ignoreCreates?: boolean } = {}) {
  const results: Array<{ name: string; code: number; out: string; optional: boolean }> = [];
  for (const ch of list) {
    if (!o.ignoreCreates && ch.creates && existsSync(path.join(c.task.worktree!, ch.cwd ?? c.p.workdir, ch.creates))) {
      log(c.task.id, `${label}: ${ch.name} atlandı (${ch.creates} var)`);
      continue;
    }
    const r = await runCheck(c, ch, `${label}: ${ch.name} → ${ch.run}`);
    results.push({ ...r, optional: ch.optional });
    if (r.code !== 0 && !ch.optional) break;
  }
  const failed = results.filter((r) => r.code !== 0 && !r.optional);
  const summary = results.map((r) => `- ${r.name}: rc=${r.code}${r.optional ? " (isteğe bağlı)" : ""}`).join("\n");
  return { ok: failed.length === 0, summary, failed, results };
}

/** Port, kapanmakta olan önceki adımda ya da başka işteki bir ajanın kendi testinde olabilir: takılmadan önce 15 dk beklenir. */
async function waitForPort(c: Ctx, rule: string, port: number, tries = 90) {
  for (let i = 0; await T.portBusy(port); i++) {
    if (i === 0) log(c.task.id, `${rule}: ${port} portu dolu; boşalması bekleniyor`);
    if (i >= tries) throw new BlockError(`${rule}: ${port} portu dolu (büyük ihtimalle açık bir geliştirme sunucusu). Kapatıp "Yeniden dene" deyin.`);
    await sleep(10_000, c.signal);
  }
}

/** Hedefli test kurallarını seçilen dosyalarla koşar. */
export async function runTargeted(c: Ctx, files: string[], use: "red" | "test") {
  const { groups, uncovered } = T.groupTargeted(c.p.tests.targeted, files, use);
  const results: Array<{ name: string; files: string[]; code: number; out: string; ui: boolean }> = [];
  for (const g of groups) {
    const r = await runCheck(c, T.targetedCheck(g.rule, g.files, c.p.workdir), `${use === "red" ? "kırmızı kanıtı" : "etkilenen testler"}: ${g.rule.name} → ${g.files.join(", ")}`,
      async () => { for (const port of g.rule.ports) await waitForPort(c, g.rule.name, port); });
    results.push({ ...r, files: g.files, ui: g.rule.ui });
  }
  return { results, uncovered };
}

const alive = async (c: Ctx) => !c.env.containers.length || c.runner.alive(c.env);

/**
 * Servisleri başlatır ve kurulum adımlarını koşar. İş her başladığında ve dal ana daldan yeni commit aldığında (factory ya da
 * çakışmayı çözen ajan birleştirmiş olabilir) yinelenir: bağımlılık, şema ve derleme çıktısı eski tabandan kalmasın.
 */
export async function ensureEnv(c: Ctx) {
  const dir = c.task.worktree!, base = await ws.mergeBase(dir, c.p.baseBranch), sameBase = readRun(c, SETUP_DONE) === base;
  if (c.envReady && sameBase && await alive(c)) return;
  await closeEnv(c);
  try {
    c.env = await c.runner.prepare(c.task.project_id, c.task.id, c.p, (m) => log(c.task.id, m));
  } catch (e) {
    throw new TransientError(`Çalışma ortamı açılamadı: ${(e as Error).message}`);
  }
  c.envReady = true;
  rmRun(c, SETUP_DONE);
  if (!sameBase) await ws.cleanIgnored(dir);
  const setup = await runChecks(c, c.p.setup, "kurulum", { ignoreCreates: !sameBase });
  if (!setup.ok) {
    const msg = `Ortam kurulumu başarısız:\n${setup.failed.map((f) => `${f.name}: ${tail(f.out, 2000)}`).join("\n")}`;
    throw TRANSIENT.test(msg) ? new TransientError(msg) : new BlockError(msg);
  }
  writeRun(c, SETUP_DONE, base);
}

export async function closeEnv(c: Ctx) {
  if (c.env.containers.length) await c.runner.teardown(c.env, (m) => log(c.task.id, m)).catch(() => {});
  c.env = { vars: {}, containers: [] };
  c.envReady = false;
}

/** Ana daldaki yeni commit'leri işe alır. */
export async function syncBase(c: Ctx) {
  const dir = c.task.worktree!;
  const r = await ws.syncBase(dir, c.p.baseBranch);
  if (r === "merged") log(c.task.id, `⤵ origin/${c.p.baseBranch} işin dalına birleştirildi`);
  else if (r === "conflict") log(c.task.id, `origin/${c.p.baseBranch} bu işle çakışıyor`, "error");
  return r;
}

