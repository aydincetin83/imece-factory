// GitHub: Issues görev kaynağı, PR'lar teslim. Tüm erişim `gh` CLI üzerinden (kullanıcının kendi girişi).
import { must, run } from "./proc.ts";

// Süre sınırı şart: yanıt vermeyen tek bir istek eşitlemeyi ve işleri sessizce sonsuza dek bekletirdi.
const TIMEOUT = { timeoutMs: 60_000 };
const gh = (args: string[]) => run("gh", args, TIMEOUT);
const ghMust = (args: string[]) => must("gh", args, TIMEOUT);

export type Issue = { number: number; title: string; body: string; url: string; state: string; labels: string[]; createdAt: string };

const PRIORITY_LABELS = ["P0", "P1", "P2", "P3"] as const;
export const STATUS_LABELS = {
  running: "factory:çalışıyor",
  waiting: "factory:onay-bekliyor",
  blocked: "factory:takıldı",
  done: "factory:bitti",
} as const;

/** Ajana verilmeyen, sizin yapacağınız iş. */
export const HUMAN_LABEL = "needs-human";

export async function ghStatus() {
  const r = await gh(["auth", "status"]).catch(() => null);
  if (!r) return { installed: false, loggedIn: false, detail: "gh kurulu değil" };
  return { installed: true, loggedIn: r.code === 0, detail: (r.stdout + r.stderr).split("\n").slice(0, 3).join(" ").trim() };
}

export function priorityOf(labels: string[]) {
  for (let i = 0; i < PRIORITY_LABELS.length; i++) if (labels.includes(PRIORITY_LABELS[i])) return i;
  return 2;
}

const ISSUE_FIELDS = "number,title,body,url,state,labels,createdAt";
type RawIssue = Omit<Issue, "labels"> & { labels: { name: string }[] };
const toIssue = (i: RawIssue): Issue => ({ ...i, labels: i.labels.map((l) => l.name) });

export async function listIssues(repo: string, label: string): Promise<Issue[]> {
  const out = await ghMust(["issue", "list", "-R", repo, "--label", label, "--state", "open", "--limit", "200", "--json", ISSUE_FIELDS]);
  return (JSON.parse(out) as RawIssue[]).map(toIssue);
}

export async function viewIssue(repo: string, n: number): Promise<Issue> {
  return toIssue(JSON.parse(await ghMust(["issue", "view", String(n), "-R", repo, "--json", ISSUE_FIELDS])) as RawIssue);
}

export async function createIssue(repo: string, title: string, body: string, labels: string[]) {
  const args = ["issue", "create", "-R", repo, "--title", title, "--body", body || "(açıklama yok)"];
  for (const l of labels) args.push("--label", l);
  return (await ghMust(args)).trim(); // URL
}

export async function closeIssue(repo: string, n: number) {
  await ghMust(["issue", "close", String(n), "-R", repo, "--reason", "completed"]);
}

export async function editBody(repo: string, n: number, body: string) {
  await ghMust(["issue", "edit", String(n), "-R", repo, "--body", body]);
}

export async function comment(repo: string, n: number, body: string) {
  await ghMust(["issue", "comment", String(n), "-R", repo, "--body", body]);
}

export async function setStatusLabel(repo: string, n: number, status: keyof typeof STATUS_LABELS | null) {
  const add = status ? STATUS_LABELS[status] : null;
  const remove = Object.values(STATUS_LABELS).filter((l) => l !== add);
  const args = ["issue", "edit", String(n), "-R", repo];
  if (add) args.push("--add-label", add);
  for (const l of remove) args.push("--remove-label", l);
  await gh(args); // etiket yoksa sessizce geçer; durum etiketi yardımcıdır, iş akışını bozmaz
}

