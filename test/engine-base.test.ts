// Ana dal: eşitleme, çakışma, ilgisiz kırık ve kilitli testler.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { at, DEV, dispatch, isRunning, newTask, onMain, pending, pushMain, resolveApproval, roles, settled, start, updateTask } from "./harness.ts";

test("ana dalda kırık test: iş boşa tur atmaz; main düzelince 'yeniden dene' düzeltmeyi alıp bitirir", async () => {
  pushMain({ broken: "x" });
  const id = newTask(`${DEV} if(role==="Geliştirici"&&n>1) return {json:{summary:"değişiklik yok",unrelatedFailure:"broken dosyası main'de"}};`);
  let t = await start(id);
  assert.equal(t.status, "blocked");
  assert.equal(t.stage, "test");
  assert.match(t.note, /ilgisiz bir nedenle.*broken dosyası main'de/);
  pushMain({ broken: null });
  await resolveApproval(pending(id)!.id, "retry");
  t = await settled(id);
  assert.equal(t.status, "done", t.note);
  assert.equal(roles(id).filter((r) => r === "Geliştirici").length, 2, "düzeltme için ajan yeniden çalışmadı");
});

test("ana dal çakışması: geliştiriciye çözdürülür, iş takılmaz; çözülen çakışma hak yakmaz, ortam yenilenir", async () => {
  const id = newTask(`
    if(role==="Geliştirici"&&n===1){ save("shared.txt","iş\\n"); fs.writeFileSync("uretilen/eski","x"); }
    if(role==="Kod reviewer"&&n===2&&(fs.existsSync("uretilen/eski")||!fs.existsSync("uretilen/kurulum"))) throw new Error("derleme çıktısı eski tabandan kaldı");
    if(role==="Geliştirici"&&n>1){ try{ git("merge","origin/main"); }catch{} save("shared.txt","iş+main"+n+"\\n"); }
    if(role==="Kod reviewer"&&n<3) return {error:"API Error: 529 overloaded"};`);
  let t = await start(id);
  assert.equal(t.status, "paused");
  assert.ok(t.resume_at! > new Date().toISOString(), "kendiliğinden devam saati yazılmalı");
  pushMain({ "shared.txt": "main\n" });
  dispatch();
  assert.equal(isRunning(id), false, "saati gelmeden başlamaz");
  updateTask(id, { resume_at: new Date(0).toISOString() });
  dispatch();
  assert.equal((await settled(id)).status, "paused");
  pushMain({ "shared.txt": "main yine\n" }); // maxAttempts 2: çözülen ilk çakışma sayılsaydı burada takılırdı
  t = await start(id);
  assert.equal(t.status, "done", t.note);
  assert.equal(onMain("shared.txt"), "iş+main3");
});

test("kilitli testler: ana daldan gelen test dosyaları kilide ve kırmızı kanıtına karışmaz", async () => {
  const id = newTask(`
    if(role==="Analist") return {json:{risk:"medium",summary:"s"}};
    if(role==="Test yazarı"){ if(n===1){ save("test/kabul.sh","test -f urun.txt\\n"); return {error:"socket hang up"}; } save("urun-disi.txt","x"); }
    if(role==="Geliştirici") save("urun.txt","1");`);
  assert.equal((await start(id)).status, "paused");
  pushMain({ "test/baska.sh": "true\n" }); // yeşil: işe ait sayılsaydı kırmızı kanıtı düşerdi
  const t = await start(id);
  assert.equal(t.status, "done", t.note);
  assert.deepEqual(JSON.parse(readFileSync(at("home/runs", String(id), "acceptance.json"), "utf8")).files, ["test/kabul.sh"]);
  assert.throws(() => onMain("urun-disi.txt"), "test yazarının ürün değişikliği geri alınır");
});

test("kilitli testler: çakışmayı çözen geliştirici ana daldan gelen test değişikliğini düşürmez, kendi gevşetmesi geri alınır", async () => {
  pushMain({ "test/ortak.sh": "# bir\n\n\n\n\n# son\n", "cakisan.txt": "taban\n" });
  const id = newTask(`
    if(role==="Analist") return {json:{risk:"medium",summary:"s"}};
    if(role==="Test yazarı") save("test/ortak.sh","# bir\\n\\n\\n\\n\\n# son\\ntest -f urun2.txt\\n");
    if(role==="Geliştirici"&&n===1){ save("urun2.txt","1"); save("cakisan.txt","iş\\n"); }
    if(role==="Geliştirici"&&n===2){ try{ git("merge","origin/main"); }catch{} save("cakisan.txt","iş+main\\n"); save("test/ortak.sh","true\\n"); }
    if(role==="Kod reviewer"&&n===1) return {error:"API Error: 529 overloaded"};`);
  assert.equal((await start(id)).status, "paused");
  pushMain({ "test/ortak.sh": "# bir (main)\n\n\n\n\n# son\n", "cakisan.txt": "main\n" });
  const t = await start(id);
  assert.equal(t.status, "done", t.note);
  assert.equal(onMain("test/ortak.sh"), "# bir (main)\n\n\n\n\n# son\ntest -f urun2.txt");
  assert.equal(onMain("cakisan.txt"), "iş+main");
  assert.equal(roles(id).filter((r) => r === "Geliştirici").length, 2, "kilit için ek ajan turu atılmaz");
});
