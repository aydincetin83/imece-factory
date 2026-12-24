import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// Testler geçici bir factory evinde çalışır; ~/.ai-factory'ye dokunmaz.
process.env.AI_FACTORY_HOME = mkdtempSync(path.join(os.tmpdir(), "aif-"));

const { extractJson } = await import("../src/server/pipeline/prompts.ts");
const { slug } = await import("../src/server/workspace.ts");
const { withLocks } = await import("../src/server/locks.ts");
const { effectiveProject, projectSchema, DEFAULT_STAGES } = await import("../src/server/config.ts");
const { redact, registerSecret } = await import("../src/server/events.ts");

test("extractJson son json bloğunu okur, bozuk bloğu atlar", () => {
  const t = "metin\n```json\n{\"a\":1}\n```\nara\n```json\n{\"verdict\":\"changes\"}\n```";
  assert.deepEqual(extractJson(t), { verdict: "changes" });
  assert.deepEqual(extractJson("```json\n{\"ok\":true}\n```\n```json\n{bozuk\n```"), { ok: true });
  assert.equal(extractJson("json yok"), null);
});

test("slug Türkçe karakterleri sadeleştirir ve kısaltır", () => {
  assert.equal(slug("Dar ekranda Çizelge taşıyor!"), "dar-ekranda-cizelge-tasiyor");
  assert.ok(slug("x".repeat(100)).length <= 40);
  assert.equal(slug("???"), "is");
});

test("withLocks aynı kaynağı sıraya sokar, farklı kaynakları paralel bırakır", async () => {
  const order: string[] = [];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await Promise.all([
    withLocks(["db"], async () => { order.push("a+"); await wait(30); order.push("a-"); }),
    withLocks(["db"], async () => { order.push("b+"); await wait(5); order.push("b-"); }),
    withLocks(["port"], async () => { order.push("c+"); order.push("c-"); }),
  ]);
  assert.ok(order.indexOf("a-") < order.indexOf("b+"), `db kilidi sıralamadı: ${order}`);
  assert.ok(order.indexOf("c+") < order.indexOf("a-"), `farklı kilit beklememeli: ${order}`);
});

test("proje şeması varsayılanları doldurur; ekran ayarları dosyanın üstüne yazılır", () => {
  const file = projectSchema.parse({ name: "X", repo: "a/b" });
  assert.deepEqual(file.checks, { test: [], security: [] });
  assert.equal(file.deploy.requireApproval, true);
  const eff = effectiveProject(file, { stages: { review: "same" }, concurrency: 3, deployRequireApproval: false });
  assert.equal(eff.stagesResolved.review, "same");
  assert.equal(eff.stagesResolved.prReview, DEFAULT_STAGES.prReview);
  assert.equal(eff.concurrency, 3);
  assert.equal(eff.deploy.requireApproval, false);
  assert.throws(() => projectSchema.parse({ name: "X", repo: "geçersiz depo" }));
});

test("kayıtlı sırlar loglarda maskelenir", () => {
  registerSecret("çokgizliparola123");
  assert.equal(redact("url=postgres://u:çokgizliparola123@h"), "url=postgres://u:•••@h");
});

test("review ajanı: karşı model farklı türden ajanı seçer, aynı model yazanı; ikinci ajan yoksa uyarır", async () => {
  const { loadAgents, resolveStageAgent } = await import("../src/server/agents/registry.ts");
  const base = { port: 1, pollSeconds: 60, autopilot: false, projects: [] };
  const ag = (kind: "claude-code" | "gemini-cli", enabled = true) => ({ kind, command: "true", extraArgs: [], enabled });
  await loadAgents({ ...base, agents: { opus: ag("claude-code"), sonnet: ag("claude-code"), gem: ag("gemini-cli") } });
  assert.equal(resolveStageAgent("cross", "opus").id, "gem");
  assert.equal(resolveStageAgent("cross", "gem").id, "opus");
  assert.equal(resolveStageAgent("same", "opus").id, "opus");
  assert.equal(resolveStageAgent("sonnet", "opus").id, "sonnet");
  await loadAgents({ ...base, agents: { opus: ag("claude-code"), gem: ag("gemini-cli", false) } });
  const r = resolveStageAgent("cross", "opus");
  assert.equal(r.id, "opus");
  assert.ok(r.note);
});

