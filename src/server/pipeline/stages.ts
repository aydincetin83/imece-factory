// Aşamalar: her biri işini yapar ve geçilecek aşamayı döndürür. Sıralama, durdurma ve sürdürme engine.ts'tedir.
import { existsSync } from "node:fs";
import path from "node:path";
import { db, now } from "../db.ts";
import { changed, emit } from "../events.ts";
import * as gh from "../github.ts";
import { resolveStageAgent } from "../agents/registry.ts";
import { failureExcerpt, sleep, tail } from "../proc.ts";
import * as ws from "../workspace.ts";
import { runAgent, runAgentJson, runVerdict } from "./agentRun.ts";
import * as A from "./autonomy.ts";
import { ensureEnv, runChecks, runTargeted, syncBase } from "./checks.ts";
import { backTo, gatePassed, isLastRound, issueComment, issueStatus, log, openApproval, patch, readAcceptance, readRun, readSpec, rmRun, setStage, writeRun, type Acceptance, type Ctx, type Next, type SpecMeta, type Stage } from "./context.ts";
import { BlockError } from "./errors.ts";
import { askRepro, gateOn, isBug, scanSecrets } from "./gates.ts";
import * as P from "./prompts.ts";
import * as T from "./tests.ts";

const DIFF_MAX = 150_000;
const stripJson = (s: string) => s.replace(/```json[\s\S]*?```/g, "").trim();
const bullets = (list: string[]) => list.map((x) => `- ${x}`).join("\n");

/** Geliştirici ajanı işin başında sabitlenir; "karşı model" seçimleri (test yazarı, review) buna göre çözülür. */
function ensureImplementer(c: Ctx) {
  if (!c.task.implementer) patch(c, { implementer: resolveStageAgent(c.p.stagesResolved.implement, null).id });
}

/**
 * Ajan yasak/izinsiz komut yüzünden hiçbir şey üretemedi. "open" modda komut yasak listesindedir ve ajan başka yoldan
 * ilerleyebilir: geri bildirimle döner. "list" modda izin ayarı eksiktir, bunu yalnız insan düzeltebilir.
 */
function denied(c: Ctx, stage: "implement" | "testWrite", denials: string[]): Next {
  if (c.p.agentTools.bash === "list") {
    throw new BlockError(`Ajan şu komutlar için izin bekledi ve reddedildi; bu yüzden iş ilerlemedi:\n${bullets(denials)}\n\nÇözüm: Ayarlar → Genel → Ajanların komut izni bölümünde her komuta izin verin (yasak listesi korunur) ya da bu komutları listeye ekleyin; sonra yeniden deneyin.`);
  }
  return backTo(c, stage, "yasak komut", `Şu komutlar yasak olduğu için reddedildi ve hiçbir değişiklik üretmedin:\n${bullets(denials)}\nAynı komutları yeniden deneme; izinli yoldan ilerle.\n${P.FORBIDDEN}`);
}

