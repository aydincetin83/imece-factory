// Test yardımcıları: yol kalıpları, kilitli kabul testleri, hedefli (etkilenen) test seçimi ve port kontrolü.
import { createConnection } from "node:net";
import path from "node:path";
import type { Check, ProjectConfig } from "../config.ts";
import { commitAll, git, gitOk, mergeTree } from "../workspace.ts";

/** Basit glob → RegExp (`**` dizinleri, `*` tek dizin içini, `?` tek karakteri eşler). Yollar depo köküne göredir. */
export function globToRegex(g: string) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export const matchesAny = (file: string, globs: string[]) => globs.some((g) => globToRegex(g).test(file));

export type Change = { status: string; file: string };

/** `from` (commit ya da ağaç) ile HEAD arasında değişen dosyalar (yeniden adlandırma = silme + ekleme). */
export async function changedSince(dir: string, from: string): Promise<Change[]> {
  const out = await git(dir, ["diff", "--name-status", "--no-renames", from, "HEAD"]);
  return out.split("\n").filter(Boolean).map((l) => { const [status, ...rest] = l.split("\t"); return { status: status[0], file: rest.join("\t") }; });
}

/** Dosyaları `ref`'teki hâline döndürür (ref'te yoksa siler) ve commit eder. */
export async function restoreFiles(dir: string, ref: string, files: string[], message: string) {
  for (const f of files) {
    if (await gitOk(dir, ["cat-file", "-e", `${ref}:${f}`])) await git(dir, ["checkout", ref, "--", f]);
    else await gitOk(dir, ["rm", "-q", "-f", "--ignore-unmatch", "--", f]);
  }
  await commitAll(dir, message);
}

/**
 * Kilitli testlerde geliştiricinin yaptığı değişiklikleri geri alır; geri alınan dosyaları döndürür. Olması gereken hâl,
 * kilitlenen sürüm (`sha`) ile dala alınmış ana dalın (`base`) birleşimidir: ana daldan gelen test değişikliği ihlal değildir.
 * Kilitli dosyanın kendisi ana dalla çakıştıysa geliştiricinin çözümü kalır, onu review değerlendirir.
 */
export async function enforceLock(dir: string, lock: { files: string[]; sha: string }, base: string, message: string) {
  const { tree, conflicted } = await mergeTree(dir, lock.sha, base);
  const touched = (await changedSince(dir, tree)).map((x) => x.file).filter((f) => lock.files.includes(f) && !conflicted.includes(f));
  if (touched.length) await restoreFiles(dir, tree, touched, message);
  return touched;
}

/**
 * Ajanların yazdığı test yollarını depodaki gerçek dosyalara çevirir: depo köküne göre, çalışma dizinine göre
 * ya da yalnız dosya adı olabilir. Bulunamayan ya da birden fazla dosyaya uyan adlar atlanır.
 */
export async function resolveRepoPaths(dir: string, workdir: string, list: unknown): Promise<string[]> {
  if (!Array.isArray(list)) return [];
  const all = (await git(dir, ["ls-files"])).split("\n").filter(Boolean);
  const set = new Set(all);
  const out = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const f = raw.split(/\s|:/)[0].replace(/^\.\//, "").trim(); // "dosya: test adı" gibi yazımlar
    if (!f) continue;
    const cand = [f, path.posix.join(workdir, f)].find((x) => set.has(x));
    if (cand) { out.add(cand); continue; }
    const hits = all.filter((x) => x.endsWith(`/${f}`));
    if (hits.length === 1) out.add(hits[0]);
  }
  return [...out];
}

type Targeted = ProjectConfig["tests"]["targeted"][number];

/** Dosyaları hedefli test kurallarına dağıtır; `use` aşamasında kullanılmayan kurallar atlanır. */
export function groupTargeted(rules: Targeted[], files: string[], use: "red" | "test") {
  const groups: Array<{ rule: Targeted; files: string[] }> = [];
  for (const rule of rules) {
    if (!rule.use.includes(use)) continue;
    const mine = files.filter((f) => matchesAny(f, rule.match));
    if (mine.length) groups.push({ rule, files: [...new Set(mine)].sort() });
  }
  const covered = new Set(groups.flatMap((g) => g.files));
  return { groups, uncovered: files.filter((f) => !covered.has(f)) };
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Kural komutunu çalıştırılabilir kontrole çevirir: {{files}} = kuralın çalışma dizinine göre yollar, {{names}} = dosya adları. */
export function targetedCheck(rule: Targeted, files: string[], workdir: string): Check {
  const cwd = rule.cwd ?? workdir;
  const rel = files.map((f) => path.posix.relative(cwd === "." ? "" : cwd, f));
  return {
    name: rule.name, cwd, locks: rule.locks, timeoutMin: rule.timeoutMin, optional: false,
    run: rule.run.replaceAll("{{files}}", rel.map(q).join(" ")).replaceAll("{{names}}", files.map((f) => q(path.posix.basename(f))).join(" ")),
  };
}

export function portBusy(port: number) {
  return new Promise<boolean>((resolve) => {
    const s = createConnection({ host: "127.0.0.1", port });
    s.setTimeout(1500, () => { s.destroy(); resolve(false); });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}
