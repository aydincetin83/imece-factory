#!/usr/bin/env node
// AI Factory CLI.  Kullanım:
//   factory init            bu depoya factory.yaml şablonu yazar (varsa dokunmaz)
//   factory add [id]        bu depoyu factory'ye bağlar (~/.ai-factory/config.yaml)
//   factory remove <id>     bağlantıyı kaldırır (depoya dokunmaz)
//   factory list            bağlı projeler
//   factory start           sunucuyu ve ekranı başlatır (http://127.0.0.1:4400)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";
import YAML from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = process.env.AI_FACTORY_HOME ?? path.join(os.homedir(), ".ai-factory");
const cfgPath = path.join(home, "config.yaml");
const [cmd, ...args] = process.argv.slice(2);

const C = ["init", "add"].includes(cmd) ? await tsImport("../src/server/connect.ts", import.meta.url) : null;
const here = () => C.repoRoot(process.cwd());
const readCfg = () => {
  if (!existsSync(cfgPath)) { console.error(`${cfgPath} yok: önce bir kez \`factory start\` çalıştırın.`); process.exit(1); }
  return YAML.parseDocument(readFileSync(cfgPath, "utf8"));
};

process.on("uncaughtException", (e) => { console.error(e.message); process.exit(1); });

switch (cmd) {
  case "init": {
    const { file, created } = C.initProject(here());
    console.log(created ? `Yazıldı: ${file}\nKomutları ve kuralları düzenleyin, sonra: factory add` : `${file} zaten var; dokunulmadı.`);
    break;
  }
  case "add": {
    const root = here();
    const { id, added } = C.addProject(root, args[0]);
    console.log(added ? `Bağlandı: ${id} → ${root}` : `Zaten bağlı: ${id}`);
    if (added) for (const f of C.addIssueRules(root)) console.log(`İş açma kuralları: ${f}`);
    break;
  }
  case "remove": {
    const doc = readCfg();
    doc.set("projects", (doc.toJS().projects ?? []).filter((p) => p.id !== args[0]));
    writeFileSync(cfgPath, doc.toString());
    console.log(`Kaldırıldı: ${args[0]}`);
    break;
  }
  case "list": {
    for (const p of readCfg().toJS().projects ?? []) console.log(`${p.id}\t${p.path}`);
    break;
  }
  case "start": {
    const c = spawn("npm", ["start"], { cwd: root, stdio: "inherit" });
    c.on("exit", (code) => process.exit(code ?? 0));
    break;
  }
  default:
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 8).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
}