export async function ensureLabels(repo: string, issueLabel: string) {
  const want: Array<[string, string, string]> = [
    [issueLabel, "5319e7", "AI Factory bu işi alabilir"],
    [HUMAN_LABEL, "8250df", "İnsan işi: factory panosunda görünür, ajan almaz"],
    ["P0", "b60205", "Acil"], ["P1", "d93f0b", "Yüksek"], ["P2", "fbca04", "Normal"], ["P3", "c2e0c6", "Düşük"],
    ["feat", "1d76db", "Yeni özellik"], ["bug", "d73a4a", "Hata"], ["sec", "000000", "Güvenlik"], ["chore", "cfd3d7", "Bakım"],
    [STATUS_LABELS.running, "0e8a16", "Factory çalışıyor"], [STATUS_LABELS.waiting, "fef2c0", "İnsan onayı bekliyor"],
    [STATUS_LABELS.blocked, "e99695", "Factory takıldı"], [STATUS_LABELS.done, "bfdadc", "Factory tamamladı"],
  ];
  for (const [name, color, description] of want) {
    await gh(["label", "create", name, "-R", repo, "--color", color, "--description", description, "--force"]);
  }
}

export async function createPr(repo: string, base: string, head: string, title: string, body: string) {
  const url = (await ghMust(["pr", "create", "-R", repo, "--base", base, "--head", head, "--title", title, "--body", body])).trim();
  const n = Number(url.split("/").pop());
  return { url, number: n };
}

export async function prReview(repo: string, n: number, verdict: "approve" | "changes", body: string) {
  // Aynı hesapla açılan PR'ı GitHub "approve" ettirmez; karar factory içinde tutulur, PR'a yorum olarak düşer.
  const flag = verdict === "changes" ? "--request-changes" : "--comment";
  const r = await gh(["pr", "review", String(n), "-R", repo, flag, "--body", body]);
  if (r.code !== 0 && flag === "--request-changes") await gh(["pr", "review", String(n), "-R", repo, "--comment", "--body", body]);
}

export async function prChecks(repo: string, n: number): Promise<"pass" | "fail" | "pending" | "none"> {
  const r = await gh(["pr", "checks", String(n), "-R", repo, "--json", "state,bucket"]);
  if (r.code !== 0 && /no checks/i.test(r.stderr + r.stdout)) return "none";
  // Okunamayan CI "CI yok" sayılmaz: yoksa ağ hatasında kırık CI ile merge edilirdi.
  if (!r.stdout.trim()) throw new Error(`gh pr checks → ${r.code}: ${r.stderr.trim().slice(-500)}`);
  const rows = JSON.parse(r.stdout) as { bucket: string }[];
  if (!rows.length) return "none";
  if (rows.some((x) => x.bucket === "fail" || x.bucket === "cancel")) return "fail";
  return rows.some((x) => x.bucket === "pending") ? "pending" : "pass";
}

/** Dalın açık PR'ı: factory PR'ı açtıktan hemen sonra kapandıysa ikinci kez açmaya çalışıp takılmasın. */
export async function findOpenPr(repo: string, head: string): Promise<{ url: string; number: number } | null> {
  const out = await ghMust(["pr", "list", "-R", repo, "--head", head, "--state", "open", "--json", "number,url"]);
  return (JSON.parse(out || "[]") as Array<{ url: string; number: number }>)[0] ?? null;
}

export async function prInfo(repo: string, n: number) {
  const out = await ghMust(["pr", "view", String(n), "-R", repo, "--json", "mergeCommit,state,mergeable"]);
  const j = JSON.parse(out) as { mergeCommit: { oid: string } | null; state: string; mergeable: string };
  return { merged: j.state === "MERGED", conflicting: j.mergeable === "CONFLICTING", sha: j.mergeCommit?.oid ?? null };
}

export async function mergePr(repo: string, n: number) {
  await ghMust(["pr", "merge", String(n), "-R", repo, "--squash", "--delete-branch"]);
}

/** Başarısız CI'nin geliştiriciye gidecek özeti. */
export async function prChecksText(repo: string, n: number) {
  const r = await gh(["pr", "checks", String(n), "-R", repo]);
  return r.stdout + r.stderr;
}