test("canlı koruması: canlıdaki commit yayınlanacak commit'te yoksa yayın durur (push edilmemiş yayın)", async () => {
  const { execFileSync } = await import("node:child_process");
  const { liveGuard } = await import("../src/server/pipeline/release.ts");
  const repo = mkdtempSync(path.join(os.tmpdir(), "aif-git-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.email", "t@example.test"); git("config", "user.name", "t");
  const commit = (m: string) => { git("commit", "-q", "--allow-empty", "-m", m); return git("rev-parse", "HEAD"); };
  const base = commit("ortak");
  const localOnly = commit("YEREL-1 (yerelde kaldı, canlıya bundan çıkıldı)");
  git("checkout", "-q", "-b", "pr", base);
  const merged = commit("ORTAK-2 (origin'den)");
  const p = (live: string) => ({ repoPath: repo, p: { baseBranch: "main", deploy: { currentRef: `echo /opt/releases/${live.slice(0, 7)}-20261220151947` } } }) as never;

  const bad = await liveGuard(p(localOnly), merged);
  assert.equal(bad.ok, false);
  assert.match(bad.msg, /DÜŞÜRÜR/);
  assert.match(bad.msg, /YEREL-1/);

  const good = await liveGuard(p(base), merged);
  assert.equal(good.ok, true, good.msg);

  assert.equal(good.included, undefined);

  const unknown = await liveGuard(p("abcdef1234567"), merged);
  assert.equal(unknown.ok, false);

  // Sonraki işin yayını öncekini de götürür: eski commit "zaten canlıda" sayılır, aynı commit de.
  git("checkout", "-q", "pr");
  const newer = commit("sonraki iş");
  for (const live of [newer, merged]) {
    const inc = await liveGuard(p(live), merged);
    assert.equal(inc.ok, true, inc.msg);
    assert.equal(inc.included, true);
    assert.match(inc.msg, /zaten canlıda/);
  }
});

test("yeniden üretilemeyen hata: yalnız bug işinde ve beyan ya da son denemede kullanıcıya sorulur", async () => {
  const { askRepro, isBug } = await import("../src/server/pipeline/gates.ts");
  const o = { bug: true, proven: false, declared: false, lastAttempt: false };
  assert.equal(askRepro(o), false, "ilk denemelerde geri bildirimle döner");
  assert.equal(askRepro({ ...o, declared: true }), true);
  assert.equal(askRepro({ ...o, lastAttempt: true }), true);
  assert.equal(askRepro({ ...o, declared: true, proven: true }), false, "kırmızı kanıtı varsa beyan sayılmaz");
  assert.equal(askRepro({ bug: false, proven: false, declared: true, lastAttempt: true }), false, "özellikte kırmızı kanıtı zorunlu");
  assert.equal(isBug('["bug","factory","P2"]'), true);
  assert.equal(isBug('["factory","feat"]'), false);
  assert.equal(isBug(""), false);
});

test("yeniden üretilemeyen hata: kararın dosyaları ve istemler", async () => {
  const fs = await import("node:fs");
  const { resolveRepro } = await import("../src/server/pipeline/approvals.ts");
  const { developerPrompt, testWriterPrompt } = await import("../src/server/pipeline/prompts.ts");
  const dir = mkdtempSync(path.join(os.tmpdir(), "aif-repro-"));
  const read = (f: string) => fs.readFileSync(path.join(dir, f), "utf8");
  fs.writeFileSync(path.join(dir, "repro.json"), JSON.stringify({ files: ["t/a.test.ts"], sha: "abc", unproven: "yalnız canlıda" }));
  fs.writeFileSync(path.join(dir, "acceptance.md"), "özet");

  resolveRepro(dir, "next start ile dene");
  assert.match(read("testwrite-feedback.md"), /next start ile dene/);
  assert.equal(fs.existsSync(path.join(dir, "acceptance.json")), false, "ek bilgi kilitlemez");

  resolveRepro(dir, null);
  const acc = JSON.parse(read("acceptance.json"));
  assert.deepEqual(acc.files, ["t/a.test.ts"]);
  assert.equal(acc.unproven, "yalnız canlıda");
  assert.match(read("acceptance.md"), /Kırmızı kanıtı yok[\s\S]*özet/);
  assert.equal(fs.existsSync(path.join(dir, "testwrite-feedback.md")), false);

  const p = projectSchema.parse({ name: "x", repo: "o/r" });
  const t = { issue_number: 1, title: "t", body: "b", labels: "[]" } as never;
  assert.match(developerPrompt(p, t, "s", "", acc.files, acc.unproven), /yeniden üretilemedi \(yalnız canlıda\)/);
  assert.doesNotMatch(developerPrompt(p, t, "s", "", acc.files), /yeniden üretilemedi/);
  assert.match(testWriterPrompt(p, t, "s", "", []), /"notReproducible"/);
});

test("test yolu kalıpları: ** dizinleri, * tek dizini eşler", async () => {
  const { globToRegex, matchesAny } = await import("../src/server/pipeline/tests.ts");
  const paths = ["app/packages/*/test/**", "app/packages/web/test/browser/**"];
  assert.ok(matchesAny("app/packages/web/test/browser/list-view.spec.ts", paths));
  assert.ok(matchesAny("app/packages/api/test/orders.test.ts", paths));
  assert.ok(!matchesAny("app/packages/web/src/app/main.css", paths));
  assert.ok(!matchesAny("app/packages/web/src/test.ts", paths));
  assert.ok(globToRegex("**/*.test.*").test("a/b/c.test.ts"));
  assert.ok(globToRegex("**/*.test.*").test("c.test.ts"));
  assert.ok(!globToRegex("test/*.ts").test("test/a/b.ts"));
});

test("hedefli testler: dosyalar kurala dağılır, komut çalışma dizinine göre yazılır", async () => {
  const { groupTargeted, targetedCheck } = await import("../src/server/pipeline/tests.ts");
  const p = projectSchema.parse({
    name: "x", repo: "o/r", workdir: "app",
    tests: { targeted: [
      { name: "birim", match: ["app/packages/web/test/*.test.ts"], cwd: "app/packages/web", run: "node --test {{files}}", use: ["red"] },
      { name: "tarayıcı", match: ["app/packages/web/test/browser/*.spec.ts"], run: "npm run test:e2e -- {{names}}", ui: true, ports: [3000] },
    ] },
  });
  const files = ["app/packages/web/test/a.test.ts", "app/packages/web/test/browser/b.spec.ts", "app/packages/web/test/browser/b.spec.ts", "docs/x.md"];
  const red = groupTargeted(p.tests.targeted, files, "red");
  assert.deepEqual(red.groups.map((g) => [g.rule.name, g.files]), [["birim", ["app/packages/web/test/a.test.ts"]], ["tarayıcı", ["app/packages/web/test/browser/b.spec.ts"]]]);
  assert.deepEqual(red.uncovered, ["docs/x.md"]);
  const tst = groupTargeted(p.tests.targeted, files, "test");
  assert.deepEqual(tst.groups.map((g) => g.rule.name), ["tarayıcı"], "birim kuralı yalnız kırmızı kanıtında");
  assert.equal(targetedCheck(red.groups[0].rule, red.groups[0].files, p.workdir).run, "node --test 'test/a.test.ts'");
  const ch = targetedCheck(tst.groups[0].rule, tst.groups[0].files, p.workdir);
  assert.equal(ch.run, "npm run test:e2e -- 'b.spec.ts'");
  assert.equal(ch.cwd, "app");
  assert.equal(p.tests.targeted[1].use.join(), "red,test");
});

test("kilitli testler: değişen dosyalar bulunur, geri yükleme eski hâli getirir ve yeni dosyayı siler", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, existsSync, readFileSync, mkdirSync } = await import("node:fs");
  const { changedSince, restoreFiles, resolveRepoPaths } = await import("../src/server/pipeline/tests.ts");
  const repo = mkdtempSync(path.join(os.tmpdir(), "aif-lock-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.email", "t@example.test"); git("config", "user.name", "t");
  mkdirSync(path.join(repo, "app/test"), { recursive: true });
  writeFileSync(path.join(repo, "app/test/kabul.test.ts"), "assert(kirmizi)\n");
  git("add", "-A"); git("commit", "-q", "-m", "kabul testleri");
  const locked = git("rev-parse", "HEAD");
  // Geliştirici kilitli testi gevşetir ve bir test dosyası ekler.
  writeFileSync(path.join(repo, "app/test/kabul.test.ts"), "assert(true)\n");
  writeFileSync(path.join(repo, "app/test/yeni.test.ts"), "x\n");
  git("add", "-A"); git("commit", "-q", "-m", "gevşetme");
  const ch = await changedSince(repo, locked);
  assert.deepEqual(ch.map((x) => `${x.status} ${x.file}`).sort(), ["A app/test/yeni.test.ts", "M app/test/kabul.test.ts"]);
  await restoreFiles(repo, locked, ["app/test/kabul.test.ts", "app/test/yeni.test.ts"], "geri yükle");
  assert.equal(readFileSync(path.join(repo, "app/test/kabul.test.ts"), "utf8"), "assert(kirmizi)\n");
  assert.equal(existsSync(path.join(repo, "app/test/yeni.test.ts")), false);
  assert.equal(git("status", "--porcelain"), "");
  // Ajanların yazdığı yollar: depo köküne göre, çalışma dizinine göre, yalnız ad, "dosya: test adı".
  assert.deepEqual(await resolveRepoPaths(repo, "app", ["test/kabul.test.ts", "kabul.test.ts: kırmızı", "app/test/kabul.test.ts", "yok.ts", 3]), ["app/test/kabul.test.ts"]);
});

