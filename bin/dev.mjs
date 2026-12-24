#!/usr/bin/env node
// Geliştirme: sunucu (4400, dosya değişince yeniden başlar) + Vite ekranı (4401, /api → 4400).
import { spawn } from "node:child_process";
const procs = [
  spawn("node", ["--no-warnings=ExperimentalWarning", "--import", "tsx", "--watch", "src/server/index.ts"], { stdio: "inherit" }),
  spawn("npx", ["vite"], { stdio: "inherit" }),
];
const stop = () => { for (const p of procs) p.kill("SIGTERM"); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
