// Motor: işi aşamadan aşamaya taşır; durdurur, sürdürür, hatayı sınıflandırıp kendiliğinden devam ya da insana bırakma kararını verir.
import { existsSync } from "node:fs";
import { db, getTask, now, updateTask } from "../db.ts";
import { changed } from "../events.ts";
import * as gh from "../github.ts";
import { project } from "../projects.ts";
import { removeStaleContainers, runnerFor } from "../runners/index.ts";
import * as ws from "../workspace.ts";
import { closeEnv, ensureEnv, syncBase } from "./checks.ts";
import { closeApprovals, issueComment, issueStatus, log, openApproval, patch, readCounters, runDirOf, setStage, stageLabel, writeCounters, type Ctx, type Stage } from "./context.ts";
import { AccountError, BlockError, TRANSIENT, TransientError } from "./errors.ts";
import { refreshRelease, saveScope } from "./release.ts";
import { stages } from "./stages.ts";

const controllers = new Map<number, AbortController>();
export const isRunning = (id: number) => controllers.has(id);
export const runningCount = (projectId: string) => [...controllers.keys()].filter((id) => getTask(id).project_id === projectId).length;

/** Servis ve kurulum isteyen aşamalar ("test" kendi kurar: önce ana dalı birleştirir). */
const NEEDS_ENV: readonly Stage[] = ["testWrite", "implement", "review", "security", "docs"];
/** Sürdürülürken önce ana dalla eşitlenen aşamalar; sonuncular eşitlenince testler baştan doğrulanır. */
const BEFORE_TEST: readonly Stage[] = ["analyze", "testWrite", "implement"];
const AFTER_TEST: readonly Stage[] = ["review", "security", "docs", "pr", "prReview"];

/** İşi hemen başlatır. Sıra ve eşzamanlılık denetimi queue.ts'tedir; doğrudan değil oradan çağrılır. */
export function startTask(taskId: number) {
  if (controllers.has(taskId)) return;
  const ac = new AbortController();
  controllers.set(taskId, ac);
  runTask(taskId, ac.signal)
    .catch((e: Error) => { // tek bir işteki beklenmeyen hata sunucuyu düşürmesin, iş de "çalışıyor" görünüp kalmasın
      if (!ac.signal.aborted) blockTask(taskId, `Beklenmeyen hata: ${e.message}`);
    })
    .finally(() => { controllers.delete(taskId); changed("tasks"); });
}

export function cancelTask(taskId: number) {
  controllers.get(taskId)?.abort();
  updateTask(taskId, { status: "cancelled", note: "kullanıcı iptal etti", resume_at: null });
  closeApprovals(taskId);
  changed("tasks");
  clearStatusLabel(taskId);
}

/** Çalışan ya da sırada bekleyen işi durdurur: panoda "Durdu" kalır, kendiliğinden sürmez; "Devam" aynı aşamadan sürdürür. */
export function stopTask(taskId: number) {
  const t = getTask(taskId);
  if (t.status !== "running" && !(t.status === "paused" && t.resume_at)) throw new Error("yalnız çalışan ya da sırada bekleyen iş durdurulur");
  controllers.get(taskId)?.abort();
  updateTask(taskId, { status: "paused", resume_at: null, note: STOPPED_NOTE });
  changed("tasks");
  clearStatusLabel(taskId);
}
const STOPPED_NOTE = "siz durdurdunuz; \"Devam\" deyince aynı aşamadan sürer";

function clearStatusLabel(taskId: number) {
  const t = getTask(taskId);
  try { void gh.setStatusLabel(project(t.project_id).cfg.repo, t.issue_number, null).catch(() => {}); } catch { /* proje bağlı değil: etiket de yok */ }
}

/** İşi insana bırakır: "Takıldı" ve Onaylar'da bir kart. */
function blockTask(taskId: number, reason: string, resumeStage?: Stage) {
  const t = getTask(taskId);
  log(taskId, reason, "error");
  updateTask(taskId, { status: "blocked", note: reason, resume_at: null, ...(resumeStage && { stage: resumeStage }) });
  openApproval(taskId, "attention", `Takıldı: #${t.issue_number} ${t.title}`, reason);
}

/** İşi duraklatır; `at` saatinde zamanlayıcı aynı aşamadan sürdürür. Saat veritabanındadır, sunucu yeniden başlasa da kaybolmaz. */
function pauseUntil(taskId: number, at: Date, why: string) {
  const time = at.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  const note = `${why}; ${time} civarında aynı aşamadan kendiliğinden sürecek`;
  updateTask(taskId, { status: "paused", resume_at: at.toISOString(), note });
  log(taskId, `⏸ ${note}`);
}

async function runTask(taskId: number, signal: AbortSignal) {
  updateTask(taskId, { status: "running", note: "", resume_at: null });
  changed("tasks");
  const task = getTask(taskId), p = project(task.project_id);
  const c: Ctx = { task, p: p.cfg, repoPath: p.path, runDir: runDirOf(taskId), runner: runnerFor(p.cfg), env: { vars: {}, containers: [] }, envReady: false, signal };
  try {
    await issueStatus(c, "running");
    let stage = await prepare(c);
    while (stage !== "done") {
      signal.throwIfAborted();
      if (NEEDS_ENV.includes(stage)) await ensureEnv(c);
      setStage(c, stage);
      const next = await stages[stage as keyof typeof stages](c);
      signal.throwIfAborted();
      const counters = readCounters(c);
      if (counters.transient) writeCounters(c, { ...counters, transient: 0 }); // aşama geçildi: geçici hata hakkı tazelenir
      if (next === "wait") { patch(c, { status: "waiting" }); return; }
      stage = next;
    }
    setStage(c, "done");
    await finish(c);
  } catch (e) {
    if (signal.aborted) log(taskId, "iş durduruldu");
    else await handleFailure(c, e as Error);
  } finally {
    await closeEnv(c);
  }
}

