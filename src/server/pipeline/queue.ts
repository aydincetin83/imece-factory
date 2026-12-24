// Kuyruk: işler yalnız buradan başlar; böylece eşzamanlılık sınırı elle başlatma, onay ve otomatik devamda da geçerlidir.
import { saveAutopilot } from "../config.ts";
import { db, getTask, now, updateTask, type TaskRow } from "../db.ts";
import { changed, emit } from "../events.ts";
import { waitsFor } from "../deps.ts";
import { isHumanTask } from "../human.ts";
import { listProjects } from "../projects.ts";
import { resetRounds, type Stage } from "./context.ts";
import { isRunning, runningCount, startTask } from "./engine.ts";

let autopilot = false;
export const autopilotOn = () => autopilot;
export function setAutopilot(on: boolean, persist = true) {
  autopilot = on;
  if (persist) saveAutopilot(on);
  changed("projects");
  dispatch();
}

/**
 * Boş yerleri doldurur: önce sürdürülmesi gereken işler (saati gelen duraklamalar, onaylananlar), sonra otomatik pilot
 * açıksa kuyruktaki yeni işler. İki grupta da sıra öncelik, sonra eskilik.
 */
export function dispatch() {
  for (const p of listProjects()) {
    if (!p.cfg) continue;
    let free = p.cfg.concurrency - runningCount(p.id);
    if (free <= 0) continue;
    const due = db.prepare("SELECT * FROM tasks WHERE project_id = ? AND status = 'paused' AND resume_at <= ? ORDER BY priority, resume_at").all(p.id, now()) as TaskRow[];
    const fresh = autopilot ? db.prepare("SELECT * FROM tasks WHERE project_id = ? AND status = 'queued' ORDER BY priority, created_at").all(p.id) as TaskRow[] : [];
    for (const t of [...due, ...fresh]) {
      if (free <= 0) break;
      if (t.status === "queued" && waitsFor(t).length) continue; // bağlı olduğu iş bitmeden otomatik başlamaz
      if (isRunning(t.id)) continue; // durdurulan iş henüz kapanıyor; sonraki turda alınır
      if (t.status === "queued") emit({ task_id: t.id, kind: "system", message: `Otomatik pilot aldı (P${t.priority})` });
      startTask(t.id);
      free--;
    }
  }
}

/** İşi sıraya koyar: yer varsa hemen, yoksa boşalınca başlar (otomatik pilot kapalı olsa da). */
export function enqueue(taskId: number, patch: { stage?: Stage } = {}) {
  updateTask(taskId, { ...patch, status: "paused", resume_at: now(), note: "sırada; yer açılınca başlayacak" });
  changed("tasks");
  dispatch();
  return isRunning(taskId);
}

/** Ekrandaki "Başlat" / "Devam". */
export function manualStart(taskId: number) {
  const t = getTask(taskId);
  if (t.status === "done") throw new Error("iş zaten bitti");
  if (t.status === "running") throw new Error("iş zaten çalışıyor");
  if (t.status === "human" || isHumanTask(t)) throw new Error("Bu iş sizde (needs-human): ajan almaz, bitince siz kapatırsınız.");
  if (t.status === "waiting" || t.status === "blocked") throw new Error("Bu iş cevabınızı bekliyor: Onaylar sayfasından sürdürün.");
  const waits = ["queued", "cancelled"].includes(t.status) ? waitsFor(t) : [];
  if (waits.length) throw new Error(`Önce ${waits.map((n) => `#${n}`).join(", ")} bitmeli.`);
  if (t.status === "cancelled") resetRounds(taskId);
  return enqueue(taskId);
}
