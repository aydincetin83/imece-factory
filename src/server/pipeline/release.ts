// Yayın: işlerden bağımsız, proje başına tek "canlıya çıkış" kartı. İş merge ile biter; ana dalda birikenler tek onayla
// birlikte yayınlanır. Yayın ya da canlı bağlantısı başarısız olursa yalnız kart hata verir, işler takılmaz.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { dataDir, type ResolvedProject } from "../config.ts";
import { db, now, updateTask, type ReleaseRow, type TaskRow } from "../db.ts";
import { changed, emit, redact } from "../events.ts";
import { withLocks } from "../locks.ts";
import { sh, tail } from "../proc.ts";
import { listProjects, project } from "../projects.ts";
import { fetchBase, git, gitOk, isAncestor, removeWorktree, unpushedLocal } from "../workspace.ts";
import { issueComment, log, readAcceptance, readFileIn, readSpec, runDirOf } from "./context.ts";
import { matchesAny } from "./tests.ts";

type Scope = { p: ResolvedProject; repoPath: string };
type Guard = { ok: boolean; live: string | null; msg: string; included?: boolean };

/**
 * Canlı koruması: canlıda çalışan commit, yayınlanacak commit'in atası olmalı. Değilse yayın canlıdaki bir değişikliği
 * (ör. hiç push edilmemiş bir commit'ten yapılmış eski yayın) düşürür; factory yayınlamaz.
 * `included`: yayınlanacak commit zaten canlıda, yapılacak yayın yok.
 */
export async function liveGuard({ p, repoPath: repo }: Scope, sha: string): Promise<Guard> {
  const { deploy, baseBranch } = p;
  if (!deploy.currentRef) return { ok: true, live: null, msg: "canlı sürüm sorgusu tanımlı değil (Ayarlar → Canlıya çıkış)" };
  const r = await sh(deploy.currentRef, { cwd: repo, timeoutMs: 60_000 });
  const live = r.code === 0 ? (r.stdout.match(/\b[0-9a-f]{7,40}\b/)?.[0] ?? null) : null;
  if (!live) return { ok: false, live: null, msg: `Canlıdaki sürüm okunamadı (rc=${r.code}): ${tail(r.stdout + r.stderr, 300)}` };
  if (!(await gitOk(repo, ["cat-file", "-e", `${live}^{commit}`]))) {
    return { ok: false, live: null, msg: `Canlıdaki commit ${live} bu depoda yok (başka bir makineden ya da push edilmemiş koddan yayınlanmış olabilir). Yayın canlıdaki değişiklikleri düşürebilir.` };
  }
  const short = sha.slice(0, 7);
  if (await isAncestor(repo, sha, live)) return { ok: true, live, included: true, msg: `${short} zaten canlıda` };
  if (!(await isAncestor(repo, live, sha))) {
    const lost = await git(repo, ["log", "--oneline", `${sha}..${live}`]).catch(() => "");
    return { ok: false, live, msg: `Canlıdaki ${live} yayınlanacak ${short} içinde yok; yayın şu commit'leri canlıdan DÜŞÜRÜR:\n${tail(lost, 1500)}\nÖnce bu commit'leri ${baseBranch}'e alın (push), sonra yeniden denetleyin.` };
  }
  return { ok: true, live, msg: `canlıdaki ${live} → ${short} (ileri sarma, kayıp yok)` };
}

/* ---- kapsam: sunucu mu, uygulama paketi mi? ---- */
export type ShipScope = "server" | "app" | "both" | "none";
/** Listelenmeyen yol sunucu sayılır: tanınmayan bir değişiklik sessizce yayınsız kalmaz. */
export function scopeOf(files: string[], { appPaths, ignore }: ResolvedProject["deploy"]): ShipScope {
  if (!appPaths.length && !ignore.length) return "server"; // ayrım tanımlı değil
  const app = files.some((f) => matchesAny(f, appPaths));
  const server = files.some((f) => !matchesAny(f, appPaths) && !matchesAny(f, ignore));
  return server ? (app ? "both" : "server") : app ? "app" : "none";
}
// --no-renames: sunucudan uygulamaya taşınan dosyanın eski yolu da görünür.
const changedBetween = async (repo: string, from: string, to: string) => (await git(repo, ["diff", "--name-only", "--no-renames", "-z", from, to])).split("\0").filter(Boolean);

