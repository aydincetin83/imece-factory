// Kuyruk: yeniden başlatma, eşzamanlılık, elle başlatma.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { at, autopilotOn, db, DEV, dispatch, getTask, manualStart, newTask, recoverOnBoot, runningCount, setAutopilot, settled, stopTask, updateTask } from "./harness.ts";

test("yeniden başlatma: yarıda kalan iş kendiliğinden sürer; eşzamanlılık sınırı aşılmaz", async () => {
  const [a, b] = [newTask(DEV), newTask(DEV)];
  updateTask(a, { status: "running", stage: "analyze" });
  updateTask(b, { status: "running", stage: "analyze" });
  // Temizlik yalnız bu factory'nin konteynerlerini arar; makinede çalışan başka bir factory'ye dokunmaz.
  writeFileSync(at("bin", "podman"), `#!/bin/sh\necho "$@" >> ${at("state", "podman.log")}\n`);
  chmodSync(at("bin", "podman"), 0o755);
  await recoverOnBoot();
  assert.equal(readFileSync(at("state", "podman.log"), "utf8").trim(), `ps -aq --filter label=ai-factory=${at("home")}`);
  dispatch(); dispatch();
  assert.equal(runningCount("x"), 1, "concurrency 1");
  assert.equal((await settled(a)).status, "done");
  dispatch();
  assert.equal((await settled(b)).status, "done", getTask(b).note);
});

test("elle başlatma sıraya girer; cevap bekleyen iş yalnız Onaylar'dan sürer; otomatik pilot tercihi kalıcıdır", async () => {
  const [a, b] = [newTask(DEV), newTask(DEV)];
  assert.equal(manualStart(a), true);
  assert.equal(manualStart(b), false, "yer yokken sırada bekler");
  assert.match(getTask(b).note, /sırada/);
  assert.throws(() => manualStart(a), /zaten çalışıyor/);
  await settled(a);
  dispatch();
  await settled(b);
  updateTask(b, { status: "blocked" });
  assert.throws(() => manualStart(b), /Onaylar/);
  setAutopilot(true);
  assert.equal(autopilotOn(), true);
  assert.match(readFileSync(at("home", "config.yaml"), "utf8"), /autopilot: true/);
  setAutopilot(false);
  assert.ok(existsSync(at("home", "factory.db")));
});

test("durdurulan iş panoda kalır, kendiliğinden sürmez; Devam aynı aşamadan bitirir", async () => {
  // İlk analiz uzun sürer: durdurma ajan çalışırken gelir.
  const id = newTask(`if(role==="Analist"&&n===1) require("child_process").execSync("sleep 20");\n${DEV}`);
  assert.equal(manualStart(id), true);
  for (let i = 0; i < 400 && !existsSync(at("state", `calls-${getTask(id).issue_number}.json`)); i++) await new Promise((r) => setTimeout(r, 25));
  stopTask(id);
  let t = await settled(id);
  assert.deepEqual([t.status, t.stage, t.resume_at], ["paused", "analyze", null]);
  assert.match(t.note, /siz durdurdunuz/);
  await recoverOnBoot();
  dispatch();
  assert.equal(runningCount("x"), 0, "ne kuyruk ne yeniden başlatma durdurulan işi sürdürür");
  assert.throws(() => stopTask(id), /durdurulur/);
  manualStart(id);
  t = await settled(id);
  assert.equal(t.status, "done", t.note);
  assert.throws(() => stopTask(id), /durdurulur/);
});

test("servis konteyneri test sırasında kapanırsa kırık koda yazılmaz, geçici hata sayılır", async () => {
  const { runChecks } = await import("../src/server/pipeline/checks.ts");
  const task = getTask(newTask(DEV));
  const check = { name: "k", run: "exit 1", locks: [], timeoutMin: 1, optional: false };
  const ctx = (up: boolean) => ({ task: { ...task, worktree: at("repo") }, p: { workdir: "." }, signal: new AbortController().signal, envReady: true,
    env: { vars: {}, containers: ["pg"] }, runner: { alive: async () => up, teardown: async () => {} } }) as never;
  assert.equal((await runChecks(ctx(true), [check], "t")).ok, false, "servis ayaktaysa gerçek kırık");
  await assert.rejects(runChecks(ctx(false), [check], "t"), (e: Error) => e.constructor.name === "TransientError");
});

test("otomatik çekme: paralellik sayısı kadar iş öncelik sırasıyla başlar, yer boşalınca sıradaki çekilir", async () => {
  const { setOverrides } = await import("../src/server/db.ts");
  setOverrides("x", { concurrency: 2 });
  const [a, b, c, bagli] = [newTask(DEV, ["factory", "P3"]), newTask(DEV, ["factory", "P1"]), newTask(DEV, ["factory", "P2"]), newTask(DEV, ["factory", "P0"])];
  updateTask(bagli, { body: `Bağımlı: #${getTask(a).issue_number}` });
  const others = (db.prepare("SELECT id FROM tasks WHERE status = 'queued'").all() as { id: number }[]).filter((t) => ![a, b, c, bagli].includes(t.id));
  for (const t of others) updateTask(t.id, { status: "cancelled" });
  setAutopilot(true); // açılınca hemen çeker
  assert.equal(runningCount("x"), 2);
  assert.deepEqual([a, b, c, bagli].map((id) => getTask(id).status === "queued"), [true, false, false, true], "P1 ve P2 başlar; P0 olsa da bağımlı iş bekler");
  await Promise.all([settled(b), settled(c)]);
  dispatch();
  assert.equal(runningCount("x"), 1, "sıradaki çekildi, bağımlı iş hâlâ bekliyor");
  assert.equal((await settled(a)).status, "done", getTask(a).note);
  dispatch();
  assert.equal((await settled(bagli)).status, "done", "önkoşul bitince o da çekilir");
  setAutopilot(false);
  setOverrides("x", {});
});
