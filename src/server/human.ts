// İnsan işleri: `needs-human` etiketli Issue'lar. Panoda "Sizde" durur, hiçbir ajana verilmez; siz kapatınca GitHub Issue'su da kapanır.
import { getTask, updateTask, type TaskRow } from "./db.ts";
import { changed, emit } from "./events.ts";
import * as gh from "./github.ts";
import { project } from "./projects.ts";

export const isHuman = (labels: string[]) => labels.includes(gh.HUMAN_LABEL);
export const isHumanTask = (t: Pick<TaskRow, "labels">) => isHuman(JSON.parse(t.labels) as string[]);

function humanTask(id: number) {
  const t = getTask(id);
  if (t.status !== "human") throw new Error("bu iş sizde bekleyen bir insan işi değil");
  return { t, repo: project(t.project_id).cfg.repo };
}

export function markHumanDone(id: number, note: string) {
  updateTask(id, { status: "done", stage: "done", issue_state: "closed", note });
  changed("tasks");
}

/** Önce GitHub kapanır: kapanmazsa iş panoda açık kalır, sessizce kaybolmaz. */
export async function closeHumanTask(id: number) {
  const { t, repo } = humanTask(id);
  await gh.closeIssue(repo, t.issue_number);
  markHumanDone(id, "");
  emit({ task_id: id, kind: "system", message: "Siz kapattınız" });
}

const ITEM = /^(\s*[-*] \[)([ xX])(\] )/;
/** Yapılacak maddesini işaretler. Metin GitHub'dan taze okunur; satır bu arada değiştiyse üzerine yazılmaz. */
export async function checkHumanItem(id: number, line: number, text: string, done: boolean) {
  const { t, repo } = humanTask(id);
  const lines = (await gh.viewIssue(repo, t.issue_number)).body.split("\n");
  const clean = (s: string | undefined) => s?.replace(/\r$/, "").replace(ITEM, "$1 $3");
  if (!ITEM.test(lines[line] ?? "") || clean(lines[line]) !== clean(text)) throw new Error("İş metni GitHub'da değişmiş; Eşitle'ye basıp yeniden deneyin");
  lines[line] = lines[line].replace(ITEM, `$1${done ? "x" : " "}$3`);
  const body = lines.join("\n");
  await gh.editBody(repo, t.issue_number, body);
  updateTask(id, { body });
  changed("tasks");
}