async function analyze(c: Ctx): Promise<Next> {
  const answers = readRun(c, "answers.md"), applied = Number(readRun(c, "answers-applied.txt") || 0), prevSpec = readRun(c, "spec.md");
  // Karar cevabından sonra analiz baştan yapılmaz: mevcut spesifikasyon yalnız cevaplara göre güncellenir.
  const update = !!prevSpec && answers.length > applied;
  if (update) log(c.task.id, "karar cevabı: spesifikasyon baştan yazılmadan güncelleniyor");
  const { text, agentId, json: meta } = await runAgentJson<SpecMeta & { needsDecision?: boolean; questions?: unknown[] }>(c, {
    key: "analyze", role: "analyst", timeoutMin: update ? 15 : 30,
    prompt: update ? P.specUpdatePrompt(c.p, c.task, prevSpec, answers.slice(applied)) : P.analystPrompt(c.p, c.task, answers),
  });
  writeRun(c, "answers-applied.txt", String(answers.length));
  writeRun(c, "spec.md", text);
  writeRun(c, "spec.json", JSON.stringify(meta, null, 2));
  await issueComment(c, `🧭 **AI Factory analizi** (${agentId}) — risk: ${meta.risk}${meta.needsMigration ? " · migration var" : ""}\n\n<details><summary>Spesifikasyon</summary>\n\n${stripJson(text)}\n</details>`);
  if (!meta.needsDecision || !meta.questions?.length) return "testWrite";

  const qs = meta.questions.map(A.normalizeQuestion), questions = A.questionsText(qs);
  const rounds = Number(readRun(c, "auto-rounds.txt") || 0);
  const verdict = A.assess(c.p.autonomy, meta, qs, rounds);
  if (!verdict.auto) {
    const why = c.p.autonomy.decisions === "auto" ? `\n\nNeden size soruluyor:\n${bullets(verdict.reasons)}` : "";
    openApproval(c.task.id, "decision", `Karar gerekli: #${c.task.issue_number} ${c.task.title}`, `${questions}${why}`);
    await issueStatus(c, "waiting");
    setStage(c, "decision");
    return "wait";
  }
  // Otonom karar: kritik olmayan sorularda analistin önerisiyle ilerlenir; kayıt Issue'ya, ekrana ve PR'a yazılır.
  const answer = A.autoAnswerText(qs);
  const allAnswers = `${answers}\nSorular:\n${questions}\nCevap (factory'nin otomatik kararı, öneriler):\n${answer}\n`;
  writeRun(c, "auto-rounds.txt", String(rounds + 1));
  writeRun(c, "answers.md", allAnswers);
  writeRun(c, "answers-applied.txt", String(allAnswers.length));
  writeRun(c, "auto-decisions.md", `${readRun(c, "auto-decisions.md")}${questions}\n\n`);
  db.prepare("INSERT INTO approvals(task_id, kind, title, detail, status, answer, resolved_at) VALUES(?, 'decision', ?, ?, 'auto', ?, ?)")
    .run(c.task.id, `Otomatik karar: #${c.task.issue_number} ${c.task.title}`, questions, answer, now());
  emit({ task_id: c.task.id, kind: "approval", message: `🤖 Otomatik karar (kritik değil, öneriyle devam):\n${answer}` });
  changed("approvals");
  await issueComment(c, `🤖 **AI Factory otomatik karar verdi** (kritik değil; önerilen seçeneklerle devam ediyor). Farklı isterseniz işi durdurup yorum yazın.\n\n${questions}`);
  // Spesifikasyon zaten önerilen seçeneklerle yazıldı: yeniden analiz yok, kararlar spesifikasyona eklenir.
  writeRun(c, "spec.md", `${text}\n\n## Kararlar (factory'nin otomatik kararı, önerilen seçenekler)\n${questions}\n`);
  writeRun(c, "spec.json", JSON.stringify({ ...meta, needsDecision: false }, null, 2));
  return "testWrite";
}

/** Kullanıcıya "yeniden üretilemedi" kartını açar; cevap gelene kadar iş bekler. */
async function openRepro(c: Ctx, reason: string, a: Acceptance, tests: string): Promise<Next> {
  writeRun(c, "repro.json", JSON.stringify({ ...a, unproven: reason }));
  openApproval(c.task.id, "repro", `Hata yeniden üretilemedi: #${c.task.issue_number} ${c.task.title}`, [
    `Neden: ${reason}`, "",
    `Yazılan testler (geliştirmeden önce zaten geçiyor): ${a.files.join(", ") || "yok"}`, "",
    "Seçenekler:",
    "- Kanıtsız devam et: testler regresyon koruması olarak kilitlenir, canlı onay kartında uyarı çıkar.",
    "- Ek bilgi ver: log, ekran görüntüsü metni ya da adımlar test yazarına gider ve yeniden denenir.",
    "- İşi kapat.",
    ...(tests ? ["", tests] : []),
  ].join("\n"));
  await issueStatus(c, "waiting");
  await issueComment(c, `🔎 **Hata testle yeniden üretilemedi**; kullanıcı kararı bekleniyor.\n\n${reason}`);
  return "wait";
}

