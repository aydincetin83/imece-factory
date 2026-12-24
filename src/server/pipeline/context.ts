// Bir işin akış boyunca taşınan bağlamı: aşamalar, iş klasörü, log, sayaçlar ve geri dönüşler.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataDir, type ResolvedProject } from "../config.ts";
import { db, getTask, now, updateTask, type TaskRow } from "../db.ts";
import { changed, emit } from "../events.ts";
import * as gh from "../github.ts";
import { head } from "../proc.ts";
import type { Runner, TaskEnv } from "../runners/index.ts";
import { BlockError } from "./errors.ts";

export const STAGES = ["queued", "analyze", "decision", "testWrite", "implement", "test", "review", "security", "docs", "pr", "prReview", "merge", "done"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABELS: Record<Stage, string> = {
  queued: "Kuyruk", analyze: "Analiz", decision: "Karar bekliyor", testWrite: "Test yazımı", implement: "Geliştirme", test: "Test", review: "Kod review",
  security: "Güvenlik", docs: "Belge", pr: "PR", prReview: "PR son kapısı", merge: "Merge", done: "Bitti",
};
export const stageLabel = (s: string) => STAGE_LABELS[s as Stage] ?? s;
/** Aşamanın sonucu: geçilecek aşama ya da insan cevabı bekleme. */
export type Next = Stage | "wait";

export type Ctx = {
  task: TaskRow; p: ResolvedProject; repoPath: string; runDir: string;
  runner: Runner; env: TaskEnv; envReady: boolean; signal: AbortSignal;
};

/* ---- iş klasörü (~/.ai-factory/runs/<iş>) ---- */
export const runDirOf = (taskId: number) => { const d = path.join(dataDir, "runs", String(taskId)); mkdirSync(d, { recursive: true }); return d; };
export const readFileIn = (dir: string, f: string) => { const p = path.join(dir, f); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
export const readRun = (c: Pick<Ctx, "runDir">, f: string) => readFileIn(c.runDir, f);
export const writeRun = (c: Ctx, f: string, s: string) => writeFileSync(path.join(c.runDir, f), s);
export const rmRun = (c: Ctx, f: string) => rmSync(path.join(c.runDir, f), { force: true });
function parseRun<T extends object>(c: Pick<Ctx, "runDir">, f: string, fallback: T): T {
  try { return { ...fallback, ...JSON.parse(readRun(c, f) || "{}") }; } catch { return fallback; }
}

export type SpecMeta = { summary?: string; risk?: string; needsMigration?: boolean; touchesUi?: boolean; affectedTests?: string[] };
export const readSpec = (c: Pick<Ctx, "runDir">) => parseRun<SpecMeta>(c, "spec.json", {});
/** unproven: hata geliştirmeden önce testle üretilemedi; kullanıcı kırmızı kanıtı olmadan devam edilmesini onayladı (nedeni). */
export type Acceptance = { files: string[]; sha: string; skip?: string; agent?: string; affected?: string[]; unproven?: string };
export const readAcceptance = (c: Pick<Ctx, "runDir">) => parseRun<Acceptance>(c, "acceptance.json", { files: [], sha: "" });

/* ---- durum ve log ---- */
export const log = (taskId: number, message: string, kind: "system" | "error" = "system") => emit({ task_id: taskId, kind, message });

/** İşi veritabanında günceller ve bağlamdaki kopyasını tazeler. */
export function patch(c: Ctx, p: Parameters<typeof updateTask>[1]) {
  updateTask(c.task.id, p);
  c.task = getTask(c.task.id);
}

export function setStage(c: Ctx, stage: Stage) {
  patch(c, { stage });
  emit({ task_id: c.task.id, kind: "stage", message: `▶ ${STAGE_LABELS[stage]}` });
  changed("tasks");
}

/** Issue yorumu ve durum etiketi yardımcı bilgidir: yazılamazsa iş durmaz. */
export async function issueComment(c: Pick<Ctx, "p" | "task">, body: string) {
  await gh.comment(c.p.repo, c.task.issue_number, body).catch((e: Error) => log(c.task.id, `issue yorumu yazılamadı: ${e.message}`, "error"));
}
export async function issueStatus(c: Ctx, status: Parameters<typeof gh.setStatusLabel>[2]) {
  await gh.setStatusLabel(c.p.repo, c.task.issue_number, status).catch(() => {});
}

/* ---- insan kapıları ---- */
export function closeApprovals(taskId: number) {
  db.prepare("UPDATE approvals SET status = 'superseded', resolved_at = ? WHERE task_id = ? AND status = 'pending'").run(now(), taskId);
  changed("approvals");
}
export function openApproval(taskId: number, kind: "decision" | "attention" | "repro", title: string, detail: string) {
  closeApprovals(taskId);
  db.prepare("INSERT INTO approvals(task_id, kind, title, detail) VALUES(?, ?, ?, ?)").run(taskId, kind, title, detail);
  emit({ task_id: taskId, kind: "approval", message: `⏸ ${title}` });
  changed("approvals");
}

/* ---- sayaçlar ve geri dönüşler ---- */
type Counters = { rounds: Record<string, number>; transient: number };
const COUNTERS = "counters.json";
export const readCounters = (c: Ctx) => parseRun<Counters>(c, COUNTERS, { rounds: {}, transient: 0 });
export const writeCounters = (c: Ctx, v: Counters) => writeRun(c, COUNTERS, JSON.stringify(v));
/** İnsan yeniden başlatınca deneme hakları sıfırlanır. */
export function resetRounds(taskId: number) {
  rmSync(path.join(runDirOf(taskId), COUNTERS), { force: true });
  updateTask(taskId, { attempt: 0 });
}
/** Kapı bu turda da geçilmezse iş insana mı düşecek? */
export const isLastRound = (c: Ctx, gate: string) => (readCounters(c).rounds[gate] ?? 0) + 1 >= c.p.maxAttempts;

/** Kapılar arası gidip gelmenin üst sınırı: maxAttempts × bu katsayı. */
const TOTAL_ROUNDS_FACTOR = 3;

/** Geçilen kapının sayacını sıfırlar: sonraki dönüş aynı sorunun tekrarı değil, yeni bir durumdur. */
export function gatePassed(c: Ctx, gate: string) {
  const counters = readCounters(c);
  if (!counters.rounds[gate]) return;
  delete counters.rounds[gate];
  writeCounters(c, counters);
}

/**
 * Geri bildirimle bir aşamaya döner. Deneme sınırı kapı başınadır: test, review ve PR kapısında birer kez dönen iş
 * ilerliyordur, takılmış sayılmaz. Aynı kapı maxAttempts kez geçilemezse (ya da toplam tur sınırı dolarsa) insana kalır.
 */
export function backTo(c: Ctx, stage: "implement" | "testWrite", gate: string, feedback: string): Next {
  writeRun(c, stage === "implement" ? "feedback.md" : "testwrite-feedback.md", `Kaynak: ${gate}\n\n${feedback}`);
  const counters = readCounters(c);
  const tries = (counters.rounds[gate] ?? 0) + 1;
  counters.rounds[gate] = tries;
  writeCounters(c, counters);
  patch(c, { attempt: c.task.attempt + 1 });
  const max = c.p.maxAttempts;
  if (tries >= max || c.task.attempt >= max * TOTAL_ROUNDS_FACTOR) {
    const why = tries >= max ? `"${gate}" kapısı ${tries} denemede geçilemedi` : `toplam ${c.task.attempt} turda tamamlanamadı`;
    throw new BlockError(`İş ${why}. Son geri bildirim (${gate}):\n\n${head(feedback, 3000)}`, stage);
  }
  log(c.task.id, `↩ ${gate} → ${STAGE_LABELS[stage]} aşamasına dönüş (bu kapıda deneme ${tries + 1}/${max})`);
  return stage;
}
