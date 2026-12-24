// Her iş kendi git worktree'sinde, kendi factory/* branch'inde çalışır; kullanıcının çalışma ağacına dokunulmaz.
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { dataDir } from "./config.ts";
import { must, run, type RunOpts } from "./proc.ts";

// Süre sınırı: parola soran ya da yanıt vermeyen bir uzak depo işi sonsuza dek bekletmesin.
const OPTS: RunOpts = { timeoutMs: 5 * 60_000, env: { GIT_TERMINAL_PROMPT: "0" } };
/** Git komutu; başarısızsa hata fırlatır, çıktıyı kırpılmış döndürür. */
export const git = async (dir: string, args: string[], o: RunOpts = {}) => (await must("git", ["-C", dir, ...args], { ...OPTS, ...o })).trim();
/** Git komutu; yalnız başarılı olup olmadığını döndürür. */
export const gitOk = async (dir: string, args: string[]) => (await run("git", ["-C", dir, ...args], OPTS)).code === 0;

export const headSha = (dir: string) => git(dir, ["rev-parse", "HEAD"]);
export const fetchBase = (dir: string, base: string) => git(dir, ["fetch", "origin", base]);
export const isAncestor = (dir: string, a: string, b: string) => gitOk(dir, ["merge-base", "--is-ancestor", a, b]);
/** İşin ana daldan ayrıldığı nokta. İşin kendi değişikliği buradan ölçülür; ana dala sonradan gelenler sayılmaz. */
export const mergeBase = (dir: string, base: string) => git(dir, ["merge-base", `origin/${base}`, "HEAD"]);

/** Yerel ana dalda push edilmemiş commit'ler. Factory origin'i esas alır; bunlar ne işe ne yayına girer. */
export const unpushedLocal = (repoPath: string, base: string) => git(repoPath, ["log", "--oneline", `origin/${base}..${base}`]).catch(() => "");

/** İki commit'in birleşimini çalışma ağacına dokunmadan hesaplar: sonuç ağacı ve çakışan dosyalar. */
export async function mergeTree(dir: string, a: string, b: string) {
  const r = await run("git", ["-C", dir, "merge-tree", "--write-tree", "--name-only", "--no-messages", a, b], OPTS);
  if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-tree: ${r.stderr.trim()}`); // 1: çakışma var
  const [tree, ...conflicted] = r.stdout.trim().split("\n");
  return { tree, conflicted };
}

export function slug(s: string) {
  const map: Record<string, string> = { ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u", Ç: "c", Ğ: "g", İ: "i", Ö: "o", Ş: "s", Ü: "u" };
  return s.replace(/[çğıöşüÇĞİÖŞÜ]/g, (c) => map[c] ?? c).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "is";
}

export async function prepareWorktree(repoPath: string, projectId: string, issue: number, title: string, base: string) {
  const branch = `factory/${issue}-${slug(title)}`;
  const dir = path.join(dataDir, "worktrees", projectId, String(issue));
  mkdirSync(path.dirname(dir), { recursive: true });
  await fetchBase(repoPath, base);
  if (existsSync(path.join(dir, ".git"))) return { branch: await git(dir, ["branch", "--show-current"]) || branch, dir };
  await gitOk(repoPath, ["worktree", "prune"]);
  const hasBranch = await gitOk(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  await git(repoPath, hasBranch ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, `origin/${base}`]);
  return { branch, dir };
}

export const removeWorktree = (repoPath: string, dir: string) => gitOk(repoPath, ["worktree", "remove", "--force", dir]);

export async function diffAgainstBase(dir: string, base: string) {
  const range = `origin/${base}...HEAD`;
  return { stat: await git(dir, ["diff", "--stat", range]), diff: await git(dir, ["diff", range], { maxBuffer: 3_000_000 }) };
}

export async function commitsAhead(dir: string, base: string) {
  return Number(await git(dir, ["rev-list", "--count", `origin/${base}..HEAD`]));
}

/** .gitignore'daki üretilmiş dosyaları (node_modules, derleme çıktısı) siler; yalnız factory'nin worktree'lerinde çağrılır. */
export const cleanIgnored = (dir: string) => git(dir, ["clean", "-ffdqX"]);

/** Bekleyen değişiklikleri commit eder. Çözülmemiş birleştirme (ajan yarıda kesildi) commit edilmez, geri alınır. */
export async function commitAll(dir: string, message: string) {
  if (await git(dir, ["ls-files", "--unmerged"])) await gitOk(dir, ["merge", "--abort"]);
  if (!(await git(dir, ["status", "--porcelain"]))) return false;
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", message]);
  return true;
}

/**
 * Ana dala sonradan giren commit'leri işin dalına birleştirir. Eski tabanda kalan iş, ana dalda çoktan düzelmiş bir
 * hataya takılıp duruyordu. "conflict": birleştirme geri alındı, çakışmayı geliştirici çözmeli.
 */
export async function syncBase(dir: string, base: string): Promise<"current" | "merged" | "conflict"> {
  await fetchBase(dir, base);
  if (await isAncestor(dir, `origin/${base}`, "HEAD")) return "current";
  await commitAll(dir, "factory: yarım kalan değişiklikler");
  if (await gitOk(dir, ["merge", "--no-edit", `origin/${base}`])) return "merged";
  const conflicted = await git(dir, ["diff", "--name-only", "--diff-filter=U"]);
  await gitOk(dir, ["merge", "--abort"]);
  if (!conflicted) throw new Error(`origin/${base} birleştirilemedi (çakışma değil; git ayarını ya da kancaları denetleyin)`);
  return "conflict";
}

/**
 * Dalı yalnız ileri iterek yayınlar (force-push yok). Ajan geçmişi yeniden yazdıysa (rebase/amend) uzaktaki eski uç
 * "-s ours" ile geçmişe bağlanır: içerik aynı kalır, push ileri sarma olur. Uzaktaki commit bu worktree'den çıkmadıysa
 * (biri PR dalına elle commit attıysa) düşürülmez, normal birleştirilir.
 */
export async function pushBranch(dir: string, branch: string) {
  const remote = `refs/remotes/origin/${branch}`;
  if (await gitOk(dir, ["fetch", "origin", `+refs/heads/${branch}:${remote}`]) && !(await isAncestor(dir, remote, "HEAD"))) {
    const ours = (await git(dir, ["log", "-g", "--format=%H", "HEAD"])).split("\n").includes(await git(dir, ["rev-parse", remote]));
    const merged = await gitOk(dir, ["merge", "--no-edit", ...(ours ? ["-s", "ours"] : []), remote]);
    if (!merged) {
      await gitOk(dir, ["merge", "--abort"]);
      throw new Error(`PR dalına (${branch}) factory dışından gelen commit'ler bu işle çakışıyor; dalı elle birleştirip yeniden deneyin.`);
    }
  }
  await git(dir, ["push", "-u", "origin", `HEAD:refs/heads/${branch}`]);
}