/** Kırmızı kanıtı kapısı: "test yok" ve "test zaten yeşil" aynı kapının turlarıdır. */
const RED_GATE = "kırmızı kanıtı";

/**
 * İtiraz turundan sonra test yazarının cevabını geliştiricinin geri bildirimine ekler. Geri bildirim itirazdan önceki turdan
 * kalır; cevap eklenmezse geliştirici test düzeltilmiş olsa da aynı itirazı yineler ve iş kapının sınırına takılır.
 */
const REPLY = "## TEST YAZARININ CEVABI";
function replyToDeveloper(c: Ctx, objection: string, text: string, notes: string, files: string[], changedFiles: string[]) {
  const old = readRun(c, "feedback.md").split(REPLY)[0].trim(); // önceki turların cevabı birikmez
  const at = objection.indexOf("Kullanıcı notu:");
  writeRun(c, "feedback.md", [
    old,
    `${REPLY}
Kilitli testlere yapılan itiraz test yazarına iletildi. Bu turda ${changedFiles.length ? `değişen test dosyaları: ${changedFiles.join(", ")}` : "test dosyası değişmedi (önceki turda düzeltilmiş ya da itiraz yerinde bulunmamış olabilir)"}.
Yukarıdaki geri bildirim bu cevaptan ÖNCE yazıldı. Kilitli dosyaların şimdiki hâlini oku (${files.join(", ")}): eleştirilen koşul
artık yoksa madde giderilmiştir, "testObjection" alanını boş bırak. Yalnız şimdiki dosyada süren bir çelişki varsa yeniden itiraz et.`,
    tail(notes || text.replace(/```json[\s\S]*?```/g, "").trim(), 3000),
    at >= 0 ? objection.slice(at).trim() : "",
  ].filter(Boolean).join("\n\n"));
}

type TestWriterMeta = { notes?: string; skip?: boolean; affectedTests?: string[]; notTestable?: Array<{ criterion: number; why: string }>; notReproducible?: string };

