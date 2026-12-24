// İnsan işleri (needs-human): panoda görünür, ajana verilmez, siz kapatınca GitHub'da da kapanır.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { at, db, dispatch, getTask, manualStart, runningCount, setAutopilot, settled, syncIssues, syncState } from "./harness.ts";

const { dependsOn, setDependencies, waitsFor } = await import("../src/server/deps.ts");
const { checkHumanItem, closeHumanTask } = await import("../src/server/human.ts");
type I = { number: number; title: string; body: string; url: string; state: string; labels: { name: string }[]; createdAt: string };
const read = () => JSON.parse(readFileSync(at("state", "issues.json"), "utf8")) as I[];
const write = (l: I[]) => writeFileSync(at("state", "issues.json"), JSON.stringify(l));
const add = (number: number, labels: string[], body = "") => write([...(number === 901 ? [] : read()), { number, title: `insan işi ${number}`, body, url: "", state: "OPEN", labels: labels.map((name) => ({ name })), createdAt: new Date().toISOString() }]);
const patch = (n: number, p: Partial<I>) => write(read().map((i) => (i.number === n ? { ...i, ...p } : i)));
const task = (n: number) => getTask((db.prepare("SELECT id FROM tasks WHERE issue_number = ?").get(n) as { id: number }).id);
const sync = async () => { await syncIssues(); assert.equal(syncState.error, ""); };

test("needs-human işi panoya düşer; otomatik pilot da Başlat da ajana vermez (factory etiketi de olsa)", async () => {
  add(901, ["needs-human", "P0"]); add(902, ["factory", "needs-human", "P1"]);
  await sync();
  assert.deepEqual([task(901).status, task(901).priority, task(902).status], ["human", 0, "human"]);
  setAutopilot(true); dispatch();
  assert.equal(runningCount("x"), 0);
  setAutopilot(false);
  for (const n of [901, 902]) assert.throws(() => manualStart(task(n).id), /sizde/);
});

test("kapatma GitHub Issue'sunu kapatır; GitHub hata verirse iş açık kalır", async () => {
  process.env.GH_FAIL = "1";
  await assert.rejects(closeHumanTask(task(901).id));
  delete process.env.GH_FAIL;
  assert.equal(task(901).status, "human");
  await closeHumanTask(task(901).id);
  assert.equal(read().find((i) => i.number === 901)!.state, "CLOSED");
  assert.deepEqual([task(901).status, task(901).stage], ["done", "done"]);
  await sync();
  assert.equal(task(901).status, "done", "eşitleme kapatılan işi geri açmaz");
  await assert.rejects(closeHumanTask(task(901).id), /insan işi değil/);
});

test("GitHub'da kapanan iş Bitti olur, yeniden açılan geri gelir", async () => {
  patch(902, { state: "CLOSED" }); await sync();
  assert.equal(task(902).status, "done");
  patch(902, { state: "OPEN" }); await sync();
  assert.deepEqual([task(902).status, task(902).stage], ["human", "queued"]);
});

test("etiket değişince başlamamış iş yer değiştirir", async () => {
  patch(902, { labels: [{ name: "factory" }] }); await sync();
  assert.equal(task(902).status, "queued");
  patch(902, { labels: [{ name: "needs-human" }] }); await sync();
  assert.equal(task(902).status, "human");
  patch(902, { labels: [] }); await sync();
  assert.equal(task(902).status, "cancelled");
});

test("madde işaretleme GitHub metnine yazılır; satır değiştiyse üzerine yazmaz", async () => {
  add(903, ["needs-human"], "Giriş\n- [ ] bir\r\n- [ ] iki"); await sync();
  const id = task(903).id;
  await checkHumanItem(id, 1, "- [ ] bir\r", true);
  assert.equal(read().find((i) => i.number === 903)!.body, "Giriş\n- [x] bir\r\n- [ ] iki");
  assert.equal(task(903).body, "Giriş\n- [x] bir\r\n- [ ] iki");
  await checkHumanItem(id, 1, "- [x] bir\r", false);
  patch(903, { body: "Giriş\n- [ ] başka\n- [ ] iki" });
  await assert.rejects(checkHumanItem(id, 1, "- [ ] bir", true), /değişmiş/);
  await assert.rejects(checkHumanItem(id, 0, "Giriş", true), /değişmiş/);
  assert.equal(read().find((i) => i.number === 903)!.body, "Giriş\n- [ ] başka\n- [ ] iki");
});

test("bağımlı iş önkoşul bitmeden ne elle ne otomatik başlar, bitince başlar", async () => {
  assert.deepEqual(dependsOn("x #9\n**Bağımlı:** #51, #52 ve #51\nson #7"), [51, 52]);
  assert.deepEqual(dependsOn("Ön koşul #51"), []);
  add(904, ["needs-human"]); add(906, []); add(905, ["factory"], "Bağımlı: #904, #906"); await sync();
  assert.deepEqual(waitsFor(task(905)), [904, 906], "panoda olmayan açık Issue da engeldir");
  setAutopilot(true); dispatch(); setAutopilot(false);
  assert.equal(task(905).status, "queued");
  assert.throws(() => manualStart(task(905).id), /Önce #904, #906 bitmeli/);
  await closeHumanTask(task(904).id);
  patch(906, { state: "CLOSED" }); await sync();
  assert.deepEqual(waitsFor(task(905)), []);
  writeFileSync(at("state", "scenario-905.js"), "module.exports=()=>({error:'dur'})");
  assert.equal(manualStart(task(905).id), true);
  await settled(task(905).id);
});

test("bağ ekrandan kurulur ve kaldırılır; döngü ve bilinmeyen iş reddedilir", async () => {
  add(907, ["factory"], "metin"); add(908, ["factory"], ""); await sync();
  const [a, b] = [task(907).id, task(908).id];
  patch(907, { body: "GitHub'da değişti" });
  await setDependencies(a, [908]);
  assert.equal(read().find((i) => i.number === 907)!.body, "Bağımlı: #908\n\nGitHub'da değişti", "taze metin korunur");
  await assert.rejects(setDependencies(b, [907]), /birbirine bağlanamaz/);
  await assert.rejects(setDependencies(b, [908]), /kendisine/);
  await assert.rejects(setDependencies(b, [4242]), /panoda yok/);
  await setDependencies(a, []);
  assert.equal(task(907).body, "GitHub'da değişti");
});
