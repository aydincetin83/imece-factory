// Akış: işin baştan sona gidişi, insana düşme ve notla sürme.
import assert from "node:assert/strict";
import { test } from "node:test";
import { calls, DEV, newTask, onMain, pending, resolveApproval, roles, settled, start } from "./harness.ts";

test("sorunsuz iş PR ve merge ile biter", async () => {
  const id = newTask(DEV);
  const t = await start(id);
  assert.equal(t.status, "done", t.note);
  assert.equal(t.stage, "done");
  assert.equal(onMain(`f${t.issue_number}.txt`), "v1");
  assert.deepEqual(roles(id), ["Analist", "Geliştirici", "Kod reviewer", "Belgeci", "PR son kapısı"]);
});

test("aynı kapı sınırda insana düşer; not geliştiriciye ulaşır ve iş geliştirmeden sürer", async () => {
  const id = newTask(`${DEV}
    if(role==="Kod reviewer"&&n<=2) return {json:{verdict:"changes",summary:"olmadı",findings:[{severity:"blocker",issue:"eksik"}]}};`);
  let t = await start(id);
  assert.equal(t.status, "blocked");
  assert.equal(t.stage, "implement", "yeniden deneme aynı kodu tekrar inceletmemeli");
  assert.match(t.note, /"kod review" kapısı 2 denemede/);
  await resolveApproval(pending(id)!.id, "retry", "şu dosyaya bak");
  t = await settled(id);
  assert.equal(t.status, "done", t.note);
  const last = calls(id).filter((c) => c.role === "Geliştirici").at(-1)!.prompt;
  assert.match(last, /eksik[\s\S]*Kullanıcı notu:\nşu dosyaya bak/);
});

/** Kod review kilitli testi eleştirir; geliştirici, istemde `seen` görünene kadar aynı itirazı yineler. */
const OBJECTS = (file: string, seen: string, extra = "") => `
    if(role==="Analist") return {json:{risk:"medium",summary:"s"}};
    if(role==="Test yazarı"){ if(n<3) save("test/${file}.sh","test -f ${file}.txt # "+(n===1?"kırılgan":"düzeldi")+"\\n"); return {json:{notes:"kırılgan koşul çıkarıldı (tur "+n+")"}}; }
    if(role==="Geliştirici"&&n===1) save("${file}.txt","1");
    if(role==="Geliştirici"&&n>1&&!prompt.includes("${seen}")) return {json:{summary:"değişiklik yok",testObjection:"kabul testi kırılgan"}};
    if(role==="Kod reviewer"&&n===1) return {json:{verdict:"changes",summary:"kilitli test kırılgan",findings:[]}};${extra}`;

test("test yazarının itiraza cevabı geliştiriciye ulaşır; giderilmiş itiraz döngüye girmez", async () => {
  const id = newTask(OBJECTS("itiraz", "kırılgan koşul çıkarıldı (tur 2)"));
  const t = await start(id);
  assert.equal(t.status, "done", t.note);
  const dev = calls(id).filter((c) => c.role === "Geliştirici").map((c) => c.prompt);
  assert.equal(dev.length, 3, "tek itiraz turu yeter");
  assert.match(dev[2], /kilitli test kırılgan[\s\S]*test\/itiraz\.sh/, "inceleme notu da cevap da görünür");
  assert.equal(onMain("test/itiraz.sh"), "test -f itiraz.txt # düzeldi");
});

test("itirazda takılan işe yazılan kullanıcı notu test yazarına da geliştiriciye de ulaşır", async () => {
  const id = newTask(OBJECTS("karar", "Kullanıcı notu:\\nitiraz haklı, devam et"));
  let t = await start(id);
  assert.equal(t.status, "blocked");
  assert.equal(t.stage, "testWrite");
  await resolveApproval(pending(id)!.id, "retry", "itiraz haklı, devam et");
  t = await settled(id);
  assert.equal(t.status, "done", t.note);
  const last = (role: string) => calls(id).filter((c) => c.role === role).at(-1)!.prompt;
  assert.match(last("Test yazarı"), /itiraz haklı, devam et/);
  assert.equal(last("Geliştirici").match(/TEST YAZARININ CEVABI/g)?.length, 1, "eski cevaplar birikmez");
});
