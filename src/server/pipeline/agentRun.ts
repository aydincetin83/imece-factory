// Bir aşamada ajan çalıştırma: ajan seçimi, bütçe, koşu kaydı, hata sınıflandırma ve makinece okunur cevap.
import type { StageAgentKey } from "../config.ts";
import { db, now } from "../db.ts";
import { emit } from "../events.ts";
import { getAgent, isUsable, markBusy, markFree, refreshAvailability, resolveStageAgent } from "../agents/registry.ts";
import type { AgentRole } from "../agents/types.ts";
import { log, patch, stageLabel, writeRun, type Ctx } from "./context.ts";
import { agentError, BlockError } from "./errors.ts";
import { extractJson, type Verdict } from "./prompts.ts";

export type AgentJob = { key: StageAgentKey; role: AgentRole; prompt: string; canWrite?: boolean; timeoutMin: number };

export async function runAgent(c: Ctx, job: AgentJob) {
  const { task, p } = c;
  if (task.cost_usd >= p.budgetUsdPerTask) {
    throw new BlockError(`İş bütçesi doldu (${task.cost_usd.toFixed(2)} / ${p.budgetUsdPerTask} USD). Sürdürmek için Ayarlar → İş başına bütçe değerini artırıp yeniden deneyin.`);
  }
  const { id: agentId, note } = resolveStageAgent(p.stagesResolved[job.key], task.implementer);
  if (note) log(task.id, note);
  // Kullanılabilirlik açılışta ölçülür; o an giriş yoktuysa bayat kalmasın diye işi durdurmadan önce yeniden bakılır.
  if (!isUsable(agentId)) await refreshAvailability();
  const agent = getAgent(agentId);
  if (!agent || !isUsable(agentId)) throw new BlockError(`${stageLabel(task.stage)} aşaması için ajan kullanılamıyor: ${agentId}. Ayarlardan başka ajan seçin ya da ajanın girişini yapın.`);

  const runId = Number(db.prepare("INSERT INTO stage_runs(task_id, stage, attempt, agent) VALUES(?, ?, ?, ?)").run(task.id, task.stage, task.attempt, agentId).lastInsertRowid);
  const event = { task_id: task.id, stage_run_id: runId, agent: agentId };
  const finish = (status: string, summary: string, cost: number) =>
    db.prepare("UPDATE stage_runs SET status = ?, summary = ?, cost_usd = ?, finished_at = ? WHERE id = ?").run(status, summary.slice(0, 2000), cost, now(), runId);
  markBusy(agentId, task.id, stageLabel(task.stage));
  emit({ ...event, kind: "system", message: `${agent.label} → ${job.role}` });
  try {
    const canWrite = !!job.canWrite;
    const r = await agent.run({
      role: job.role, prompt: job.prompt, cwd: task.worktree!, env: c.env.vars, canWrite,
      bashAllow: canWrite ? p.agentTools.developerBash : [], bashMode: p.agentTools.bash,
      timeoutMs: job.timeoutMin * 60_000, signal: c.signal,
      onEvent: (kind, message) => emit({ ...event, kind, message }),
    });
    finish(r.ok ? "passed" : "failed", r.error ?? r.text, r.costUsd);
    patch(c, { cost_usd: task.cost_usd + r.costUsd });
    writeRun(c, `${task.stage}-${task.attempt}-${agentId}.md`, r.text);
    c.signal.throwIfAborted();
    const denials = r.permissionDenials ?? [];
    if (denials.length) writeRun(c, `denials-${task.stage}.md`, denials.map((d) => `- ${d}`).join("\n"));
    if (!r.ok) throw agentError(`${agent.label} (${job.role}) başarısız: ${r.error ?? "bilinmeyen hata"}`, r.error ?? "");
    return { text: r.text, agentId, denials };
  } catch (e) {
    db.prepare("UPDATE stage_runs SET status = 'interrupted', finished_at = ? WHERE id = ? AND status = 'running'").run(now(), runId);
    throw e;
  } finally {
    markFree(agentId, task.id);
  }
}

/** Kararı ```json bloğundan okunan ajan. Blok eksik ya da bozuksa iş durmaz, ajan bir kez daha sorulur. */
export async function runAgentJson<T>(c: Ctx, job: AgentJob, valid: (x: T) => boolean = () => true) {
  let prompt = job.prompt;
  for (let i = 0; i < 2; i++) {
    const r = await runAgent(c, { ...job, prompt });
    const json = extractJson<T>(r.text);
    if (json && valid(json)) return { ...r, json };
    log(c.task.id, `${r.agentId} makinece okunur json bloğu döndürmedi${i ? "" : "; bir kez daha soruluyor"}`, "error");
    prompt = `${job.prompt}\n\nÖNEMLİ: Önceki yanıtında istenen \`\`\`json bloğu yoktu ya da bozuktu. Yanıtını geçerli json bloğuyla bitir; json metinlerinin içinde \`\`\` kullanma.`;
  }
  throw new BlockError(`${stageLabel(c.task.stage)}: ajan iki denemede de makinece okunur karar (json) döndürmedi.`);
}

/** Onay/değişiklik kararı veren roller. "changes" yalnız blocker/major bulguyla geçerlidir; yalnız minor bulgu işi geri döndürmez. */
export async function runVerdict(c: Ctx, job: AgentJob) {
  const r = await runAgentJson<Verdict>(c, job, (v) => v.verdict === "approve" || v.verdict === "changes");
  const v: Verdict = { ...r.json, findings: Array.isArray(r.json.findings) ? r.json.findings : [] };
  if (v.verdict === "changes" && v.findings.length && v.findings.every((f) => f.severity === "minor")) {
    log(c.task.id, "yalnız minor bulgu var; onay sayıldı");
    v.verdict = "approve";
  }
  return { agentId: r.agentId, verdict: v };
}