/** Merge olmuş işin kapsamını kaydeder. Commit okunamazsa kayıt değişmez (boş = sunucu) ve sonraki denetimde yeniden bakılır. */
export async function saveScope({ p, repoPath }: Scope, task: TaskRow): Promise<string | null> {
  if (!task.merge_sha) return task.ship_scope;
  const files = await changedBetween(repoPath, `${task.merge_sha}^1`, task.merge_sha).catch(() => null);
  if (!files) return task.ship_scope;
  const scope = scopeOf(files, p.deploy);
  if (scope !== task.ship_scope) { updateTask(task.id, { ship_scope: scope }); changed("tasks"); }
  return scope;
}

/* ---- kart: canlı ile ana dal arasındaki fark ---- */
type Card = {
  /** Ana dalın ucu: onay verilince yayınlanacak commit. */
  target: string | null; live: string | null; commits: string[];
  /** Yayınlanacak bir şey var ve engel yok. */
  ready: boolean;
  /** Ana dal canlıdan ileride, ama fark sunucuya dokunmuyor (yalnız uygulama paketi, belge, test). */
  noServerChange: boolean;
  /** Yayını engelleyen durum; `warnings` engellemez. */
  problem: string; warnings: string[]; checkedAt: string;
};
const cards = new Map<string, Card>();

const waitingTasks = (projectId: string) => db.prepare("SELECT * FROM tasks WHERE project_id = ? AND status = 'done' AND merge_sha IS NOT NULL AND live_at IS NULL AND COALESCE(ship_scope, 'server') IN ('server', 'both') ORDER BY updated_at").all(projectId) as TaskRow[];
/** Kapsamı bilinmeyen (eski kayıt) ya da ayar değişmiş olabileceği için yayın bekleyen işler. */
const unscopedTasks = (projectId: string) => db.prepare("SELECT * FROM tasks WHERE project_id = ? AND status = 'done' AND merge_sha IS NOT NULL AND (ship_scope IS NULL OR (live_at IS NULL AND ship_scope IN ('server', 'both'))) ORDER BY updated_at").all(projectId) as TaskRow[];
const lastRelease = (projectId: string) => db.prepare("SELECT * FROM releases WHERE project_id = ? ORDER BY id DESC LIMIT 1").get(projectId) as ReleaseRow | undefined;
const setRelease = (id: number, status: string, note: string) => {
  db.prepare("UPDATE releases SET status = ?, note = ?, finished_at = ? WHERE id = ?").run(status, note, now(), id);
  changed("releases");
};
/** Bir projenin denetim ve yayınları sırayla koşar: sürüm değişirken yarım durum okunmaz, iki yayın üst üste binmez. */
const serial = <T>(projectId: string, fn: () => Promise<T>) => withLocks([`yayin:${projectId}`], fn);

/** Kartı tazeler: canlıyı okur, canlıya çıkmış işleri işaretler. Hata fırlatmaz; sonuç kartta görünür. */
export const refreshRelease = (projectId: string) => serial(projectId, () => check(projectId)).catch((e: Error) => console.error(`yayın denetimi (${projectId}): ${e.message}`));