test("otonom karar: kritik olmayan ve önerili sorular otomatik, kritikler insana", async () => {
  const A = await import("../src/server/pipeline/autonomy.ts");
  const cfg = projectSchema.parse({ name: "x", repo: "o/r", autonomy: { decisions: "auto", criticalTopics: ["bakiye"] } }).autonomy;
  const q = (o: object) => A.normalizeQuestion({ q: "Dar ekranda tablo mu kart mı?", options: ["kart", "kompakt satır"], recommend: "kompakt satır", why: "mevcut düzen korunur", ...o });
  assert.equal(A.assess(cfg, { risk: "low" }, [q({})], 0).auto, true);
  assert.equal(A.assess({ ...cfg, decisions: "ask" }, { risk: "low" }, [q({})], 0).auto, false, "kapalıyken hep sorar");
  assert.match(A.assess(cfg, { risk: "high" }, [q({})], 0).reasons.join(), /riski yüksek/);
  assert.match(A.assess(cfg, { needsMigration: true }, [q({})], 0).reasons.join(), /migration/);
  assert.match(A.assess(cfg, {}, [q({ critical: true, criticalWhy: "geri alınamaz" })], 0).reasons.join(), /kritik dedi/);
  assert.match(A.assess(cfg, {}, [q({ recommend: "" })], 0).reasons.join(), /önerilen seçenek yok/);
  assert.match(A.assess(cfg, {}, [q({ q: "Hesap bakiyesi listede gösterilsin mi?" })], 0).reasons.join(), /bakiye/, "projeye özel konu");
  assert.match(A.assess(cfg, {}, [q({ q: "Ödeme sayfasına yönlendirilsin mi?" })], 0).reasons.join(), /ödeme/, "yerleşik konu");
  assert.match(A.assess(cfg, {}, [q({})], 2).reasons.join(), /tur otomatik karar/, "tur sınırı");
  assert.equal(A.assess(cfg, {}, [A.normalizeQuestion("Düz metin soru?")], 0).auto, false, "eski biçim: önerisiz → sorar");
  // Kelime başı eşleşme: "para" → "parametre" kritik değil.
  assert.equal(A.mentions("URL parametresi eklensin mi", "para"), false);
  assert.equal(A.mentions("Para iadesi yapılsın mı", "para"), true);
  assert.equal(A.mentions("Kalıcı silme 30 gün sonra", "kalıcı sil"), true);
  assert.match(A.questionsText([q({})]), /→ Öneri: kompakt satır — mevcut düzen korunur/);
  assert.equal(A.autoAnswerText([q({})]), "1. kompakt satır (gerekçe: mevcut düzen korunur)");
});

