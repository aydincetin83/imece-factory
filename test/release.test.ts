// Yayın: iş merge ile biter; canlıya çıkış proje başına tek karttan yürür.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { at, db, DEV, dispatch, getTask, newTask, onMainSha, pending, pushMain, recoverOnBoot, settled, start, updateTask } from "./harness.ts";

const { listReleases, refreshRelease, releaseState, scopeOf, startRelease } = await import("../src/server/pipeline/release.ts");
const live = at("state", "live"), runs = at("state", "runs"), mode = at("state", "mode"), sick = at("state", "sick");
// Sahte canlı: "live" dosyası. mode: fail = betik canlıya dokunmadan düşer; drop = canlıya alır ama sonuç gelmez (bağlantı koptu).
writeFileSync(at("bin", "yayinla"), `#!/bin/sh\necho $1 >> ${runs}\nm=$(cat ${mode} 2>/dev/null)\nsleep 0.3\n[ "$m" = fail ] && { echo patladi; exit 1; }\necho $1 > ${live}\n[ "$m" = drop ] && exit 255\nexit 0\n`, { mode: 0o755 });
const yaml = readFileSync(at("repo", "factory.yaml"), "utf8");
const deploy = (extra = "") => writeFileSync(at("repo", "factory.yaml"), `${yaml}deploy: { enabled: true, run: "${at("bin", "yayinla")} {{ref}}", health: "test ! -f ${sick}", currentRef: "cat ${live}"${extra} }\n`);
deploy();
writeFileSync(live, onMainSha());

const card = () => listReleases()[0];
const state = (id: number) => releaseState(getTask(id), new Set(["x"]));
const deployed = () => (existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n") : []);
/** Süren yayın ve denetimler sıradadır: yeni bir denetim onlar bitince döner. */
const release = async () => { const id = startRelease("x", card().card!.target!); await refreshRelease("x"); return id; };
const row = (id: number) => db.prepare("SELECT * FROM releases WHERE id = ?").get(id) as { status: string; note: string };

test("iki iş tek kartta birikir, tek yayınla canlıya çıkar; ikinci yayın üst üste binmez", async () => {
  const a = newTask(DEV), b = newTask(DEV);
  assert.equal((await start(a)).status, "done", getTask(a).note);
  assert.equal((await start(b)).status, "done", getTask(b).note);
  await refreshRelease("x");
  assert.equal(pending(a), undefined, "iş başına onay açılmaz");
  assert.deepEqual([state(a), state(b)], ["waiting", "waiting"]);
  assert.deepEqual(card().tasks.map((t) => t.id), [a, b]);
  assert.equal(card().card!.target, onMainSha());
  assert.equal(card().card!.commits.length, 2);
  assert.throws(() => startRelease("x", "0".repeat(40)), /yeniden onaylayın/);

  const done = release();
  assert.throws(() => startRelease("x", card().card!.target!), /zaten sürüyor/);
  while (row(card().last!.id).status === "running") await new Promise((r) => setTimeout(r, 5));
  assert.notEqual(card().card?.ready, true, "yayın bitince eski kart yeniden onaya açılmaz");
  assert.equal(row(await done).status, "done");
  assert.deepEqual(deployed(), [onMainSha()]);
  assert.deepEqual([state(a), state(b)], ["live", "live"]);
  assert.equal(card().card!.ready, false);
  assert.throws(() => startRelease("x", onMainSha()), /Yayınlanacak bir değişiklik yok/);
});

test("yayın ve canlı bağlantısı hataları yalnız kartta kalır; kopan bağlantıda gerçeği canlı söyler", async () => {
  const id = newTask(DEV), before = readFileSync(live, "utf8");
  rmSync(live); // canlı okunamıyor
  assert.equal((await start(id)).status, "done", "canlıya erişilemese de iş takılmaz");
  await refreshRelease("x");
  assert.match(card().card!.problem, /okunamadı/);
  assert.throws(() => startRelease("x", onMainSha()), /okunamadı/);
  writeFileSync(live, before);
  await refreshRelease("x");
  assert.equal(card().card!.ready, true);

  writeFileSync(mode, "fail");
  const failed = await release();
  assert.equal(row(failed).status, "failed");
  assert.match(row(failed).note, /patladi/);
  assert.equal(state(id), "waiting");
  assert.equal(card().card!.ready, true, "aynı karttan yeniden denenebilir");

  writeFileSync(mode, "drop");
  writeFileSync(sick, "");
  const dropped = await release();
  assert.equal(row(dropped).status, "failed", "sağlıksız sürüm başarılı sayılmaz");
  assert.equal(state(id), "waiting");
  assert.match(card().card!.warnings.join(), /sağlık/);
  rmSync(sick);
  await refreshRelease("x");
  assert.equal(row(dropped).status, "done");
  assert.match(row(dropped).note, /sonucu alınamadı/);
  assert.equal(state(id), "live");
  rmSync(mode);
});

test("canlıdaki commit ana dalda yoksa yayın başlamaz", async () => {
  const good = readFileSync(live, "utf8");
  const { execFileSync } = await import("node:child_process");
  const git = (...a: string[]) => execFileSync("git", ["-C", at("repo"), ...a], { encoding: "utf8" }).trim();
  writeFileSync(live, git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "elle yayınlanan"));
  pushMain({ "elle.txt": "x" });
  await refreshRelease("x");
  assert.equal(card().card!.ready, false);
  assert.match(card().card!.problem, /DÜŞÜRÜR[\s\S]*elle yayınlanan/);
  writeFileSync(live, good);
});

