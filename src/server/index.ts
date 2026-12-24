// AI Factory sunucusu: yerel API + canlı olay akışı (SSE) + yönetim ekranı. Yalnız 127.0.0.1'e bağlanır.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { z } from "zod";
import { agentInputSchema, agentsOf, dataDir, OPTIONAL_STAGES, PROFILES, type StageAgentKey, deleteAgent, loadGlobal, loadProjectFile, MODEL_SUGGESTIONS, saveAgent, STAGE_AGENT_KEYS, type ProjectOverrides } from "./config.ts";
import { db, getOverrides, getTask, setOverrides, type TaskRow } from "./db.ts";
import { bus, changed, type FactoryEvent } from "./events.ts";
import { addIssueRules, addProject, initProject, removeProject, repoRoot, saveProjectFile } from "./connect.ts";
import { checkDeps, dependsOn, setDependencies, waitsFor, withDependsOn } from "./deps.ts";
import { checkHumanItem, closeHumanTask } from "./human.ts";
import * as gh from "./github.ts";
import { agentStatuses, isBusy, loadAgents, refreshAvailability, testAgent } from "./agents/registry.ts";
import { resolveApproval } from "./pipeline/approvals.ts";
import { stageLabel, STAGE_LABELS, STAGES } from "./pipeline/context.ts";
import { cancelTask, isRunning, recoverOnBoot, runningCount, stopTask } from "./pipeline/engine.ts";
import { autopilotOn, manualStart, setAutopilot } from "./pipeline/queue.ts";
import { deployable, listReleases, refreshAllReleases, refreshRelease, releaseLog, releaseState, startRelease } from "./pipeline/release.ts";
import { listProjects, project } from "./projects.ts";
import { podmanStatus } from "./runners/index.ts";
import { startScheduler, syncIssues, syncState, upsertIssue } from "./scheduler.ts";
import { heldLocks } from "./locks.ts";

const g = loadGlobal();
await loadAgents(g);
await recoverOnBoot();

const app = Fastify({ logger: false, forceCloseConnections: true }); // açık canlı akış (SSE) kapanışı bekletmesin
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const webDist = path.join(root, "dist/web");

// Yerel araç: başka sitelerin tarayıcıdan bu API'ye istek atmasını engelle (DNS rebinding / CSRF).
app.addHook("onRequest", async (req, reply) => {
  const host = (req.headers.host ?? "").split(":")[0];
  if (!["127.0.0.1", "localhost"].includes(host)) return reply.code(403).send({ error: "yalnız yerel" });
  const origin = req.headers.origin;
  // Ekran komut da kaydedebildiği için yalnız kendi adresinden gelen istek kabul edilir; aynı makinedeki başka bir site de yazamaz.
  if (req.method !== "GET" && origin && origin !== `http://${req.headers.host}`) return reply.code(403).send({ error: "köken reddedildi" });
});

const parseTask = (t: TaskRow, ships = deployable()) => ({ ...t, release: releaseState(t, ships), labels: JSON.parse(t.labels) as string[], running: isRunning(t.id), waitsFor: ["queued", "human", "cancelled"].includes(t.status) ? waitsFor(t) : [], dependsOn: dependsOn(t.body), stageLabel: stageLabel(t.stage) });

app.get("/api/meta", async () => ({
  stages: STAGES.map((s) => ({ id: s, label: STAGE_LABELS[s] })),
  stageAgentKeys: STAGE_AGENT_KEYS,
  autopilot: autopilotOn(), lastSync: syncState.last, lastError: syncState.error,
  github: await gh.ghStatus(), podman: await podmanStatus(), locks: heldLocks(), dataDir,
}));

app.get("/api/projects", async () => listProjects().map((p) => ({
  id: p.id, path: p.path, error: p.error, overrides: getOverrides(p.id), file: p.file,
  cfg: p.cfg && {
    name: p.cfg.name, repo: p.cfg.repo, baseBranch: p.cfg.baseBranch, profile: p.cfg.profile, runner: p.cfg.runner, concurrency: p.cfg.concurrency,
    maxAttempts: p.cfg.maxAttempts, budgetUsdPerTask: p.cfg.budgetUsdPerTask, stages: p.cfg.stagesResolved,
    deploy: { enabled: p.cfg.deploy.enabled, requireApproval: p.cfg.deploy.requireApproval },
    services: Object.keys(p.cfg.services), checks: { test: p.cfg.checks.test.map((c) => c.name), security: p.cfg.checks.security.map((c) => c.name) },
    autonomy: { decisions: p.cfg.autonomy.decisions, transientRetries: p.cfg.autonomy.transientRetries, criticalTopics: p.cfg.autonomy.criticalTopics },
    tests: { targeted: p.cfg.tests.targeted.map((t) => ({ name: t.name, use: t.use, ui: t.ui })), requireForUi: p.cfg.tests.requireForUi },
  },
})));

