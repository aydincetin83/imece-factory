// Zamanlayıcı: GitHub Issues'ı periyodik çeker ve kuyruğu işletir.
import { db, updateTask, type TaskRow } from "./db.ts";
import { changed, emit } from "./events.ts";
import * as gh from "./github.ts";
import { refreshDeps } from "./deps.ts";
import { isHuman, isHumanTask, markHumanDone } from "./human.ts";
import { dispatch, setAutopilot } from "./pipeline/queue.ts";
import { retryReleaseChecks } from "./pipeline/release.ts";
import { listProjects } from "./projects.ts";

export const syncState = { last: "", error: "" };
let syncing: Promise<void> | null = null;

/** Aynı anda tek eşitleme koşar; ikinci çağrı süreni bekler. */
export function syncIssues() {
  syncing ??= doSync().finally(() => { syncing = null; changed("tasks"); });
  return syncing;
}

async function doSync() {
  const errors: string[] = [];
  for (const p of listProjects()) {
    if (!p.cfg) { errors.push(`${p.id}: ${p.error}`); continue; }
    const { repo, issueLabel } = p.cfg;
    let issues: gh.Issue[];
    try {
      const [forFactory, forHuman] = await Promise.all([gh.listIssues(repo, issueLabel), gh.listIssues(repo, gh.HUMAN_LABEL)]);
      issues = [...new Map([...forFactory, ...forHuman].map((i) => [i.number, i])).values()];
    } catch (e) { errors.push(`${p.id}: ${(e as Error).message}`); continue; }
    for (const i of issues) {
      // Az önce kapattığınız işi GitHub'ın gecikmeli listesi geri açmasın: gerçekten yeniden açıldı mı, Issue'dan bakılır.
      if (findTask(p.id, i.number)?.status === "done" && isHuman(i.labels) && (await gh.viewIssue(repo, i.number).catch(() => null))?.state !== "OPEN") continue;
      upsertIssue(p.id, i);
    }
    // Listede olmayan kuyruk işleri: GitHub'ın listesi yeni Issue'ları birkaç saniye geç gösterir, o yüzden
    // iptalden önce Issue tek tek doğrulanır (kapandı ya da factory etiketi kaldırıldıysa iptal).
    const open = new Set(issues.map((i) => i.number));
    await refreshDeps(p.id, repo, open);
    const queued = db.prepare("SELECT * FROM tasks WHERE project_id = ? AND status IN ('queued', 'human')").all(p.id) as TaskRow[];
    for (const t of queued.filter((t) => !open.has(t.issue_number))) {
      const cur = await gh.viewIssue(repo, t.issue_number).catch(() => null);
      if (!cur || (cur.state === "OPEN" && (cur.labels.includes(issueLabel) || isHuman(cur.labels)))) continue; // okunamadıysa da dokunma
      if (t.status === "human" && cur.state !== "OPEN") { markHumanDone(t.id, "GitHub'da kapandı"); continue; }
      updateTask(t.id, { status: "cancelled", issue_state: "closed", note: "GitHub'da kapandı ya da etiketi kaldırıldı" });
    }
  }
  syncState.last = new Date().toISOString();
  syncState.error = errors.join("\n");
}

type Known = Pick<TaskRow, "id" | "status" | "issue_state" | "labels" | "pr_number">;
const findTask = (projectId: string, issue: number) => db.prepare("SELECT id, status, issue_state, labels, pr_number FROM tasks WHERE project_id = ? AND issue_number = ?").get(projectId, issue) as Known | undefined;

export function upsertIssue(projectId: string, i: gh.Issue) {
  const fields = { title: i.title, body: i.body, url: i.url, priority: gh.priorityOf(i.labels), labels: JSON.stringify(i.labels) };
  const human = isHuman(i.labels), idle = human ? "human" : "queued";
  const ex = findTask(projectId, i.number);
  if (ex) {
    // GitHub'da kapandığı için iptal edilmiş iş yeniden açıldıysa kuyruğa döner; kullanıcının iptali korunur.
    const reopened = ex.issue_state === "closed" && (ex.status === "cancelled" || (ex.status === "done" && isHumanTask(ex) && !ex.pr_number));
    // Etiket sonradan eklendi/kaldırıldı: yalnız başlamamış iş yer değiştirir; ajanın elindeki işe dokunulmaz.
    const moved = ["queued", "human"].includes(ex.status) && ex.status !== idle;
    updateTask(ex.id, { ...fields, issue_state: "open", ...((reopened || moved) && { status: idle, stage: "queued", note: "" }) });
    return ex.id;
  }
  const r = db.prepare("INSERT INTO tasks(project_id, issue_number, title, body, url, priority, labels, status, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(projectId, i.number, fields.title, fields.body, fields.url, fields.priority, fields.labels, idle, i.createdAt);
  emit({ task_id: null, kind: "system", message: `${human ? "Size düşen yeni iş" : "Yeni iş"}: ${projectId} #${i.number} ${i.title} (P${fields.priority})` });
  changed("tasks");
  return Number(r.lastInsertRowid);
}

/** Kuyruk eşitlemeden bağımsız döner: GitHub yanıt vermese de saati gelen işler sürer ve boşalan yer dolar. */
export function startScheduler(pollSeconds: number, autopilot: boolean) {
  const safely = (fn: () => unknown) => async () => { try { await fn(); } catch (e) { console.error(`zamanlayıcı: ${(e as Error).message}`); } };
  const sync = safely(syncIssues);
  void sync();
  setAutopilot(autopilot, false);
  setInterval(sync, pollSeconds * 1000);
  setInterval(safely(dispatch), 5_000);
  setInterval(safely(retryReleaseChecks), 5 * 60_000);
}