async function testWrite(c: Ctx): Promise<Next> {
  ensureImplementer(c);
  const prev = readAcceptance(c), relock = prev.files.length > 0; // relock: kilitten sonraki tur (geliştirici itirazı)
  const objection = readRun(c, "testwrite-feedback.md");
  const gate = gateOn(c.p, "testWrite", readSpec(c));
  if (!gate.on && !relock) {
    log(c.task.id, `Test yazarı atlandı (${gate.why}): testleri geliştirici yazar.`);
    return "implement";
  }
  const dir = c.task.worktree!, before = await ws.headSha(dir);
  const r = await runAgent(c, { key: "testWrite", role: "test-writer", canWrite: true, timeoutMin: 60, prompt: P.testWriterPrompt(c.p, c.task, readRun(c, "spec.md"), objection, prev.files) });
  const meta = P.extractJson<TestWriterMeta>(r.text);
  await ws.commitAll(dir, `test: kabul testleri (#${c.task.issue_number})`);
  // İlk kilitten önce dalda yalnız test yazarının turları vardır: hepsi sayılır. Kilitten sonra yalnız bu turdakiler;
  // geliştiricinin kendi testleri kilitlenmez.
  const since = relock ? before : await ws.mergeBase(dir, c.p.baseBranch);
  const changes = await T.changedSince(dir, since);
  // Test yolu dışındaki değişiklikler ve test silmeleri geri alınır: test yazarı ürün koduna dokunmaz, test silmez.
  const isBad = (x: T.Change) => x.status === "D" || !T.matchesAny(x.file, c.p.tests.paths);
  const bad = changes.filter(isBad).map((x) => x.file);
  if (bad.length) {
    await T.restoreFiles(dir, since, bad, `factory: test yazarının izinsiz değişiklikleri geri alındı (#${c.task.issue_number})`);
    log(c.task.id, `test yazarının test dışı değişiklikleri / silmeleri geri alındı: ${bad.join(", ")}`, "error");
  }
  const mine = changes.filter((x) => !isBad(x)).map((x) => x.file);
  const files = [...new Set([...prev.files, ...mine])].sort();
  const notTestable = (meta?.notTestable ?? []).map((n) => `- koşul ${n.criterion}: ${n.why}`).join("\n");
  const declared = typeof meta?.notReproducible === "string" ? meta.notReproducible.trim() : "";
  const askUser = (proven: boolean) => askRepro({ bug: isBug(c.task.labels), proven, declared: !!declared, lastAttempt: isLastRound(c, RED_GATE) });

  if (!files.length) {
    if (meta?.skip) {
      writeRun(c, "acceptance.json", JSON.stringify({ files: [], sha: before, skip: "test yazarı: davranış değişikliği yok", agent: r.agentId }));
      writeRun(c, "acceptance.md", `Kabul testi yazılmadı (${r.agentId}): iş davranış değiştirmiyor.\n${notTestable}`);
      return "implement";
    }
    if (r.denials.length) return denied(c, "testWrite", r.denials);
    if (askUser(false)) return openRepro(c, declared || "Test yazarı hatayı yakalayan bir test yazamadı.", { files: [], sha: before, agent: r.agentId }, notTestable);
    return backTo(c, "testWrite", RED_GATE, "Hiç test dosyası yazmadın. Kabul koşulları için test yaz ya da iş davranış değiştirmiyorsa \"skip\": true ile açıkla.");
  }
  // Kırmızı kanıtı: kabul testleri geliştirmeden önce geçmemeli (geçiyorsa eksik davranışı yakalamıyorlar).
  // Kilitten sonraki turda kod zaten yazılmış olabilir; kırmızı beklenmez.
  const red = relock ? { results: [], uncovered: [] } : await runTargeted(c, mine, "red");
  const green = red.results.filter((x) => x.code === 0);
  const summary = [
    ...(prev.unproven ? [`⚠️ Kırmızı kanıtı yok (kullanıcı onayıyla devam): ${prev.unproven}`] : []), // itiraz turunda işaret kaybolmasın
    `Test yazarı: ${r.agentId} · kilitli dosyalar: ${files.join(", ")}`,
    ...red.results.map((x) => `- kırmızı kanıtı ${x.name}: rc=${x.code} ${x.code === 0 ? "⚠️ YEŞİL" : "✓ kırmızı"} (${x.files.join(", ")})\n\`\`\`\n${failureExcerpt(x.out, 1200)}\n\`\`\``),
    ...(relock ? ["- itiraz turu: kod yazılmış olabileceği için kırmızı kanıtı istenmedi"] : []),
    ...(red.uncovered.length ? [`- kırmızı kanıtı yapılamadı (kural yok, ajan beyanı): ${red.uncovered.join(", ")}`] : []),
    ...(notTestable ? ["Test edilemeyen koşullar:", notTestable] : []),
  ].join("\n");
  writeRun(c, "acceptance.md", summary);
  const lock: Acceptance = { files, sha: await ws.headSha(dir), agent: r.agentId, affected: meta?.affectedTests ?? [], unproven: prev.unproven };
  // Kanıtlı sayılır: itiraz turu ya da hiç yeşil yok ve (en az bir kırmızı var ya da test yazarı üretemediğini söylemedi).
  const proven = relock || (!green.length && (red.results.length > 0 || !declared));
  if (askUser(proven)) return openRepro(c, declared || `${c.p.maxAttempts} denemede geliştirmeden önce kırmızı olan bir test yazılamadı.`, lock, summary);
  if (green.length) {
    return backTo(c, "testWrite", RED_GATE, `Şu testler geliştirme yapılmadan önce zaten geçiyor, yani eksik davranışı yakalamıyorlar:\n${bullets(green.map((x) => x.files.join(", ")))}\nDavranışı gerçekten doğrulayacak şekilde düzelt.\n\n${green.map((x) => tail(x.out, 2000)).join("\n\n")}`);
  }
  writeRun(c, "acceptance.json", JSON.stringify(lock));
  if (relock && objection) replyToDeveloper(c, objection, r.text, typeof meta?.notes === "string" ? meta.notes.trim() : "", files, mine);
  rmRun(c, "testwrite-feedback.md");
  log(c.task.id, `kabul testleri kilitlendi (${files.length} dosya, ${lock.sha.slice(0, 8)})`);
  return "implement";
}

