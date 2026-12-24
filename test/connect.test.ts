// Proje bağlama: ekrandan ve CLI'dan aynı kod çalışır.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.AI_FACTORY_HOME = mkdtempSync(path.join(os.tmpdir(), "aif-"));
const { addIssueRules, addProject, initProject, removeProject, repoRoot, saveProjectFile } = await import("../src/server/connect.ts");
const { loadGlobal, loadProjectFile } = await import("../src/server/config.ts");

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "aif-con-")));
const repo = (name: string, origin?: string) => {
  const dir = path.join(tmp, name);
  mkdirSync(path.join(dir, "alt"), { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  if (origin) execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
  return dir;
};

test("yeni proje: factory.yaml verilen komutlarla yazılır ve proje bağlanır; ikinci ekleme çoğaltmaz", () => {
  const dir = repo("Uygulamam", "git@github.com:o/r.git");
  const root = repoRoot(path.join(dir, "alt"));
  assert.equal(root, dir, "alt klasörden kök bulunur");
  assert.equal(initProject(root, { setup: "make kur", tests: ["make test", " ", 'echo "a: b"'] }).created, true);
  const p = loadProjectFile(root);
  assert.deepEqual([p.name, p.repo, p.baseBranch], ["Uygulamam", "o/r", "main"]);
  assert.deepEqual(p.setup.map((s) => [s.run, s.creates]), [["make kur", undefined]]);
  assert.deepEqual(p.checks.test.map((c) => c.run), ["make test", 'echo "a: b"']);
  assert.deepEqual(p.checks.security, [], "npm projesi değilse npm audit yok");
  assert.deepEqual(addProject(root), { id: "uygulamam", added: true });
  assert.deepEqual(addProject(root), { id: "uygulamam", added: false });
  assert.deepEqual(loadGlobal().projects, [{ id: "uygulamam", path: root }]);
  assert.ok(loadGlobal().agents.claude, "diğer ayarlar korunur");
});

test("var olan factory.yaml değişmez; aynı adlı başka klasör ayrı kimlik alır", () => {
  const dir = repo("ic/uygulamam");
  const text = "name: Hazır\nrepo: o/x\n";
  writeFileSync(path.join(dir, "factory.yaml"), text);
  assert.equal(initProject(dir, { tests: ["x"] }).created, false);
  assert.equal(readFileSync(path.join(dir, "factory.yaml"), "utf8"), text);
  assert.equal(addProject(dir).id, "uygulamam-2");
});

test("npm projesinde şablondaki varsayılanlar kalır", () => {
  const dir = repo("web", "https://github.com/o/web");
  writeFileSync(path.join(dir, "package.json"), "{}");
  initProject(dir);
  const p = loadProjectFile(dir);
  assert.equal(p.repo, "o/web");
  assert.equal(p.setup[0].creates, "node_modules");
  assert.equal(p.checks.security.length, 1);
});

test("hatalı klasör anlaşılır mesajla reddedilir, bozuk tanım bağlanmaz", () => {
  assert.throws(() => repoRoot(path.join(tmp, "yok")), /Klasör bulunamadı/);
  assert.throws(() => repoRoot(tmp), /git deposu değil/);
  assert.throws(() => initProject(repo("yerel")), /GitHub adresi/);
  const bad = repo("bozuk");
  writeFileSync(path.join(bad, "factory.yaml"), "name: x\n");
  assert.throws(() => addProject(bad));
  assert.ok(!loadGlobal().projects.some((p) => p.path === bad));
});

test("ekrandan kaydetme: yalnız değişen alan yazılır, yorumlar ve diğer alanlar korunur, geçersiz değer kaydedilmez", () => {
  const dir = repo("ayar", "https://github.com/o/ayar");
  initProject(dir);
  const file = path.join(dir, "factory.yaml"), read = () => readFileSync(file, "utf8"), first = read();
  assert.deepEqual(saveProjectFile(dir, loadProjectFile(dir)), { changed: false });
  assert.equal(read(), first, "değişiklik yoksa dosyaya dokunulmaz");

  const p = loadProjectFile(dir);
  p.checks.test = [{ name: "", run: "make test", locks: [], timeoutMin: 30, optional: false }, { name: "x", run: " ", locks: [], timeoutMin: 30, optional: false }];
  p.context = ["README.md", " ", "KURALLAR.md"];
  p.invariants = "- bir\n- iki: üç\n";
  p.services = { pg: { image: "postgres:16", port: 5432, env: { P: "{{secret.pg}}" }, ready: "" } };
  p.deploy = { ...p.deploy, enabled: true, run: "bash deploy.sh {{ref}}" };
  assert.equal(saveProjectFile(dir, { ...p, repo: "baska/depo" }).changed, true);
  const q = loadProjectFile(dir);
  assert.deepEqual(q.checks.test, [{ name: "make test", run: "make test", locks: [], timeoutMin: 30, optional: false }]);
  assert.deepEqual([q.context, q.invariants, q.services, q.deploy.run, q.repo], [["README.md", "KURALLAR.md"], p.invariants, { pg: { image: "postgres:16", port: 5432, env: { P: "{{secret.pg}}" } } }, "bash deploy.sh {{ref}}", "o/ayar"]);
  assert.match(read(), /# Asla bozulmaması gereken kurallar/);
  assert.doesNotMatch(read(), /timeoutMin: 30/, "varsayılanlar dosyayı kalabalıklaştırmaz");

  const good = read();
  assert.throws(() => saveProjectFile(dir, { ...q, deploy: { ...q.deploy, run: " " } }), /yayın komutu boş/);
  assert.throws(() => saveProjectFile(dir, { ...q, deploy: { ...q.deploy, timeoutMin: "çok" } }));
  assert.equal(read(), good);
});

test("eksik bölümlü elle yazılmış dosya da kaydedilir; proje çıkarılınca klasörü kalır", () => {
  const dir = path.join(tmp, "ic/uygulamam");
  saveProjectFile(dir, { deploy: { enabled: true, run: "x {{ref}}" }, tests: { requireForUi: true } });
  assert.deepEqual([loadProjectFile(dir).deploy.run, loadProjectFile(dir).tests.requireForUi], ["x {{ref}}", true]);
  removeProject("uygulamam-2");
  assert.ok(!loadGlobal().projects.some((p) => p.id === "uygulamam-2"));
  assert.equal(loadProjectFile(dir).repo, "o/x");
});

test("iş açma kuralları: skill projeye göre yazılır, var olan dosya ezilmez, AGENTS.md'ye bir kez not düşülür", async () => {
  const dir = repo("kurallar", "https://github.com/o/kurallar"), skill = path.join(dir, ".claude/skills/imece-is-ac/SKILL.md"), agents = path.join(dir, "AGENTS.md");
  initProject(dir);
  saveProjectFile(dir, { issueLabel: "fabrika" });
  writeFileSync(agents, "# Kurallar");
  assert.deepEqual(addIssueRules(dir), [".claude/skills/imece-is-ac/SKILL.md", "AGENTS.md"]);
  const text = readFileSync(skill, "utf8");
  assert.match(text, /^---\nname: imece-is-ac\ndescription: /);
  assert.match(text, /gh issue create -R o\/kurallar .*--label fabrika /);
  assert.doesNotMatch(text, /__[A-Z]+__/);
  assert.match(readFileSync(agents, "utf8"), /^# Kurallar\n[\s\S]*imece-is-ac\/SKILL\.md/);
  // Öğretilen satır, factory'nin okuduğu biçimle aynı olmalı.
  const { dependsOn } = await import("../src/server/deps.ts");
  assert.deepEqual(dependsOn(text), [51, 52]);

  writeFileSync(skill, "benim kurallarım");
  assert.deepEqual(addIssueRules(dir), []);
  assert.equal(readFileSync(skill, "utf8"), "benim kurallarım");
});
