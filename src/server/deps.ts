// İşler arası bağımlılık. Kaynak, Issue metnindeki `Bağımlı: #51, #52` satırıdır (GitHub'dan da ekrandan da değişir).
// Bağlı olduğu iş bitmeden (ajan işi merge olmadan, insan işi siz kapatmadan) iş ne elle ne otomatik pilotla başlar.
import { db, getTask, updateTask, type TaskRow } from "./db.ts";
import { changed } from "./events.ts";
import * as gh from "./github.ts";
import { project } from "./projects.ts";

const LINE = /^[ \t]*(?:\*\*)?Bağımlı:.*$/m;
export function dependsOn(body: string) {
  return [...new Set([...(LINE.exec(body)?.[0] ?? "").matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
}

type Row = Pick<TaskRow, "project_id" | "issue_number" | "body">;
type Dep = Pick<TaskRow, "status" | "body">;
const find = (projectId: string, n: number) => db.prepare("SELECT status, body FROM tasks WHERE project_id = ? AND issue_number = ?").get(projectId, n) as Dep | undefined;
/** Factory'de bitmemiş (panoda yok, iptal, takılı) ama GitHub'da kapatılmış önkoşullar. */
const closedOnGithub = new Set<string>();

/** Bağlı olduğu işlerden bitmemiş olanlar. */
export function waitsFor(t: Row) {
  return dependsOn(t.body).filter((n) => n !== t.issue_number && find(t.project_id, n)?.status !== "done" && !closedOnGithub.has(`${t.project_id}#${n}`));
}

/** Eşitlemede çağrılır: açık listede görünmeyen önkoşulların durumu GitHub'dan tek tek okunur. */
export async function refreshDeps(projectId: string, repo: string, openIssues: Set<number>) {
  const open = db.prepare("SELECT body FROM tasks WHERE project_id = ? AND status IN ('queued', 'human', 'cancelled') AND issue_state = 'open'").all(projectId) as { body: string }[];
  const unfinished = new Set(open.flatMap((t) => dependsOn(t.body)).filter((n) => find(projectId, n)?.status !== "done"));
  await Promise.all([...unfinished].map(async (n) => {
    const i = openIssues.has(n) ? { state: "OPEN" } : await gh.viewIssue(repo, n).catch(() => null);
    if (!i) return; // okunamadı: bilinen durum kalır
    if (i.state === "OPEN") closedOnGithub.delete(`${projectId}#${n}`); else closedOnGithub.add(`${projectId}#${n}`);
  }));
}

/** Metindeki Bağımlı satırını yazar; liste boşsa satırı kaldırır. */
export function withDependsOn(body: string, deps: number[]) {
  const line = deps.length ? `Bağımlı: ${deps.map((n) => `#${n}`).join(", ")}` : "";
  if (LINE.test(body)) return body.replace(LINE, () => line).replace(/^\s*\n/, "");
  return line ? `${line}\n\n${body}` : body;
}

/** Bağlantı, panodaki bir işe olmalı ve döngü kurmamalı (birbirini bekleyen işler hiç başlayamazdı). */
export function checkDeps(projectId: string, self: number | null, deps: number[]) {
  for (const n of deps) {
    if (n === self) throw new Error("iş kendisine bağlanamaz");
    if (!find(projectId, n)) throw new Error(`#${n} panoda yok`);
    const seen = new Set<number>(), stack = [n];
    while (stack.length) {
      const x = stack.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      if (x === self) throw new Error(`#${n} zaten bu işi bekliyor; ikisi birbirine bağlanamaz`);
      stack.push(...dependsOn(find(projectId, x)?.body ?? ""));
    }
  }
}

export async function setDependencies(id: number, deps: number[]) {
  const t = getTask(id), repo = project(t.project_id).cfg.repo;
  if (!["queued", "human", "cancelled"].includes(t.status)) throw new Error("başlamış işin bağımlılığı değişmez");
  checkDeps(t.project_id, t.issue_number, deps);
  const body = withDependsOn((await gh.viewIssue(repo, t.issue_number)).body, deps); // taze metin: GitHub'daki düzenleme ezilmesin
  await gh.editBody(repo, t.issue_number, body);
  updateTask(id, { body });
  changed("tasks");
}