test("geçici hata tanıma: ağ/TLS/oran sınırı evet, test ya da yetki hatası hayır", async () => {
  const { TRANSIENT } = await import("../src/server/pipeline/errors.ts");
  for (const m of ["tls: failed to verify certificate: x509", "API Error: 529 overloaded", "request failed: ECONNRESET", "rate limit exceeded"]) assert.ok(TRANSIENT.test(m), m);
  for (const m of ["Failed to authenticate: OAuth session expired", "Reviewer karar (json) döndürmedi.", "3 denemede geçemedi"]) assert.ok(!TRANSIENT.test(m), m);
});

test("test geri bildirimi: uzun çıktıda kırılan test bloğu kesilmez, çıktının sonu da eklenir", async () => {
  const { failureExcerpt } = await import("../src/server/proc.ts");
  const ok = (i: number) => `# Subtest: t${i}\nok ${i} - t${i}\n  ---\n  duration_ms: 0.5\n  type: 'test'\n  ...`;
  const fail = "not ok 99 - GORSEL-1 çıktı\n  ---\n  error: \"ENOENT: no such file or directory, open 'public/img/x-en.png'\"\n  ...";
  const out = [...Array.from({ length: 98 }, (_, i) => ok(i + 1)), fail, ...Array.from({ length: 100 }, (_, i) => ok(i + 100)), "# tests 199\n# fail 1"].join("\n");
  const ex = failureExcerpt(out, 5000);
  assert.ok(ex.length <= 5200);
  assert.match(ex, /not ok 99 - GORSEL-1/);
  assert.match(ex, /ENOENT: .*x-en\.png/);
  assert.match(ex, /# fail 1/);
  assert.doesNotMatch(ex.split("Çıktının sonu:")[0], /^ok \d+/m);
  assert.match(failureExcerpt("src/a.ts(3,1): error TS2304: Cannot find name 'x'.\n" + "x".repeat(9000), 2000), /error TS2304/);
  assert.equal(failureExcerpt("kısa çıktı", 100), "kısa çıktı");
});

test("PR son kapısı: kapatılabilir; istem kodu yeniden incelemez, yalnız review sonrası farkı okur", async () => {
  const { OPTIONAL_STAGES } = await import("../src/server/config.ts");
  const { prReviewerPrompt } = await import("../src/server/pipeline/prompts.ts");
  assert.ok(OPTIONAL_STAGES.includes("prReview") && OPTIONAL_STAGES.includes("testWrite"));
  assert.ok(!OPTIONAL_STAGES.includes("review"));
  const p = effectiveProject(projectSchema.parse({ name: "x", repo: "o/x", stages: { prReview: "off" } }), {});
  assert.equal(p.stagesResolved.prReview, "off");
  const task = { id: 1, issue_number: 9, title: "t", body: "" } as never;
  const late = prReviewerPrompt(p, task, "spec", " docs/a.md | 2 +", "+belge satırı", true, "✅ Onay", "CI: pass");
  assert.match(late, /TEKRARLAMA/);
  assert.match(late, /<review-sonrasi-fark>\n\+belge satırı/);
  assert.match(late, /<onceki-review>\n✅ Onay/);
  assert.match(prReviewerPrompt(p, task, "spec", "", "+tüm fark", false, "", ""), /<pr-farki>/);
});

test("profil kapıları: lite hepsini kapatır, strict açar; standard riske ve hassas dosyaya bakar; off her zaman kapatır", async () => {
  const { gateOn } = await import("../src/server/pipeline/gates.ts");
  const mk = (profile: string, stages: Record<string, string> = {}) => effectiveProject(projectSchema.parse({ name: "x", repo: "o/x", profile, stages }), {});
  const lite = mk("lite"), std = mk("standard"), strict = mk("strict");
  for (const g of ["testWrite", "security", "prReview", "targeted"] as const) {
    assert.equal(gateOn(lite, g, { risk: "high" }, ["src/auth/x.ts"]).on, false, g);
    assert.equal(gateOn(strict, g, { risk: "low" }).on, true, g);
  }
  assert.equal(gateOn(std, "testWrite", { risk: "low" }).on, false);
  assert.equal(gateOn(std, "testWrite", { risk: "medium" }).on, true);
  assert.equal(gateOn(std, "security", { risk: "medium" }, ["apps/web/src/components/List.tsx", "docs/a.md"]).on, false);
  assert.equal(gateOn(std, "security", { risk: "low" }, ["apps/api/src/routes/users.ts"]).on, true);
  assert.equal(gateOn(std, "security", { risk: "low" }, ["db/migrations/0042_x.sql"]).on, true);
  assert.equal(gateOn(std, "security", { needsMigration: true }).on, true);
  assert.equal(gateOn(std, "prReview", {}).on, true);
  assert.equal(gateOn(mk("strict", { security: "off" }), "security", { risk: "high" }).on, false);
  assert.equal(effectiveProject(projectSchema.parse({ name: "x", repo: "o/x" }), { profile: "lite" }).profile, "lite");
  assert.equal(projectSchema.parse({ name: "x", repo: "o/x" }).profile, "standard");
});

test("hesap hataları: limit ve oturum tanınır, sıfırlanma saati okunur; kod hatası hesap hatası sayılmaz", async () => {
  const { ACCOUNT, parseResetTime } = await import("../src/server/pipeline/errors.ts");
  assert.ok(ACCOUNT.test("You've hit your 5-hour limit · resets 2:10am (Europe/Istanbul)"));
  assert.ok(ACCOUNT.test("Failed to authenticate: OAuth session expired and could not be refreshed"));
  assert.ok(!ACCOUNT.test("test failed: expected 3 to equal 4"));
  const from = new Date(2026, 11, 21, 23, 0);
  const at = parseResetTime("resets 2:10am", from)!;
  assert.deepEqual([at.getDate(), at.getHours(), at.getMinutes()], [22, 2, 10]);
  const pm = parseResetTime("limit resets at 11:30pm", from)!;
  assert.deepEqual([pm.getDate(), pm.getHours(), pm.getMinutes()], [21, 23, 30]);
  assert.equal(parseResetTime("limit doldu", from), null);
});

test("claude ajanı: open modda Bash açık, yasak listesi korunur; reddedilen komutlar toplanır", async () => {
  const { writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const { claudeAdapter } = await import("../src/server/agents/claude.ts");
  const dir = mkdtempSync(path.join(os.tmpdir(), "aif-claude-"));
  const argsFile = path.join(dir, "args.txt");
  const fake = path.join(dir, "claude");
  const lines = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run test:web" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Claude requested permissions to use Bash, but you haven't granted it yet." }] } },
    { type: "result", result: "çalıştıramadım", total_cost_usd: 0.01, is_error: false },
  ];
  const events = path.join(dir, "events.jsonl");
  writeFileSync(events, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  writeFileSync(fake, `#!/bin/sh\necho "$@" > ${JSON.stringify(argsFile)}\ncat > /dev/null\ncat ${JSON.stringify(events)}\n`);
  chmodSync(fake, 0o755);
  const a = claudeAdapter({ id: "c", kind: "claude-code", command: fake, extraArgs: [], enabled: true });
  const base = { role: "developer" as const, prompt: "x", cwd: dir, env: {}, canWrite: true, bashAllow: ["npm test"], timeoutMs: 10_000, signal: new AbortController().signal, onEvent: () => {} };
  const r = await a.run({ ...base, bashMode: "open" });
  assert.deepEqual(r.permissionDenials, ["Bash npm run test:web"]);
  const args = readFileSync(argsFile, "utf8");
  assert.match(args, /,Bash --disallowedTools /);
  assert.match(args, /--disallowedTools Bash\(git push:\*\)/);
  await a.run({ ...base, bashMode: "list" });
  const listArgs = readFileSync(argsFile, "utf8");
  assert.match(listArgs, /Bash\(npm test\)/);
  assert.doesNotMatch(listArgs, /,Bash --disallowedTools /);
});

