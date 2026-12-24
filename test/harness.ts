// Uçtan uca test düzeneği: gerçek git (bare origin) + sahte `gh` ve `claude`. Ağa, GitHub'a ve ~/.ai-factory'ye dokunmaz.
// Her test dosyası kendi sürecinde, kendi geçici factory'siyle çalışır; dosyalar bu yüzden paralel koşabilir.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "aif-e2e-")));
export const at = (...p: string[]) => path.join(tmp, ...p);
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
mkdirSync(at("bin")); mkdirSync(at("home")); mkdirSync(at("state"));
process.env.AI_FACTORY_HOME = at("home");
process.env.PATH = `${at("bin")}:${process.env.PATH}`;
for (const who of ["AUTHOR", "COMMITTER"]) { process.env[`GIT_${who}_NAME`] = "t"; process.env[`GIT_${who}_EMAIL`] = "t@example.test"; }

const script = (name: string, body: string) => {
  writeFileSync(at("bin", name), `#!${process.execPath}\nconst fs=require("fs"),path=require("path"),{execFileSync}=require("child_process");\nconst S=${JSON.stringify(at("state"))};const args=process.argv.slice(2);\n${body}`);
  chmodSync(at("bin", name), 0o755);
};
writeFileSync(at("bin", "package.json"), '{"type":"commonjs"}');
// Sahte GitHub: PR'lar state/ altında, merge gerçek squash merge.
script("gh", `
const git=(...a)=>execFileSync("git",["-C",${JSON.stringify(at("gh-clone"))},...a],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
const f=(n)=>path.join(S,"pr-"+n+".json"), out=(x)=>console.log(typeof x==="string"?x:JSON.stringify(x));
const [a,b,n]=args, opt=(k)=>args[args.indexOf(k)+1];
const IF=path.join(S,"issues.json");
if(a==="issue"&&fs.existsSync(IF)){ const all=JSON.parse(fs.readFileSync(IF)), i=all.find(x=>x.number===Number(n)), save=()=>fs.writeFileSync(IF,JSON.stringify(all));
  if(process.env.GH_FAIL){ console.error("ağ yok"); process.exit(1); }
  if(b==="list") out(all.filter(x=>x.state==="OPEN"&&x.labels.some(l=>l.name===opt("--label"))));
  else if(b==="view") out(i); else if(b==="close"){ i.state="CLOSED"; save(); } else if(b==="edit"&&args.includes("--body")){ i.body=opt("--body"); save(); }
  process.exit(0); }
if(a!=="pr") process.exit(0);
if(b==="list") out(fs.readdirSync(S).filter(x=>x.startsWith("pr-")).map(x=>JSON.parse(fs.readFileSync(path.join(S,x)))).filter(p=>p.head===opt("--head")&&p.state==="OPEN").map(p=>({number:p.number,url:p.url})));
else if(b==="create"){ const num=fs.readdirSync(S).filter(x=>x.startsWith("pr-")).length+101, url="https://example.test/o/r/pull/"+num; fs.writeFileSync(f(num),JSON.stringify({number:num,url,head:opt("--head"),state:"OPEN",sha:null})); out(url); }
else if(b==="checks"){ console.error("no checks reported on the branch"); process.exit(1); }
else if(b==="view"){ const p=JSON.parse(fs.readFileSync(f(n))); let mergeable="MERGEABLE";
  if(p.state==="OPEN"){ git("fetch","-q","origin"); try{ git("merge-tree","--write-tree","origin/main","origin/"+p.head); }catch{ mergeable="CONFLICTING"; } }
  out({state:p.state,mergeable,mergeCommit:p.sha?{oid:p.sha}:null}); }
else if(b==="merge"){ const p=JSON.parse(fs.readFileSync(f(n))); git("fetch","-q","origin"); git("checkout","-q","-B","main","origin/main");
  try{ git("merge","--squash","origin/"+p.head); }catch(e){ git("reset","-q","--hard"); console.error("not mergeable"); process.exit(1); }
  git("commit","-q","--allow-empty","-m","squash "+n); git("push","-q","origin","main"); fs.writeFileSync(f(n),JSON.stringify({...p,state:"MERGED",sha:git("rev-parse","HEAD")})); }
`);
// Sahte ajan: rol ve çağrı sırasına göre senaryo dosyasını çalıştırır.
script("claude", `
if(args[0]==="auth"){ console.log('{"loggedIn":true}'); process.exit(0); }
const prompt=fs.readFileSync(0,"utf8"), role=/ROL: ([^.(]+)/.exec(prompt)[1].trim(), issue=/İş: #(\\d+)/.exec(prompt)[1];
const cf=path.join(S,"calls-"+issue+".json"), calls=fs.existsSync(cf)?JSON.parse(fs.readFileSync(cf)):[];
const n=calls.filter(c=>c.role===role).length+1; calls.push({role,prompt}); fs.writeFileSync(cf,JSON.stringify(calls));
const git=(...a)=>execFileSync("git",a,{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
const r=require(path.join(S,"scenario-"+issue+".js"))({role,n,prompt,git,fs}) ?? {};
const def={Analist:{risk:"low",summary:"s",needsDecision:false},"Kod reviewer":{verdict:"approve",summary:"ok",findings:[]},"PR son kapısı":{verdict:"approve",summary:"ok",findings:[]}}[role] ?? {summary:"ok"};
const text=r.text ?? "metin\\n\`\`\`json\\n"+JSON.stringify(r.json ?? def)+"\\n\`\`\`";
console.log(JSON.stringify({type:"result",result:r.error ?? text,is_error:!!r.error,total_cost_usd:0.1}));
`);

