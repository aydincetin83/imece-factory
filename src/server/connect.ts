// Proje bağlama ve proje dosyası: factory.yaml'ı şablondan yazar, ekrandan yapılan değişiklikleri işler, projeyi config.yaml'a ekler/çıkarır.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { globalConfigPath, loadGlobal, loadProjectFile, projectSchema } from "./config.ts";

const templateFile = (name: string) => readFileSync(fileURLToPath(new URL(`../../templates/${name}`, import.meta.url)), "utf8");
const git = (dir: string, ...a: string[]) => {
  try { return execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim(); } catch { return ""; }
};

/** Verilen klasörün bağlı olduğu git deposunun kökü. */
export function repoRoot(input: string) {
  const dir = path.resolve(input.trim().replace(/^~(?=\/|$)/, os.homedir()));
  if (!existsSync(dir)) throw new Error(`Klasör bulunamadı: ${dir}`);
  const root = git(dir, "rev-parse", "--show-toplevel");
  if (!root) throw new Error(`Bu klasör bir git deposu değil: ${dir}`);
  return realpathSync.native(root);
}

export type Commands = { setup?: string; tests?: string[] };

/** factory.yaml yoksa şablondan yazar (varsa dokunmaz). Komut verilmezse şablondaki npm komutları kalır. */
export function initProject(root: string, cmd: Commands = {}) {
  const file = path.join(root, "factory.yaml");
  if (existsSync(file)) return { file, created: false };
  const repo = git(root, "remote", "get-url", "origin").match(/github\.com[:/](.+?)(\.git)?\/?$/)?.[1];
  if (!repo) throw new Error("Bu deponun GitHub adresi (origin) bulunamadı. Önce projeyi GitHub'a gönderin.");
  const doc = YAML.parseDocument(templateFile("factory.yaml"));
  doc.set("name", path.basename(root));
  doc.set("repo", repo);
  doc.set("baseBranch", git(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, "") || "main");
  const npm = existsSync(path.join(root, "package.json"));
  if (cmd.setup !== undefined) {
    const run = cmd.setup.trim();
    doc.set("setup", doc.createNode(run ? [{ name: "kurulum", run, ...(npm && { creates: "node_modules" }) }] : []));
  }
  if (cmd.tests) doc.setIn(["checks", "test"], doc.createNode(cmd.tests.map((t) => t.trim()).filter(Boolean).map((run) => ({ name: run, run }))));
  if (!npm) doc.setIn(["checks", "security"], doc.createNode([])); // şablondaki npm audit yalnız npm projesinde anlamlı
  writeFileSync(file, doc.toString({ lineWidth: 0, flowCollectionPadding: false }));
  return { file, created: true };
}

/** Projeyi config.yaml'a ekler; zaten bağlıysa var olan kimliği döner. Sunucu listeyi her seferinde okur, yeniden başlatma gerekmez. */
export function addProject(root: string, wanted?: string) {
  loadProjectFile(root); // bozuk tanım bağlanmaz
  const list = loadGlobal().projects;
  const same = list.find((p) => existsSync(p.path) && realpathSync.native(p.path) === root);
  if (same) return { id: same.id, added: false };
  const base = (wanted ?? path.basename(root)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "proje";
  let id = base;
  for (let n = 2; list.some((p) => p.id === id); n++) id = `${base}-${n}`;
  const doc = YAML.parseDocument(readFileSync(globalConfigPath, "utf8"));
  const seq = doc.get("projects");
  if (YAML.isSeq(seq)) { seq.flow = false; seq.add(doc.createNode({ id, path: root })); } else doc.set("projects", doc.createNode([{ id, path: root }]));
  writeFileSync(globalConfigPath, doc.toString());
  return { id, added: true };
}

const RULES = ".claude/skills/imece-is-ac/SKILL.md";
/** Skill okumayan araçların (Codex, Gemini…) baktığı dosyalar; yoksa oluşturulmaz. */
const AGENT_DOCS = ["AGENTS.md", "GEMINI.md"];

/** Projede çalışan LLM'ler işleri bağımlılıklarıyla açsın diye kuralları projeye skill olarak yazar. Var olan dosyayı ezmez. */
export function addIssueRules(root: string) {
  const { repo, issueLabel } = loadProjectFile(root);
  const file = path.join(root, RULES), files: string[] = [];
  if (!existsSync(file)) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, templateFile("issue-rules.md").replaceAll("__REPO__", repo).replaceAll("__LABEL__", issueLabel));
    files.push(RULES);
  }
  for (const name of AGENT_DOCS) {
    const doc = path.join(root, name);
    if (!existsSync(doc) || readFileSync(doc, "utf8").includes(RULES)) continue;
    appendFileSync(doc, `\n\n## Yeni iş açma\n\nYeni iş, görev ya da GitHub Issue açmadan önce \`${RULES}\` dosyasını oku ve kurallarına uy.\n`);
    files.push(name);
  }
  return files;
}