type DeveloperMeta = { testObjection?: string; unrelatedFailure?: string; testsAdded?: string[]; uiChanged?: boolean };

async function implement(c: Ctx): Promise<Next> {
  ensureImplementer(c);
  const dir = c.task.worktree!, acc = readAcceptance(c), feedback = readRun(c, "feedback.md");
  const before = await ws.headSha(dir);
  const r = await runAgent(c, { key: "implement", role: "developer", canWrite: true, timeoutMin: 90, prompt: P.developerPrompt(c.p, c.task, readRun(c, "spec.md"), feedback, acc.files, acc.unproven) });
  writeRun(c, "developer.md", r.text);
  const meta = P.extractJson<DeveloperMeta>(r.text);
  if (await ws.commitAll(dir, `factory: geliştirici değişiklikleri (#${c.task.issue_number})`)) log(c.task.id, "commit edilmemiş değişiklikler factory tarafından commit edildi");
  const unchanged = (await ws.headSha(dir)) === before;
  // Düzeltme turunda ajan "değişiklik gerekmiyor" diyebilir; o zaman reddedilen komuta takılmadan testler yeniden koşar.
  if (r.denials.length && unchanged && !(feedback && meta)) return denied(c, "implement", r.denials);
  if (r.denials.length) log(c.task.id, `geliştirici bazı komutları çalıştıramadı: ${r.denials.join(" · ")}`, "error");
  // Kilitli kabul testleri: geliştiricinin değişikliği geri alınır; kodun yeterli olup olmadığını test aşaması söyler.
  if (acc.files.length && acc.sha) {
    const undone = await T.enforceLock(dir, acc, await ws.mergeBase(dir, c.p.baseBranch), `factory: kilitli kabul testleri geri yüklendi (#${c.task.issue_number})`);
    if (undone.length) log(c.task.id, `geliştirici kilitli kabul testlerini değiştirdi; geri alındı: ${undone.join(", ")}`, "error");
    writeRun(c, "acceptance.json", JSON.stringify({ ...acc, sha: await ws.headSha(dir) }));
  }
  if (meta?.testObjection?.trim() && acc.files.length) {
    return backTo(c, "testWrite", "geliştirici itirazı", `Geliştirici bir kabul testine itiraz etti. Haklıysa testi düzelt, değilse aynen bırak ve nedenini json "notes" alanına yaz:\n${meta.testObjection}`);
  }
  if ((await ws.commitsAhead(dir, c.p.baseBranch)) === 0) throw new BlockError("Geliştirici hiçbir değişiklik üretmedi.");
  rmRun(c, "feedback.md"); // giderildi; sonraki tur yalnız yeni geri bildirimi görür
  writeRun(c, "unrelated.md", unchanged && feedback ? (meta?.unrelatedFailure?.trim() ?? "") : "");
  return "test";
}

/** Kırılan test geliştiriciye döner. Geliştirici kırığın bu işle ilgisiz olduğunu saptadıysa boşuna tur atılmaz, insana kalır. */
function testFailed(c: Ctx, gate: string, detail: string): Next {
  const unrelated = readRun(c, "unrelated.md");
  if (!unrelated) return backTo(c, "implement", gate, detail);
  rmRun(c, "unrelated.md");
  throw new BlockError(`Testler bu işle ilgisiz bir nedenle kırılıyor (geliştiricinin saptaması): ${unrelated}\n\n${c.p.baseBranch}'de ya da ortamda düzeltip "Yeniden dene" deyin; ${c.p.baseBranch}'deki düzeltme işe kendiliğinden alınır.\n\n${detail}`);
}

const CONFLICT_GATE = "ana dal çakışması";