async function check(projectId: string) {
  const { cfg: p, path: repoPath } = project(projectId), { deploy, baseBranch } = p;
  if (!deploy.enabled) { cards.delete(projectId); return; }
  const card: Card = { target: null, live: null, commits: [], ready: false, noServerChange: false, problem: "", warnings: [], checkedAt: "" };
  try {
    await fetchBase(repoPath, baseBranch);
    card.target = await git(repoPath, ["rev-parse", `origin/${baseBranch}`]);
    for (const t of unscopedTasks(projectId)) await saveScope({ p, repoPath }, t);
    const guard = await liveGuard({ p, repoPath }, card.target);
    // Sorgu tanımlı değilse canlı, factory'nin son başarılı yayınıdır.
    card.live = guard.live ? await git(repoPath, ["rev-parse", guard.live]) : deploy.currentRef ? null : lastReleased(projectId);
    const included = guard.included || card.live === card.target;
    if (!guard.ok) card.problem = guard.msg;
    const ahead = guard.ok && !included;
    card.noServerChange = ahead && !!card.live && ["app", "none"].includes(scopeOf(await changedBetween(repoPath, card.live, card.target), p.deploy));
    card.ready = ahead && !card.noServerChange;
    if (card.live) {
      if (ahead) card.commits = (await git(repoPath, ["log", "--format=%h %s", "-n", "50", `${card.live}..${card.target}`])).split("\n").filter(Boolean);
      if (!(await confirmLive(projectId, { p, repoPath }, card.live))) card.warnings.push(`Canlıdaki ${card.live.slice(0, 7)} sağlık kontrolünden geçmiyor (${deploy.health}).`);
    }
    const unpushed = await unpushedLocal(repoPath, baseBranch);
    if (unpushed) card.warnings.push(`Yerel ${baseBranch}'de push edilmemiş commit'ler var; yayına girmez:\n${unpushed}`);
  } catch (e) {
    card.ready = false;
    card.problem = `Yayın durumu denetlenemedi: ${(e as Error).message}`;
  }
  cards.set(projectId, { ...card, checkedAt: now() });
  changed("releases");
  // Onaysız mod: yalnız merge olmuş iş varsa ve bu commit az önce başarısız olmadıysa.
  const last = lastRelease(projectId);
  if (card.ready && !deploy.requireApproval && waitingTasks(projectId).length && last?.status !== "running" && !(last?.status === "failed" && last.sha === card.target)) startRelease(projectId, card.target!);
}

const lastReleased = (projectId: string) => (db.prepare("SELECT sha FROM releases WHERE project_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1").get(projectId) as { sha: string } | undefined)?.sha ?? null;

/**
 * Canlıdaki sürümün içerdiği işleri "canlıda" yapar; kimin yayınladığı önemli değildir. Son yayın "başarısız" görünüyor ama
 * canlıdaki sürüm oysa (bağlantı koptu, sunucu kapandı) sonucu düzeltir. false: işaretlenecek sürüm sağlıksız.
 */
async function confirmLive(projectId: string, { p, repoPath }: Scope, live: string) {
  const last = lastRelease(projectId);
  const shipped: TaskRow[] = [];
  for (const t of waitingTasks(projectId)) if (await isAncestor(repoPath, t.merge_sha!, live)) shipped.push(t);
  const unconfirmed = last?.status === "failed" && last.sha === live;
  if (!shipped.length && !unconfirmed) return true;
  if (p.deploy.health && (await sh(p.deploy.health, { cwd: repoPath, timeoutMs: 60_000 })).code !== 0) return false;
  if (unconfirmed) setRelease(last.id, "done", `Yayın betiğinin sonucu alınamadı, ama sürüm canlıda ve sağlıklı. İlk hata: ${last.note}`);
  for (const task of shipped) {
    updateTask(task.id, { live_at: now() });
    log(task.id, `🚀 Canlıda (${live.slice(0, 7)})`);
    void issueComment({ p, task }, `🚀 **Canlıda** — ${live.slice(0, 10)}`);
  }
  if (shipped.length) changed("tasks");
  return true;
}

/* ---- yayın ---- */
/** Onaylanan commit'i yayınlar. Aynı projede ikinci yayın başlamaz; kart onaydan sonra değiştiyse yeniden onay istenir. */
export function startRelease(projectId: string, sha: string) {
  project(projectId);
  const card = cards.get(projectId);
  if (lastRelease(projectId)?.status === "running") throw new Error("Bu projede bir yayın zaten sürüyor.");
  if (!card) throw new Error("Yayın durumu denetleniyor; birazdan yeniden deneyin.");
  if (!card.ready) throw new Error(card.problem || "Yayınlanacak bir değişiklik yok.");
  if (card.target !== sha) throw new Error("Bu arada ana dala yeni commit girdi. Güncel listeyi görüp yeniden onaylayın.");
  const id = Number(db.prepare("INSERT INTO releases(project_id, sha, previous_sha) VALUES(?, ?, ?)").run(projectId, sha, card.live).lastInsertRowid);
  changed("releases");
  void serial(projectId, async () => {
    const error = await execute(id, projectId, sha).then(() => "", (e: Error) => e.message);
    emit({ task_id: null, agent: `deploy:${projectId}`, kind: error ? "error" : "system", message: error || `🚀 ${sha.slice(0, 7)} yayınlandı` });
    cards.delete(projectId); // eski fark geçersiz: denetim bitene kadar "Canlıya al" yeniden görünmesin
    setRelease(id, error ? "failed" : "done", error);
    await check(projectId);
  }).catch((e: Error) => console.error(`yayın (${projectId}): ${e.message}`));
  return id;
}