const connectSchema = z.object({ path: z.string().trim().min(1).max(1000), setup: z.string().max(500).optional(), tests: z.array(z.string().max(500)).max(20).optional(), rules: z.boolean().default(true) });
app.post("/api/projects", async (req) => {
  const b = connectSchema.parse(req.body);
  const root = repoRoot(b.path);
  const { created } = initProject(root, b);
  const { id, added } = addProject(root);
  const rules = added && b.rules ? addIssueRules(root) : [];
  changed("projects");
  void syncIssues();
  return { id, added, created, rules };
});

app.post("/api/projects/:id/rules", async (req) => ({ files: addIssueRules(project((req.params as { id: string }).id).path) }));

app.put("/api/projects/:id/file", async (req) => {
  const { changed: wrote } = saveProjectFile(project((req.params as { id: string }).id).path, req.body);
  if (wrote) changed("projects");
  return { changed: wrote };
});

/** Yalnız bağlantı kalkar; projenin klasörüne ve GitHub'a dokunulmaz. */
app.delete("/api/projects/:id", async (req) => {
  const { id } = req.params as { id: string };
  if (runningCount(id)) throw new Error("Bu projede çalışan iş var; önce durdurun.");
  removeProject(id);
  changed("projects");
  return { ok: true };
});

const overridesSchema = z.object({
  runner: z.enum(["local", "podman"]).optional(),
  profile: z.enum(PROFILES).optional(),
  concurrency: z.number().int().min(1).max(8).optional(),
  maxAttempts: z.number().int().min(1).max(6).optional(),
  budgetUsdPerTask: z.number().min(0.5).max(500).optional(),
  deployRequireApproval: z.boolean().optional(),
  autonomyDecisions: z.enum(["ask", "auto"]).optional(),
  transientRetries: z.number().int().min(0).max(3).optional(),
  stages: z.partialRecord(z.enum(STAGE_AGENT_KEYS), z.string()).optional(),
});
app.put("/api/projects/:id/settings", async (req) => {
  const { id } = req.params as { id: string };
  project(id);
  const body = overridesSchema.parse(req.body) as ProjectOverrides;
  const agentIds = new Set(["cross", "same", ...agentsOf(loadGlobal()).map((a) => a.id)]);
  for (const [k, v] of Object.entries(body.stages ?? {})) {
    if (v === "off" && OPTIONAL_STAGES.includes(k as StageAgentKey)) continue; // test yazarı, güvenlik ajanı ve PR son kapısı kapatılabilir
    if (!agentIds.has(v)) throw new Error(`bilinmeyen ajan: ${v}`);
  }
  setOverrides(id, { ...getOverrides(id), ...body, stages: { ...(getOverrides(id).stages as object ?? {}), ...body.stages } });
  changed("projects");
  return { ok: true };
});

app.post("/api/projects/:id/labels", async (req) => {
  const p = project((req.params as { id: string }).id);
  await gh.ensureLabels(p.cfg.repo, p.cfg.issueLabel);
  return { ok: true };
});

app.get("/api/tasks", async () => { const ships = deployable(); return (db.prepare("SELECT * FROM tasks ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'waiting' THEN 1 WHEN 'blocked' THEN 2 WHEN 'paused' THEN 3 WHEN 'queued' THEN 4 ELSE 5 END, priority, created_at").all() as TaskRow[]).map((t) => parseTask(t, ships)); });

app.get("/api/tasks/:id", async (req) => {
  const id = Number((req.params as { id: string }).id);
  const t = getTask(id);
  const runs = db.prepare("SELECT * FROM stage_runs WHERE task_id = ? ORDER BY id").all(id);
  const approvals = db.prepare("SELECT * FROM approvals WHERE task_id = ? ORDER BY id DESC").all(id);
  const runDir = path.join(dataDir, "runs", String(id));
  const files = existsSync(runDir) ? readdirSync(runDir).sort() : [];
  return { task: parseTask(t), runs, approvals, files };
});