async function test(c: Ctx): Promise<Next> {
  // Testler her zaman güncel ana dalın üstünde koşar.
  if ((await syncBase(c)) === "conflict") {
    const base = `origin/${c.p.baseBranch}`;
    return backTo(c, "implement", CONFLICT_GATE, `${base} bu işle çakışıyor. \`git merge ${base}\` çalıştır, iki tarafın davranışını da koruyarak çakışmaları çöz ve birleştirmeyi commit et (rebase yapma).`);
  }
  gatePassed(c, CONFLICT_GATE); // paralel işler merge oldukça yeni çakışma çıkabilir; çözülmüş olan hak yakmaz
  await ensureEnv(c);
  const failures = (list: Array<{ name: string; code: number; out: string; files?: string[] }>) =>
    list.map((f) => `### ${f.name} (rc=${f.code}) ${f.files?.join(", ") ?? ""}\n${failureExcerpt(f.out, 5000)}`).join("\n\n");
  const full = await runChecks(c, c.p.checks.test, "test");
  writeRun(c, "test.md", full.summary);
  if (!full.ok) return testFailed(c, "test", failures(full.failed));
  if (!c.p.tests.targeted.length) return "review";
  const gate = gateOn(c.p, "targeted", {});
  if (!gate.on) { log(c.task.id, `hedefli testler atlandı (${gate.why})`); return "review"; }

  // Etkilenen testler: kabul testleri + bu işte değişen test dosyaları + analist/test yazarının saydığı mevcut testler.
  const dir = c.task.worktree!, acc = readAcceptance(c), spec = readSpec(c);
  const dev = P.extractJson<DeveloperMeta>(readRun(c, "developer.md")) ?? {};
  const changedFiles = (await T.changedSince(dir, await ws.mergeBase(dir, c.p.baseBranch))).filter((x) => x.status !== "D").map((x) => x.file);
  const named = await T.resolveRepoPaths(dir, c.p.workdir, [...(spec.affectedTests ?? []), ...(acc.affected ?? []), ...(dev.testsAdded ?? [])]);
  const files = [...new Set([...acc.files, ...changedFiles, ...named])].filter((f) => existsSync(path.join(dir, f)));
  const { results } = await runTargeted(c, files, "test");
  const lines = results.map((x) => `- ${x.name}: rc=${x.code} (${x.files.map((f) => path.posix.basename(f)).join(", ")})`);
  const uiUntested = !!(spec.touchesUi || dev.uiChanged) && !results.some((x) => x.ui);
  if (uiUntested) lines.push(c.p.tests.requireForUi ? "- ❌ arayüz değişti ama hiçbir arayüz testi seçilmedi" : "- ⚠️ arayüz değişti ama arayüz testi koşulmadı");
  writeRun(c, "test.md", `${full.summary}\n${lines.join("\n") || "- etkilenen hedefli test yok"}`);
  const failed = results.filter((x) => x.code !== 0);
  if (failed.length) return testFailed(c, "etkilenen testler", failures(failed));
  if (uiUntested && c.p.tests.requireForUi) {
    return backTo(c, "implement", "arayüz testi yok", `Arayüz değişti ama bu değişikliği doğrulayan tarayıcı testi yok. Değişen ekran için tarayıcı testi ekle (kurallar: ${c.p.tests.targeted.filter((x) => x.ui).map((x) => x.match.join(", ")).join("; ")}) ya da var olanı json "testsAdded" alanında belirt.`);
  }
  return "review";
}

async function review(c: Ctx): Promise<Next> {
  const dir = c.task.worktree!, { stat, diff } = await ws.diffAgainstBase(dir, c.p.baseBranch);
  const testLog = `${readRun(c, "test.md")}\n\nKabul testleri:\n${readRun(c, "acceptance.md") || "(test yazarı yok)"}`;
  const { agentId, verdict } = await runVerdict(c, { key: "review", role: "reviewer", timeoutMin: 30, prompt: P.reviewerPrompt(c.p, c.task, readRun(c, "spec.md"), stat, tail(diff, DIFF_MAX), testLog) });
  writeRun(c, "review.md", `${agentId}\n${P.verdictText(verdict)}`);
  if (verdict.verdict === "changes") return backTo(c, "implement", "kod review", P.verdictText(verdict));
  // PR son kapısı yalnız bu noktadan sonra gelen değişiklikleri (belgeler, düzeltmeler) baştan sona okur.
  writeRun(c, "reviewed-sha.txt", await ws.headSha(dir));
  return "security";
}

