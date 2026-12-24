// Claude Code adaptörü: `claude -p` başsız mod, stream-json çıktısı canlı olarak ekrana akar.
import type { AgentConfig } from "../config.ts";
import { run, which } from "../proc.ts";
import { runWithFallback } from "./fallback.ts";
import type { AgentAdapter, AgentRunInput, AgentRunResult } from "./types.ts";

const READ_TOOLS = ["Read", "Grep", "Glob", "LS", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git status:*)", "Bash(ls:*)", "Bash(cat:*)", "Bash(wc:*)", "Bash(rg:*)", "Bash(grep:*)", "Bash(find:*)"];
const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "TodoWrite", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git mv:*)", "Bash(git rm:*)", "Bash(mkdir:*)", "Bash(mv:*)", "Bash(cp:*)"];
// Push, PR, deploy ve ağ erişimi ajanda değil orkestratörde: ajan bunları hiçbir rolde çalıştıramaz.
const DENY = ["Bash(git push:*)", "Bash(git remote:*)", "Bash(npm publish:*)", "Bash(gh:*)", "Bash(ssh:*)", "Bash(scp:*)", "Bash(rsync:*)", "Bash(curl:*)", "Bash(wget:*)", "Bash(sudo:*)", "Bash(pkill:*)", "Bash(killall:*)", "Bash(rm -rf:*)", "Bash(git reset --hard:*)", "Bash(git checkout main:*)", "Bash(psql:*)", "Read(**/.env.local)", "Read(**/.env)", "Read(**/*.pem)", "Read(~/.ssh/**)"];

function short(v: unknown) {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 300 ? s.slice(0, 300) + "…" : s;
}

/** Başsız modda izin isteyen araç çağrısı reddedilince araç sonucunda görünen metin. */
const PERMISSION_TEXT = /requested permissions? to use|haven't granted it|permission to use .* (was|has been) denied|not allowed to use/i;

export function claudeAdapter(cfg: AgentConfig): AgentAdapter {
  const cmd = cfg.command ?? "claude";
  async function once(i: AgentRunInput, model: string | undefined): Promise<AgentRunResult> {
    // "open": yazan rol kendi worktree'sinde her komutu çalıştırır; yasaklar (DENY) yine geçerlidir ve izinden önce gelir.
    const writeBash = i.bashMode === "open" ? ["Bash"] : i.bashAllow.map((b) => `Bash(${b})`);
    const allowed = [...READ_TOOLS, ...(i.canWrite ? [...WRITE_TOOLS, ...writeBash] : [])];
    const args = ["-p", "--output-format", "stream-json", "--verbose",
      "--permission-mode", i.canWrite ? "acceptEdits" : "default",
      "--allowedTools", allowed.join(","), "--disallowedTools", DENY.join(","), ...cfg.extraArgs];
    if (model) args.push("--model", model);
    let text = "", cost = 0, error: string | undefined, isError = false;
    const calls = new Map<string, string>();
    const denials = new Set<string>();
    const r = await run(cmd, args, {
      cwd: i.cwd, env: i.env, input: i.prompt, timeoutMs: i.timeoutMs, signal: i.signal, reap: true,
      onLine: (line, stream) => {
        if (!line.trim()) return;
        if (stream === "stderr") { i.onEvent("log", line); return; }
        let ev: any;
        try { ev = JSON.parse(line); } catch { i.onEvent("log", line); return; }
        if (ev.type === "assistant") {
          for (const c of ev.message?.content ?? []) {
            if (c.type === "text" && c.text?.trim()) i.onEvent("text", c.text);
            else if (c.type === "tool_use") {
              const what = `${c.name} ${short(c.input?.command ?? c.input?.file_path ?? c.input?.pattern ?? c.input)}`;
              if (c.id) calls.set(c.id, what);
              i.onEvent("tool", what);
            }
          }
        } else if (ev.type === "user") {
          for (const c of ev.message?.content ?? []) {
            const body = typeof c.content === "string" ? c.content : JSON.stringify(c.content ?? "");
            if (c.type === "tool_result" && c.is_error && PERMISSION_TEXT.test(body)) {
              const what = calls.get(c.tool_use_id) ?? "?";
              denials.add(what);
              i.onEvent("error", `izin verilmedi: ${what}`);
            }
          }
        } else if (ev.type === "result") {
          text = ev.result ?? "";
          cost = Number(ev.total_cost_usd ?? 0);
          isError = !!ev.is_error;
          for (const d of ev.permission_denials ?? []) denials.add(calls.get(d.tool_use_id) ?? `${d.tool_name ?? "?"} ${short(d.tool_input?.command ?? d.tool_input ?? "")}`);
          if (isError) error = ev.subtype && ev.subtype !== "success" ? `${ev.subtype}: ${short(ev.result ?? "")}` : short(ev.result ?? "hata");
        } else if (ev.type === "system" && ev.subtype === "init") {
          i.onEvent("log", `oturum: ${ev.session_id ?? "?"} · model: ${ev.model ?? model ?? "varsayılan"}`);
        }
      },
    });
    const permissionDenials = [...denials];
    if (r.timedOut) return { ok: false, text, costUsd: cost, error: "zaman aşımı", permissionDenials };
    if (r.code !== 0 && !error) error = `çıkış kodu ${r.code}: ${r.stderr.trim().slice(-500)}`;
    if (error && /authenticat|oauth|login|401/i.test(error)) error += " — Claude CLI'da giriş gerekli: terminalde `claude auth login` (ya da `claude setup-token`), sonra Onaylar'dan yeniden deneyin.";
    return { ok: r.code === 0 && !isError, text, costUsd: cost, error, permissionDenials };
  }
  return {
    id: cfg.id, kind: cfg.kind, label: cfg.label ?? cfg.id, model: cfg.model,
    async available() {
      const p = await which(cmd);
      if (!p) return { ok: false, detail: `${cmd} bulunamadı` };
      // Başsız modun girişi masaüstü uygulamasınınkinden ayrıdır: giriş yoksa ajanı baştan kullanılamaz göster.
      const st = await run(cmd, ["auth", "status"], { timeoutMs: 15_000 }).catch(() => null);
      try {
        const j = JSON.parse(st?.stdout ?? "") as { loggedIn?: boolean; authMethod?: string };
        if (j.loggedIn === false) return { ok: false, detail: `Claude CLI'da giriş yok — terminalde: claude auth login (ya da claude setup-token)` };
        return { ok: true, detail: `${p} · giriş: ${j.authMethod ?? "var"}` };
      } catch {
        return { ok: true, detail: p }; // eski CLI: auth status yok, çalışırken anlaşılır
      }
    },
    run: (i) => runWithFallback(cfg, i, (model) => once(i, model)),
  };
}