app.get("/api/tasks/:id/files/:name", async (req, reply) => {
  const { id, name } = req.params as { id: string; name: string };
  if (!/^[\w.-]+$/.test(name)) return reply.code(400).send({ error: "geçersiz ad" });
  const f = path.join(dataDir, "runs", String(Number(id)), name);
  if (!existsSync(f)) return reply.code(404).send({ error: "yok" });
  return reply.type("text/plain; charset=utf-8").send(readFileSync(f, "utf8"));
});

app.get("/api/tasks/:id/events", async (req) => {
  const id = Number((req.params as { id: string }).id);
  const after = Number((req.query as { after?: string }).after ?? 0);
  return db.prepare("SELECT * FROM events WHERE task_id = ? AND id > ? ORDER BY id DESC LIMIT 600").all(id, after).reverse();
});

app.get("/api/events/recent", async () => db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 200").all().reverse());

app.post("/api/tasks/:id/start", async (req) => ({ started: manualStart(Number((req.params as { id: string }).id)) }));
app.post("/api/tasks/:id/cancel", async (req) => { cancelTask(Number((req.params as { id: string }).id)); return { ok: true }; });
app.post("/api/tasks/:id/stop", async (req) => { stopTask(Number((req.params as { id: string }).id)); return { ok: true }; });

app.post("/api/tasks/:id/close", async (req) => { await closeHumanTask(Number((req.params as { id: string }).id)); return { ok: true }; });
const depsSchema = z.array(z.number().int().positive()).max(20);
app.post("/api/tasks/:id/deps", async (req) => { await setDependencies(Number((req.params as { id: string }).id), z.object({ deps: depsSchema }).parse(req.body).deps); return { ok: true }; });
const itemSchema = z.object({ line: z.number().int().min(0), text: z.string().max(5000), done: z.boolean() });
app.post("/api/tasks/:id/item", async (req) => {
  const b = itemSchema.parse(req.body);
  await checkHumanItem(Number((req.params as { id: string }).id), b.line, b.text, b.done);
  return { ok: true };
});

const newTaskSchema = z.object({
  projectId: z.string(), title: z.string().min(3).max(200), body: z.string().max(20000).default(""),
  priority: z.enum(["P0", "P1", "P2", "P3"]), type: z.enum(["feat", "bug", "sec", "chore"]), human: z.boolean().default(false),
  labels: z.array(z.string().max(50)).max(10).default([]), deps: depsSchema.default([]),
});
app.post("/api/tasks", async (req) => {
  const b = newTaskSchema.parse(req.body);
  const p = project(b.projectId);
  checkDeps(p.id, null, b.deps);
  const url = await gh.createIssue(p.cfg.repo, b.title, b.deps.length ? withDependsOn(b.body, b.deps) : b.body, [b.human ? gh.HUMAN_LABEL : p.cfg.issueLabel, b.priority, b.type, ...b.labels]);
  // Listeye düşmesini beklemeden doğrudan kuyruğa al (GitHub listesi yeni Issue'yu gecikmeli gösterir).
  const taskId = upsertIssue(p.id, await gh.viewIssue(p.cfg.repo, Number(url.trim().split("/").pop())));
  return { url, taskId };
});

app.get("/api/approvals", async () => db.prepare(`SELECT a.*, t.project_id, t.issue_number, t.url AS issue_url, t.pr_url
  FROM approvals a JOIN tasks t ON t.id = a.task_id WHERE a.status = 'pending' ORDER BY a.id`).all());

const approvalSchema = z.object({ action: z.enum(["approve", "reject", "answer", "retry"]), answer: z.string().max(10000).optional() });
app.post("/api/approvals/:id", async (req) => {
  const b = approvalSchema.parse(req.body);
  await resolveApproval(Number((req.params as { id: string }).id), b.action, b.answer);
  return { ok: true };
});

app.get("/api/releases", async () => listReleases());
app.post("/api/releases/:projectId", async (req) => {
  const { projectId } = req.params as { projectId: string };
  const { sha } = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }).parse(req.body);
  return { id: startRelease(projectId, sha) };
});
app.post("/api/releases/:projectId/check", async (req) => {
  const { projectId } = req.params as { projectId: string };
  project(projectId);
  await refreshRelease(projectId);
  return { ok: true };
});
app.get("/api/releases/:id/log", async (req, reply) => {
  const f = releaseLog(Number((req.params as { id: string }).id));
  if (!existsSync(f)) return reply.code(404).send({ error: "yok" });
  return reply.type("text/plain; charset=utf-8").send(readFileSync(f, "utf8"));
});