test("eski akışta canlı onayında ya da yayında kalan iş açılışta biter; yarıda kalan yayının sonucu canlıdan okunur", async () => {
  const id = newTask(DEV);
  await start(id);
  await refreshRelease("x");
  const sha = onMainSha(), merged = getTask(id).merge_sha;
  updateTask(id, { status: "running", stage: "deploy", merge_sha: null });
  db.prepare("INSERT INTO approvals(task_id, kind, title) VALUES(?, 'deploy', 'eski kart')").run(id);
  const rel = Number(db.prepare("INSERT INTO releases(project_id, sha) VALUES('x', ?)").run(sha).lastInsertRowid);
  writeFileSync(live, sha); // sunucu kapanırken yayın tamamlanmıştı
  const count = deployed().length;
  await recoverOnBoot();
  assert.equal(pending(id), undefined);
  assert.equal(row(rel).status, "failed");
  dispatch();
  assert.equal((await settled(id)).status, "done", getTask(id).note);
  assert.equal(getTask(id).merge_sha, merged);
  await refreshRelease("x");
  assert.equal(row(rel).status, "done");
  assert.equal(state(id), "live");
  assert.equal(deployed().length, count, "yeniden yayın yapılmaz");
});

test("onaysız mod: merge'den sonra kendiliğinden yayınlanır, başarısız commit döngüye girmez", async () => {
  deploy(", requireApproval: false");
  writeFileSync(mode, "fail");
  const id = newTask(DEV), count = deployed().length;
  await start(id);
  for (let i = 0; i < 4; i++) await refreshRelease("x");
  assert.equal(deployed().length, count + 1);
  assert.equal(card().last!.status, "failed");
  rmSync(mode);
  const next = newTask(DEV);
  await start(next);
  for (let i = 0; i < 4; i++) await refreshRelease("x");
  assert.deepEqual([state(id), state(next)], ["live", "live"]);
});

/** Geliştirici ilk turda verilen dosyaları yazar. */
const writes = (...files: string[]) => newTask(`if(role==="Geliştirici"&&n===1) for(const f of ${JSON.stringify(files)}) save(f, "v"+process.cwd());`);

test("kapsam: listelenmeyen yol sunucu sayılır; ayrım tanımlı değilse her iş yayın bekler", () => {
  const d = { appPaths: ["apps/mobile/**"], ignore: ["docs/**", "apps/*/test/**"] } as never;
  assert.equal(scopeOf(["apps/mobile/a.ts", "docs/x.md"], d), "app");
  assert.equal(scopeOf(["docs/x.md", "apps/web/test/a.test.ts"], d), "none");
  assert.equal(scopeOf(["apps/mobile/a.ts", "apps/web/src/a.ts"], d), "both");
  assert.equal(scopeOf(["apps/mobile/a.ts", "package-lock.json"], d), "both");
  assert.equal(scopeOf(["yeni-klasor/a.ts"], d), "server");
  assert.equal(scopeOf(["apps/mobile/a.ts"], { appPaths: [], ignore: [] } as never), "server");
});

test("yalnız mobil ya da belge değiştiyse canlıya alma istenmez, onaysız modda da yayınlanmaz", async () => {
  deploy(', requireApproval: false, appPaths: ["apps/mobile/**"], ignore: ["docs/**"]');
  writeFileSync(live, onMainSha());
  const app = writes("apps/mobile/ekran.ts", "docs/mobil.md"), doc = writes("docs/not.md"), count = deployed().length;
  assert.equal((await start(app)).status, "done", getTask(app).note);
  assert.equal((await start(doc)).status, "done", getTask(doc).note);
  for (let i = 0; i < 3; i++) await refreshRelease("x");
  assert.deepEqual([state(app), state(doc)], ["app", "none"]);
  assert.deepEqual(card().tasks, []);
  assert.deepEqual([card().card!.ready, card().card!.noServerChange, card().card!.commits.length], [false, true, 2]);
  assert.equal(deployed().length, count);
  assert.throws(() => startRelease("x", onMainSha()), /Yayınlanacak bir değişiklik yok/);
});

test("sunucu işi yayınlanınca aradaki mobil iş canlıda sayılmaz; ikisine dokunan iş yayın bekler", async () => {
  deploy(', appPaths: ["apps/mobile/**"], ignore: ["docs/**"]');
  const app = writes("apps/mobile/b.ts"), both = writes("apps/mobile/c.ts", "apps/web/c.ts");
  for (const id of [app, both]) assert.equal((await start(id)).status, "done", getTask(id).note);
  updateTask(app, { ship_scope: null, live_at: "2026-01-01T00:00:00.000Z" }); // ayrımdan önce "canlıda" yazılmış mobil iş de düzelir
  await refreshRelease("x");
  assert.deepEqual([state(app), state(both)], ["app", "waiting"]);
  assert.deepEqual(card().tasks.map((t) => t.id), [both]);
  assert.deepEqual([card().card!.ready, card().card!.noServerChange], [true, false]);
  await release();
  assert.deepEqual([state(app), state(both)], ["app", "live"]);
  assert.equal(getTask(both).ship_scope, "both");
});