export function removeProject(id: string) {
  const doc = YAML.parseDocument(readFileSync(globalConfigPath, "utf8"));
  doc.set("projects", doc.createNode(loadGlobal().projects.filter((p) => p.id !== id)));
  writeFileSync(globalConfigPath, doc.toString());
}

/** Ekrandan düzenlenebilen factory.yaml alanları. */
const EDITABLE = [
  "name", "baseBranch", "issueLabel", "workdir", "context", "invariants", "docsInstructions", "services", "env", "setup",
  "checks.test", "checks.security", "tests.paths", "tests.targeted", "tests.requireForUi", "autonomy.criticalTopics",
  "agentTools.bash", "agentTools.developerBash", "deploy.enabled", "deploy.run", "deploy.health", "deploy.rollback",
  "deploy.currentRef", "deploy.appPaths", "deploy.ignore", "deploy.timeoutMin",
].map((k) => k.split("."));

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const getIn = (o: unknown, keys: string[]) => keys.reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);
const DEFAULTS: Obj = { timeoutMin: 30, optional: false, ui: false };
const empty = (v: unknown) => v === undefined || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);
/** Listelerdeki boş satırları ve komutlardaki varsayılan alanları atar; dosya okunur kalır. */
function tidy(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => (typeof x === "string" ? x.trim() : !isObj(x) || String(x.run ?? "").trim())).map((x) => (isObj(x) ? tidyItem({ ...x, name: String(x.name ?? "").trim() || x.run }) : typeof x === "string" ? x.trim() : x));
  return v;
}
const tidyItem = (o: Obj) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !empty(v) && DEFAULTS[k] !== v));

/** Ekrandaki değerleri factory.yaml'a işler: yalnız değişen alanlar yazılır, yorumlar korunur, geçersiz tanım kaydedilmez. */
export function saveProjectFile(root: string, input: unknown) {
  const file = path.join(root, "factory.yaml");
  const before = loadProjectFile(root);
  const doc = YAML.parseDocument(readFileSync(file, "utf8"));
  const changes = new Map<string[], unknown>();
  for (const keys of EDITABLE) {
    let v = getIn(input, keys);
    if (v === undefined) continue;
    v = keys[0] === "services" && isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, s]) => [k, isObj(s) ? tidyItem(s) : s])) : tidy(v);
    if (keys.length > 1 && !YAML.isMap(doc.get(keys[0]))) doc.set(keys[0], doc.createNode({}));
    changes.set(keys, v);
    doc.setIn(keys, doc.createNode(v));
  }
  const after = projectSchema.parse(doc.toJS());
  if (after.deploy.enabled && !after.deploy.run.trim()) throw new Error("Canlıya çıkış açık ama yayın komutu boş.");
  const out = YAML.parseDocument(readFileSync(file, "utf8"));
  let changed = false;
  for (const [keys, v] of changes) {
    if (isDeepStrictEqual(getIn(before, keys), getIn(after, keys))) continue;
    if (keys.length > 1 && !YAML.isMap(out.get(keys[0]))) out.set(keys[0], out.createNode({}));
    out.setIn(keys, out.createNode(v));
    changed = true;
  }
  if (changed) writeFileSync(file, out.toString({ lineWidth: 0, flowCollectionPadding: false }));
  return { changed };
}