/** Worktree'yi hazırlar, dalı günceller ve başlanacak aşamayı döndürür. */
async function prepare(c: Ctx): Promise<Stage> {
  const { task, p } = c;
  await ws.fetchBase(c.repoPath, p.baseBranch).catch(() => {});
  const unpushed = await ws.unpushedLocal(c.repoPath, p.baseBranch);
  if (unpushed) log(task.id, `⚠️ Yerel ${p.baseBranch}'de push edilmemiş commit'ler var; factory işi origin/${p.baseBranch}'den başlatır, bunlar işe girmez:\n${unpushed}`, "error");
  const stage = (["queued", "decision"].includes(task.stage) ? "analyze" : task.stage) as Stage;
  const beforeMerge = stage === "test" || BEFORE_TEST.includes(stage) || AFTER_TEST.includes(stage);
  if (!beforeMerge) return stage; // PR'dan sonrası worktree içeriğine değil GitHub'a bağlıdır
  if (!task.worktree || !existsSync(task.worktree)) {
    const w = await ws.prepareWorktree(c.repoPath, task.project_id, task.issue_number, task.title, p.baseBranch);
    patch(c, { branch: w.branch, worktree: w.dir });
    log(task.id, `worktree: ${w.dir} (${w.branch})`);
  }
  if (stage === "test") return stage; // test aşaması eşitlemeyi ve çakışmayı kendisi yönetir
  const synced = await syncBase(c);
  return synced !== "current" && AFTER_TEST.includes(stage) ? "test" : stage; // kod değişti: önceki test ve review geçersiz
}

const SHIP_NOTES: Record<string, string> = { app: "sunucu yayını gerekmiyor, uygulama paketine hazır", none: "yayın gerekmiyor" };

async function finish(c: Ctx) {
  patch(c, { status: "done", note: "" });
  await issueStatus(c, "done");
  let ship = "";
  if (c.p.deploy.enabled) {
    await ws.fetchBase(c.repoPath, c.p.baseBranch).catch(() => ""); // merge commit'i yerelde yoksa kapsam okunamaz
    ship = ` · ${c.p.baseBranch} dalında, ${SHIP_NOTES[(await saveScope(c, c.task)) ?? ""] ?? "yayın bekliyor"}`;
  }
  await issueComment(c, `✅ **AI Factory tamamladı**${c.task.pr_url ? ` — ${c.task.pr_url}` : ""} · maliyet ≈ ${c.task.cost_usd.toFixed(2)} USD${ship}`);
  if (c.task.worktree) await ws.removeWorktree(c.repoPath, c.task.worktree);
  void refreshRelease(c.task.project_id); // iş bitti; canlıya çıkış proje kartından yönetilir
}

/** Kendiliğinden yeniden deneme aralıkları (dk): kısa kesinti hemen, uzun kesinti gittikçe seyrek denenir. */
const RETRY_MINUTES = [2, 10, 30];

async function handleFailure(c: Ctx, e: Error) {
  const id = c.task.id;
  const msg = e instanceof BlockError ? e.message : `Beklenmeyen hata: ${e.message}`;
  if (e instanceof AccountError && e.resumeAt) {
    log(id, msg, "error");
    pauseUntil(id, new Date(Math.max(Date.now() + 60_000, e.resumeAt.getTime() + 2 * 60_000)), "kullanım limiti doldu (deneme hakkı harcanmadı)");
    return;
  }
  // Sınıflandırılmış (BlockError) hatada metne bakılmaz: test çıktısında "timeout" geçebilir.
  const transient = e instanceof TransientError || (!(e instanceof BlockError) && TRANSIENT.test(msg));
  const counters = readCounters(c), max = c.p.autonomy.transientRetries;
  if (transient && counters.transient < max) {
    writeCounters(c, { ...counters, transient: counters.transient + 1 });
    log(id, msg, "error");
    pauseUntil(id, new Date(Date.now() + RETRY_MINUTES[counters.transient] * 60_000), `geçici hata (yeniden deneme ${counters.transient + 1}/${max})`);
    return;
  }
  const at = stageLabel(c.task.stage);
  blockTask(id, msg, e instanceof BlockError ? e.resumeStage : undefined);
  await issueStatus(c, "blocked");
  await issueComment(c, `🛑 **AI Factory takıldı** (${at})\n\n${msg}`);
}

/** Sunucu kapanırken yarıda kalan işler aynı aşamadan kendiliğinden sürer. Yarıda kalan yayın tekrarlanmaz: gerçek sonucu canlı denetimi söyler. */
export async function recoverOnBoot() {
  db.prepare("UPDATE stage_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(now());
  db.prepare("UPDATE tasks SET status = 'paused', resume_at = ?, note = 'sunucu yeniden başladı; sırası gelince kendiliğinden sürecek' WHERE status = 'running'").run(now());
  db.prepare("UPDATE releases SET status = 'failed', finished_at = ?, note = 'Sunucu yayın sürerken kapandı.' WHERE status = 'running'").run(now());
  // Eski akışta canlı onayı işin aşamasıydı: merge olmuş bu işler merge aşamasından geçip biter, yayın kartına düşer.
  db.prepare("UPDATE approvals SET status = 'superseded', resolved_at = ? WHERE kind = 'deploy' AND status = 'pending'").run(now());
  db.prepare("UPDATE tasks SET stage = 'merge', status = 'paused', resume_at = ? WHERE stage IN ('deployApproval', 'deploy') AND status <> 'cancelled'").run(now());
  await removeStaleContainers();
}