async function security(c: Ctx): Promise<Next> {
  const dir = c.task.worktree!, { diff } = await ws.diffAgainstBase(dir, c.p.baseBranch);
  const secrets = scanSecrets(diff);
  if (secrets.length) return backTo(c, "implement", "sır taraması", `Eklenen satırlarda olası sır bulundu, kaldır:\n${bullets(secrets)}`);
  const tools = await runChecks(c, c.p.checks.security, "güvenlik");
  const toolOut = tools.results.map((t) => `### ${t.name} rc=${t.code}\n${tail(t.out, 4000)}`).join("\n\n") || "(tanımlı tarama yok)";
  if (!tools.ok) return backTo(c, "implement", "güvenlik taraması", toolOut);
  const files = (await T.changedSince(dir, await ws.mergeBase(dir, c.p.baseBranch))).map((x) => x.file);
  const gate = gateOn(c.p, "security", readSpec(c), files);
  if (!gate.on) {
    log(c.task.id, `güvenlik ajanı atlandı (${gate.why}); sır taraması ve araçlar geçti`);
    writeRun(c, "security.md", `${tools.summary}\n- sır taraması: temiz\n- güvenlik ajanı atlandı: ${gate.why}`);
    return "docs";
  }
  log(c.task.id, `güvenlik ajanı: ${gate.why}`);
  const { agentId, verdict } = await runVerdict(c, { key: "security", role: "security", timeoutMin: 30, prompt: P.securityPrompt(c.p, c.task, readRun(c, "spec.md"), tail(diff, DIFF_MAX), toolOut) });
  writeRun(c, "security.md", `${agentId}\n${tools.summary}\n${P.verdictText(verdict)}`);
  return verdict.verdict === "changes" ? backTo(c, "implement", "güvenlik review", P.verdictText(verdict)) : "docs";
}

async function docs(c: Ctx): Promise<Next> {
  const r = await runAgent(c, { key: "docs", role: "docs", canWrite: true, timeoutMin: 45, prompt: P.docsPrompt(c.p, c.task, readRun(c, "spec.md"), readRun(c, "developer.md"), readRun(c, "review.md"), readRun(c, "test.md")) });
  await ws.commitAll(c.task.worktree!, `docs: belge güncellemesi (#${c.task.issue_number})`);
  writeRun(c, "docs.md", r.text);
  return "pr";
}

async function pr(c: Ctx): Promise<Next> {
  await ws.pushBranch(c.task.worktree!, c.task.branch!);
  if (c.task.pr_number) { log(c.task.id, `PR #${c.task.pr_number} güncellendi`); return "prReview"; }
  const meta = readSpec(c), file = (f: string) => readRun(c, f) || "-", auto = readRun(c, "auto-decisions.md");
  const body = [
    `Closes #${c.task.issue_number}`, "",
    `**Özet:** ${meta.summary ?? c.task.title}`, `**Risk:** ${meta.risk ?? "?"}${meta.needsMigration ? " · ⚠️ migration içerir" : ""}`,
    `**Geliştiren:** ${c.task.implementer} · **Tur:** ${c.task.attempt + 1}`, "",
    "### Testler", file("test.md"), "",
    "### Kabul testleri", file("acceptance.md"), "",
    ...(auto ? ["### 🤖 Otomatik verilen kararlar (gözden geçirin)", auto, ""] : []),
    "### Kod review", file("review.md"), "",
    "### Güvenlik", file("security.md"), "",
    "<details><summary>Spesifikasyon</summary>\n", stripJson(readRun(c, "spec.md")), "</details>", "",
    "🏭 AI Factory tarafından açıldı.",
  ].join("\n");
  const found = await gh.findOpenPr(c.p.repo, c.task.branch!)
    ?? await gh.createPr(c.p.repo, c.p.baseBranch, c.task.branch!, `${c.task.title} (#${c.task.issue_number})`, body);
  patch(c, { pr_number: found.number, pr_url: found.url });
  log(c.task.id, `PR açıldı: ${found.url}`);
  return "prReview";
}