app.get("/api/agents", async () => agentStatuses());
app.post("/api/agents/refresh", async () => { await refreshAvailability(); return agentStatuses(); });
app.get("/api/agents/models", async () => MODEL_SUGGESTIONS);

// Ajan profili ekle/düzenle: config.yaml'a yazılır, ajanlar yeniden yüklenir.
app.put("/api/agents/:id", async (req) => {
  const { id } = req.params as { id: string };
  if (isBusy(id)) throw new Error("Ajan şu an bir işte çalışıyor; iş bitince düzenleyin.");
  const exists = agentsOf(loadGlobal()).some((a) => a.id === id);
  if ((req.query as { create?: string }).create === "1" && exists) throw new Error(`"${id}" kimliğiyle bir ajan zaten var; başka bir kimlik yazın ya da o ajanı düzenleyin.`);
  if (exists && agentsOf(loadGlobal()).find((a) => a.id === id)?.kind === "mcp-pull") throw new Error("MCP ajanları buradan düzenlenmez.");
  saveAgent(id, agentInputSchema.parse(req.body));
  await loadAgents(loadGlobal());
  return agentStatuses();
});

app.delete("/api/agents/:id", async (req) => {
  const { id } = req.params as { id: string };
  if (isBusy(id)) throw new Error("Ajan şu an bir işte çalışıyor.");
  const usedBy = listProjects().filter((p) => p.cfg && Object.values(p.cfg.stagesResolved).includes(id)).map((p) => p.id);
  if (usedBy.length) throw new Error(`Bu ajan şu projelerde bir aşamaya atanmış: ${usedBy.join(", ")}. Önce Ayarlar'dan başka ajan seçin.`);
  deleteAgent(id);
  await loadAgents(loadGlobal());
  return agentStatuses();
});

// Küçük bir istemle giriş ve model adını dener (çok düşük maliyet).
app.post("/api/agents/:id/test", async (req) => testAgent((req.params as { id: string }).id));
app.post("/api/sync", async () => { await syncIssues(); return { ok: true, lastError: syncState.error }; });
app.post("/api/autopilot", async (req) => { setAutopilot(!!(req.body as { on?: boolean }).on); return { autopilot: autopilotOn() }; });

app.get("/api/stream", (req, reply) => {
  reply.hijack(); // yanıtı Fastify değil bu akış yönetir
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  reply.raw.write(": bağlandı\n\n");
  const send = (type: string, data: unknown) => reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const onEvent = (e: FactoryEvent) => send("event", e);
  const onChanged = (what: string) => send("changed", { what });
  bus.on("event", onEvent); bus.on("changed", onChanged);
  const ping = setInterval(() => reply.raw.write(": ping\n\n"), 20_000);
  req.raw.on("close", () => { clearInterval(ping); bus.off("event", onEvent); bus.off("changed", onChanged); });
});

app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
  reply.code(err.statusCode ?? 400).send({ error: err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : err.message });
});

if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "yok" }) : reply.sendFile("index.html")));
}

// Proje dosyalarını açılışta doğrula, hatayı ekranda göster.
for (const p of loadGlobal().projects) { try { loadProjectFile(p.path); } catch (e) { console.error(`[${p.id}] ${(e as Error).message}`); } }

const port = Number(process.env.PORT ?? g.port);
await app.listen({ host: "127.0.0.1", port });
console.log(`AI Factory: http://127.0.0.1:${port}  (veri: ${dataDir})`);
startScheduler(g.pollSeconds, g.autopilot);
void refreshAllReleases();

// Kapanışta alt süreçler de ölür (proc.ts); yarıda kalan işleri sonraki açılış sürdürür.
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { void app.close().finally(() => process.exit(0)); });