export const releaseLog = (id: number) => path.join(dataDir, "releases", `${id}.log`);

async function execute(id: number, projectId: string, sha: string) {
  const { cfg: p, path: repoPath } = project(projectId), d = p.deploy;
  mkdirSync(path.dirname(releaseLog(id)), { recursive: true });
  const out = (message: string) => {
    appendFileSync(releaseLog(id), `${redact(message)}\n`);
    emit({ task_id: null, agent: `deploy:${projectId}`, kind: "log", message });
  };
  const guard = await liveGuard({ p, repoPath }, sha); // karttan bu yana canlı değişmiş olabilir
  out(`canlı koruması: ${guard.msg}`);
  if (!guard.ok) throw new Error(`Canlı koruması: ${guard.msg}`);
  if (guard.included) return;
  const go = async (label: string, script: string) => {
    out(`${label}: ${script}`);
    const r = await sh(script.replaceAll("{{ref}}", sha), { cwd: dir, timeoutMs: d.timeoutMin * 60_000, onLine: out });
    out(`${label} → rc=${r.code}${r.timedOut ? ` (${d.timeoutMin} dk zaman aşımı)` : ""}`);
    return r;
  };
  const dir = path.join(dataDir, "deploy", projectId);
  await removeWorktree(repoPath, dir); // önceki yayın yarıda kaldıysa
  await gitOk(repoPath, ["worktree", "prune"]);
  await git(repoPath, ["worktree", "add", "--detach", dir, sha]);
  try {
    const r = await go("yayın", d.run);
    if (r.code !== 0) throw new Error(`Yayın betiği başarısız (rc=${r.code}${r.timedOut ? ", zaman aşımı" : ""}):\n${tail((r.stdout + r.stderr).trim(), 1200)}`);
    if (d.health && (await go("sağlık", d.health)).code !== 0) {
      if (d.rollback) await go("geri alma", d.rollback);
      throw new Error(`Yayın sonrası sağlık kontrolü başarısız; ${d.rollback ? "geri alma denendi" : "geri alma komutu tanımlı değil"}.`);
    }
  } finally {
    await removeWorktree(repoPath, dir);
  }
}

/* ---- ekran ve zamanlama ---- */
/** İşin yayın durumu: ana dalda bekliyor mu, canlıda mı, sunucu yayını hiç gerekmiyor mu (app: uygulama paketine girer, none:
 *  belge/test)? null: merge olmadı ya da projede yayın tanımlı değil. */
export function releaseState(t: TaskRow, deployable: Set<string>) {
  if (t.status !== "done" || !t.merge_sha || !deployable.has(t.project_id)) return null;
  if (t.ship_scope === "app" || t.ship_scope === "none") return t.ship_scope;
  return t.live_at ? "live" : "waiting";
}
export const deployable = () => new Set(listProjects().filter((p) => p.cfg?.deploy.enabled).map((p) => p.id));

export function listReleases() {
  return listProjects().flatMap(({ id, cfg }) => !cfg?.deploy.enabled ? [] : [{
    projectId: id, name: cfg.name, baseBranch: cfg.baseBranch, requireApproval: cfg.deploy.requireApproval,
    card: cards.get(id) ?? null, last: lastRelease(id) ?? null,
    tasks: waitingTasks(id).map((t) => {
      const dir = { runDir: runDirOf(t.id) }, spec = readSpec(dir);
      return {
        id: t.id, issue_number: t.issue_number, title: t.title, pr_url: t.pr_url, summary: spec.summary ?? "", risk: spec.risk ?? "",
        migration: !!spec.needsMigration, unproven: readAcceptance(dir).unproven ?? "", auto: readFileIn(dir.runDir, "auto-decisions.md").trim(),
      };
    }),
  }]);
}

export const refreshAllReleases = () => Promise.all([...deployable()].map(refreshRelease));
/** Canlı okunamadığı için bekleyen kartlar kendiliğinden yeniden denetlenir; sorunsuz kartta canlıya boşuna bağlanılmaz. */
export const retryReleaseChecks = () => Promise.all([...deployable()].filter((id) => cards.get(id)?.problem && waitingTasks(id).length).map(refreshRelease));