async function prReview(c: Ctx): Promise<Next> {
  const gate = gateOn(c.p, "prReview", {});
  if (!gate.on) {
    log(c.task.id, `PR son kapısı atlandı (${gate.why}): merge'e geçiliyor.`);
    return "merge";
  }
  const dir = c.task.worktree!, prNumber = c.task.pr_number!;
  const ci = await gh.prChecks(c.p.repo, prNumber);
  const { stat, diff } = await ws.diffAgainstBase(dir, c.p.baseBranch);
  const reviewed = readRun(c, "reviewed-sha.txt").trim();
  const onlyLate = !!reviewed && await ws.isAncestor(dir, reviewed, "HEAD"); // review kaydı yoksa (eski iş) tüm fark okunur
  const lateDiff = onlyLate ? await ws.git(dir, ["diff", `${reviewed}..HEAD`], { maxBuffer: 3_000_000 }) : diff;
  const { agentId, verdict } = await runVerdict(c, {
    key: "prReview", role: "pr-reviewer", timeoutMin: 15,
    prompt: P.prReviewerPrompt(c.p, c.task, readRun(c, "spec.md"), stat, tail(lateDiff, DIFF_MAX), onlyLate,
      `${readRun(c, "review.md")}\n\nGüvenlik: ${readRun(c, "security.md") || "-"}`, `${readRun(c, "test.md")}\nCI durumu: ${ci}`),
  });
  await gh.prReview(c.p.repo, prNumber, verdict.verdict, `🏭 **AI Factory PR review** (${agentId})\n\n${P.verdictText(verdict)}`)
    .catch((e: Error) => log(c.task.id, `PR'a review yazılamadı: ${e.message}`, "error"));
  return verdict.verdict === "changes" ? backTo(c, "implement", "PR review", P.verdictText(verdict)) : "merge";
}

/** CI bitene kadar bekler (en fazla 30 dk). */
async function waitForCi(c: Ctx) {
  for (let i = 0; i < 60; i++) {
    const s = await gh.prChecks(c.p.repo, c.task.pr_number!);
    if (s !== "pending") return s;
    if (i === 0) log(c.task.id, "CI bekleniyor…");
    await sleep(30_000, c.signal);
  }
  throw new BlockError("CI 30 dakikada bitmedi.");
}

async function merge(c: Ctx): Promise<Next> {
  const { repo } = c.p, n = c.task.pr_number!;
  let info = await gh.prInfo(repo, n);
  if (!info.merged) { // factory merge'den hemen sonra kapandıysa ikinci kez denenmez
    if ((await waitForCi(c)) === "fail") return backTo(c, "implement", "CI", failureExcerpt(await gh.prChecksText(repo, n), 4000));
    const error = await gh.mergePr(repo, n).then(() => null, (e: Error) => e);
    info = await gh.prInfo(repo, n);
    if (error && !info.merged) {
      // Bu sırada ana dal ilerleyip çakıştıysa iş takılmaz: birleştirilir ve yeniden doğrulanır.
      if (info.conflicting && (await syncBase(c)) !== "current") return "test";
      throw error;
    }
  }
  patch(c, { merge_sha: info.sha });
  log(c.task.id, `PR merge edildi${info.sha ? `: ${info.sha.slice(0, 8)}` : ""}`);
  return "done";
}

export const stages: Record<Exclude<Stage, "queued" | "done" | "decision">, (c: Ctx) => Promise<Next>> = {
  analyze, testWrite, implement, test, review, security, docs, pr, prReview, merge,
};
