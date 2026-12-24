// Deneme sınırları ve ajanın beklenmedik davranışları.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEV, newTask, onMain, start } from "./harness.ts";

test("deneme hakkı kapı başınadır; geçmişi yeniden yazan ajan push'u kilitlemez; json'suz cevap yeniden sorulur", async () => {
  const change = `{json:{verdict:"changes",summary:"düzelt",findings:[{severity:"major",issue:"x"}]}}`;
  const id = newTask(`${DEV}
    if(role==="Geliştirici"&&n===2) save("r2.txt","2");
    if(role==="Geliştirici"&&n===3){ fs.writeFileSync("r2.txt","3"); git("add","-A"); git("commit","-q","--amend","-m","geçmiş değişti"); }
    if(role==="Kod reviewer"&&n===1) return {text:"json yok"};
    if(role==="Kod reviewer"&&n===2) return ${change};
    if(role==="PR son kapısı"&&n===1) return ${change};`);
  const t = await start(id);
  assert.equal(t.status, "done", t.note); // maxAttempts 2: ortak sayaç olsaydı ikinci dönüşte takılırdı
  assert.equal(t.attempt, 2);
  assert.equal(onMain("r2.txt"), "3");
});