test("sır taraması: arayüz metni sır sayılmaz, gerçek değer satırıyla bildirilir", async () => {
  const { scanSecrets } = await import("../src/server/pipeline/gates.ts");
  const diff = (...lines: string[]) => ["--- a/i18n/auth.ts", "+++ b/i18n/auth.ts", "@@ -1,2 +10,4 @@", " const a = 1;", ...lines].join("\n");
  assert.deepEqual(scanSecrets(diff('+  password: "Password", passwordAgain: "Password (again)",', '+  password: "Şifreniz…",')), []);
  assert.deepEqual(scanSecrets(diff("-eski satır", '+  password: "Password", api_key: "q8Zr41xTn0aa",')), ["i18n/auth.ts:11 — Parola ataması"]);
  assert.deepEqual(scanSecrets(diff("+x", `+const k = "ghp_${"a1".repeat(18)}";`)), ["i18n/auth.ts:12 — GitHub token"]);
  assert.deepEqual(scanSecrets(diff('-  password: "q8Zr41xTn0aa"')), [], "silinen satır sayılmaz");
});

test("ajan hatası sınıflandırma: limit saati okunamazsa saat başı denenir, oturum hatası insana kalır", async () => {
  const { agentError, AccountError, TransientError } = await import("../src/server/pipeline/errors.ts");
  const from = new Date(2026, 11, 22, 10, 0);
  const limit = agentError("m", "Claude usage limit reached", from) as InstanceType<typeof AccountError>;
  assert.equal(limit.resumeAt?.getHours(), 11);
  assert.equal((agentError("m", "Failed to authenticate: OAuth session expired", from) as InstanceType<typeof AccountError>).resumeAt, null);
  assert.ok(agentError("m", "zaman aşımı", from) instanceof TransientError);
  assert.ok(!(agentError("m", "çıkış kodu 1: bilinmeyen", from) instanceof TransientError));
});

