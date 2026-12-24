// Gemini CLI adaptörü: `gemini -p` başsız mod. Çıktı biçimi sürüme göre değişebildiği için esnek ayrıştırılır.
import type { AgentConfig } from "../config.ts";
import { run, which } from "../proc.ts";
import { runWithFallback } from "./fallback.ts";
import type { AgentAdapter, AgentRunInput, AgentRunResult } from "./types.ts";

export function geminiAdapter(cfg: AgentConfig): AgentAdapter {
  const cmd = cfg.command ?? "gemini";
  return {
    id: cfg.id, kind: cfg.kind, label: cfg.label ?? cfg.id, model: cfg.model,
    async available() {
      const p = await which(cmd);
      return p ? { ok: true, detail: p } : { ok: false, detail: `${cmd} bulunamadı (npm i -g @google/gemini-cli, sonra bir kez \`gemini\` ile giriş)` };
    },
    run: (i) => runWithFallback(cfg, i, (model) => once(i, model)),
  };

  async function once(i: AgentRunInput, model: string | undefined): Promise<AgentRunResult> {
    // Salt okur rollerde "plan" (yalnız okuma); geliştirici rolü düzenleme + kabuk çalıştırır.
    const args = ["--output-format", "stream-json", "--approval-mode", i.canWrite ? "yolo" : "plan", ...cfg.extraArgs];
    if (model) args.push("-m", model);
    args.push("-p", i.prompt);
    let text = "", streamed = "", error: string | undefined, sawJson = false;
    const r = await run(cmd, args, {
      cwd: i.cwd, env: i.env, timeoutMs: i.timeoutMs, signal: i.signal, reap: true,
      onLine: (line, stream) => {
        if (!line.trim()) return;
        if (stream === "stderr") { i.onEvent("log", line); return; }
        let ev: any;
        try { ev = JSON.parse(line); sawJson = true; } catch { streamed += line + "\n"; i.onEvent("text", line); return; }
        const type = ev.type ?? ev.event;
        if (type === "message" && (ev.role === "assistant" || ev.role === "model")) {
          const c = typeof ev.content === "string" ? ev.content : JSON.stringify(ev.content ?? "");
          streamed += c;
          if (!ev.delta) i.onEvent("text", c);
        } else if (type === "tool_use" || type === "tool_call") {
          i.onEvent("tool", `${ev.tool_name ?? ev.name ?? "araç"} ${JSON.stringify(ev.parameters ?? ev.args ?? {}).slice(0, 300)}`);
        } else if (type === "result") {
          if (typeof ev.response === "string") text = ev.response;
          if (ev.status && ev.status !== "success") error = `gemini: ${ev.status} ${JSON.stringify(ev.error ?? "").slice(0, 300)}`;
        } else if (type === "error") {
          error = `gemini: ${ev.message ?? JSON.stringify(ev).slice(0, 300)}`;
          i.onEvent("error", error);
        }
      },
    });
    if (!text) text = streamed;
    if (r.timedOut) return { ok: false, text, costUsd: 0, error: "zaman aşımı" };
    if (r.code !== 0 && !error) error = `çıkış kodu ${r.code}: ${r.stderr.trim().slice(-500)}`;
    if (!sawJson && streamed) i.onEvent("log", "uyarı: gemini stream-json desteklemiyor olabilir; düz metin okundu");
    if (error && /auth|login|credential|api key|GEMINI_API_KEY/i.test(error)) error += " — Gemini CLI'da giriş gerekli: terminalde bir kez `gemini` çalıştırıp giriş yapın.";
    return { ok: r.code === 0 && !error, text, costUsd: 0, error };
  }
}