// Depo: origin (bare), kullanıcının klonu, sahte GitHub'ın klonu
execFileSync("git", ["init", "-q", "--bare", "-b", "main", at("origin.git")]);
execFileSync("git", ["clone", "-q", at("origin.git"), at("repo")], { stdio: "ignore" });
writeFileSync(at("repo", "factory.yaml"), `
name: x
repo: o/r
maxAttempts: 2
tests: { paths: ["test/**"], targeted: [{ name: kabul, match: ["test/*.sh"], run: "for f in {{files}}; do bash $f || exit 1; done" }] }
setup: [{ name: kur, run: "mkdir -p uretilen && touch uretilen/kurulum" }]
checks: { test: [{ name: kontrol, run: "bash check.sh" }] }
stages: { analyze: claude, testWrite: claude, implement: claude, review: claude, security: claude, docs: claude, prReview: claude }
`);
writeFileSync(at("repo", "check.sh"), "test ! -f broken\n");
writeFileSync(at("repo", "shared.txt"), "taban\n");
writeFileSync(at("repo", ".gitignore"), "uretilen/\n");
git(at("repo"), "add", "-A"); git(at("repo"), "commit", "-q", "-m", "taban"); git(at("repo"), "push", "-q", "origin", "HEAD:main");
execFileSync("git", ["clone", "-q", at("origin.git"), at("gh-clone")], { stdio: "ignore" });
writeFileSync(at("home", "config.yaml"), `agents:\n  claude: { kind: claude-code, command: ${at("bin", "claude")} }\nprojects:\n  - { id: x, path: ${at("repo")} }\n`);

export const { db, getTask, updateTask } = await import("../src/server/db.ts");
const { loadGlobal } = await import("../src/server/config.ts");
const { loadAgents } = await import("../src/server/agents/registry.ts");
export const { dispatch, enqueue, manualStart, setAutopilot, autopilotOn } = await import("../src/server/pipeline/queue.ts");
export const { isRunning, recoverOnBoot, runningCount, stopTask } = await import("../src/server/pipeline/engine.ts");
export const { resolveApproval } = await import("../src/server/pipeline/approvals.ts");
export const { syncIssues, syncState, upsertIssue } = await import("../src/server/scheduler.ts");
await loadAgents(loadGlobal());

let issue = 0;
/** scenario: ({role, n, prompt, git, fs}) => {json|text|error} gövdesi; worktree içinde çalışır. */
export function newTask(scenario: string, labels = ["factory"]) {
  issue++;
  writeFileSync(at("state", `scenario-${issue}.js`), `module.exports=({role,n,prompt,git,fs})=>{const save=(f,s,m)=>{fs.mkdirSync(require("path").dirname("./"+f),{recursive:true});fs.writeFileSync(f,s);git("add","-A");git("commit","-q","-m",m??f);};\n${scenario}\n}`);
  return upsertIssue("x", { number: issue, title: `is ${issue}`, body: "", url: "", state: "OPEN", labels, createdAt: new Date().toISOString() });
}
export const pushMain = (files: Record<string, string | null>) => {
  const dir = at("gh-clone");
  git(dir, "fetch", "-q", "origin"); git(dir, "checkout", "-q", "-B", "main", "origin/main");
  for (const [f, s] of Object.entries(files)) if (s === null) git(dir, "rm", "-q", f); else { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); }
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", `main: ${Object.keys(files)}`); git(dir, "push", "-q", "origin", "main");
};
export const settled = async (id: number) => {
  for (let i = 0; i < 3000 && isRunning(id); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(isRunning(id), false, "iş bitmedi");
  return getTask(id);
};
export const start = (id: number) => { enqueue(id); return settled(id); };
export const calls = (id: number) => (JSON.parse(readFileSync(at("state", `calls-${getTask(id).issue_number}.json`), "utf8")) as Array<{ role: string; prompt: string }>);
export const roles = (id: number) => calls(id).map((c) => c.role);
export const pending = (id: number) => db.prepare("SELECT * FROM approvals WHERE task_id = ? AND status = 'pending'").get(id) as { id: number; kind: string; detail: string } | undefined;
export const onMainSha = () => git(at("origin.git"), "rev-parse", "main");
export const onMain = (f: string) => git(at("origin.git"), "show", `main:${f}`);
/** Geliştirici ilk turda f<issue>.txt yazar. */
export const DEV = `if(role==="Geliştirici"&&n===1) save("f"+process.cwd().split("/").pop()+".txt","v1");`;