test("süreçler: zaman aşımında torun süreçler de ölür; arka planda kalan süreç işi bekletmez", async () => {
  const { run, sh } = await import("../src/server/proc.ts");
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const settle = () => new Promise((r) => setTimeout(r, 200));

  const t = await run("/bin/bash", ["-c", "sleep 60 & echo $!; wait"], { timeoutMs: 300 });
  assert.equal(t.timedOut, true);
  await settle();
  assert.equal(alive(Number(t.stdout.trim())), false, "zaman aşımında torun süreç yaşıyor");

  const started = Date.now();
  const bg = await sh("sleep 60 & echo $!"); // çıktı kanalını tutan arka plan süreci ("next start &" gibi)
  assert.ok(Date.now() - started < 10_000, "arka plan süreci komutu bekletti");
  assert.equal(bg.code, 0);
  await settle();
  assert.equal(alive(Number(bg.stdout.trim())), false);

  assert.equal((await run("true", [], { input: "x".repeat(1_000_000) })).code, 0, "girdiyi okumayan süreç sunucuyu düşürmemeli");
  await assert.rejects(run("true", [], { signal: AbortSignal.abort() }), /iptal/);
});

test("karar sonrası güncelleme istemi: eski spesifikasyonu ve yalnız yeni cevapları taşır, depoyu baştan incelemez", async () => {
  const { specUpdatePrompt } = await import("../src/server/pipeline/prompts.ts");
  const p = effectiveProject(projectSchema.parse({ name: "x", repo: "o/x" }), {});
  const s = specUpdatePrompt(p, { id: 1, issue_number: 8, title: "t", body: "" } as never, "## Amaç\nA\n```json\n{\"needsDecision\":true}\n```", "Cevap:\n1. B");
  assert.match(s, /BAŞTAN İNCELEME/);
  assert.match(s, /<onceki-spesifikasyon>\n## Amaç\nA\n<\/onceki-spesifikasyon>/);
  assert.match(s, /<yeni-cevaplar>\nCevap:\n1\. B/);
});

test("yarıda kesilen birleştirme çakışma işaretleriyle commit edilmez; çözülmüş birleştirme commit edilir", async () => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, readFileSync } = await import("node:fs");
  const { commitAll } = await import("../src/server/workspace.ts");
  const repo = mkdtempSync(path.join(os.tmpdir(), "aif-merge-")), f = path.join(repo, "a.txt");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (s: string) => { writeFileSync(f, s); git("add", "-A"); git("commit", "-q", "-m", s.trim()); };
  git("init", "-q", "-b", "main"); git("config", "user.email", "t@example.test"); git("config", "user.name", "t");
  commit("taban\n"); git("checkout", "-q", "-b", "is"); commit("iş\n"); git("checkout", "-q", "main"); commit("main\n"); git("checkout", "-q", "is");
  assert.throws(() => git("merge", "main"));
  assert.equal(await commitAll(repo, "yarım"), false);
  assert.equal(readFileSync(f, "utf8"), "iş\n");
  assert.throws(() => git("merge", "main"));
  writeFileSync(f, "iş+main\n"); git("add", "-A");
  assert.equal(await commitAll(repo, "çözüldü"), true);
  assert.equal(git("merge-base", "main", "HEAD"), git("rev-parse", "main"));
});
