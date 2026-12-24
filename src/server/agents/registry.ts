// Ajan kaydı: genel yapılandırmadaki her ajan bir adaptöre bağlanır; ekran canlı durumlarını buradan okur.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { agentsOf, dataDir, type GlobalConfig } from "../config.ts";
import { changed } from "../events.ts";
import { claudeAdapter } from "./claude.ts";
import { geminiAdapter } from "./gemini.ts";
import type { AgentAdapter } from "./types.ts";

export type AgentStatus = {
  id: string; label: string; kind: string; model?: string; enabled: boolean; available: boolean; detail: string;
  busy: Array<{ taskId: number; stage: string; since: string }>;
};

const adapters = new Map<string, AgentAdapter>();
const enabled = new Map<string, boolean>();
const availability = new Map<string, { ok: boolean; detail: string }>();
const busy = new Map<string, Array<{ taskId: number; stage: string; since: string }>>();

function mcpPull(id: string, label: string): AgentAdapter {
  return {
    id, kind: "mcp-pull", label,
    async available() { return { ok: false, detail: "Faz 4: factory MCP sunucusu üzerinden iş çekecek (henüz yok)" }; },
    async run() { return { ok: false, text: "", costUsd: 0, error: "Antigravity bağlantısı henüz kurulmadı (Faz 4)" }; },
  };
}

export async function loadAgents(g: GlobalConfig) {
  adapters.clear(); enabled.clear(); availability.clear();
  for (const a of agentsOf(g)) {
    const ad = a.kind === "claude-code" ? claudeAdapter(a) : a.kind === "gemini-cli" ? geminiAdapter(a) : mcpPull(a.id, a.label ?? a.id);
    adapters.set(a.id, ad);
    enabled.set(a.id, a.enabled);
  }
  await refreshAvailability();
}

export async function refreshAvailability() {
  await Promise.all([...adapters].map(async ([id, a]) => {
    availability.set(id, await a.available().catch((e: Error) => ({ ok: false, detail: e.message })));
  }));
  changed("agents");
}

export function getAgent(id: string) { return adapters.get(id); }

export function isUsable(id: string) {
  return !!adapters.get(id) && enabled.get(id) !== false && availability.get(id)?.ok === true;
}

function usableAgents() { return [...adapters.keys()].filter(isUsable); }

/**
 * Aşama ajanını çözer. "cross": yazandan farklı, kullanılabilir ilk ajan (yoksa aynısı, uyarıyla).
 * "same": yazan ajan. Diğer değerler ajan id'sidir.
 */
export function resolveStageAgent(choice: string, implementer: string | null): { id: string; note?: string } {
  if (choice === "same") return { id: implementer ?? usableAgents()[0] ?? "claude" };
  if (choice === "cross") {
    const impl = implementer ?? "";
    const implKind = adapters.get(impl)?.kind;
    const other = usableAgents().find((a) => a !== impl && adapters.get(a)?.kind !== implKind)
      ?? usableAgents().find((a) => a !== impl);
    if (other) return { id: other };
    return { id: impl || usableAgents()[0] || "claude", note: "Çapraz review için ikinci bir ajan kullanılamıyor; aynı ajan ayrı oturumda inceliyor." };
  }
  return { id: choice };
}

export const isBusy = (id: string) => (busy.get(id) ?? []).length > 0;

/** Giriş ve model adını küçük, salt okur bir istemle dener. */
export async function testAgent(id: string) {
  const a = adapters.get(id);
  if (!a) throw new Error(`ajan yok: ${id}`);
  // Worktree'lerin altındaki bir klasörde dener: Gemini'nin "güvenilir klasör" ayarı gerçek işlerle aynı yere uygulanır.
  const parent = path.join(dataDir, "worktrees", "_ajan-testi");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, "t-"));
  const log: string[] = [];
  const started = Date.now();
  try {
    const r = await a.run({
      role: "reviewer", prompt: "Yalnızca şu kelimeyi yaz: TAMAM", cwd: dir, env: {}, canWrite: false, bashAllow: [], bashMode: "list",
      timeoutMs: 120_000, signal: new AbortController().signal, onEvent: (k, m) => { if (k !== "text") log.push(m); },
    });
    await refreshAvailability();
    return { ok: r.ok && /TAMAM/i.test(r.text), seconds: Math.round((Date.now() - started) / 1000), costUsd: r.costUsd,
      answer: r.text.slice(0, 200), error: r.error, log: log.slice(-6),
      fellBack: log.some((l) => l.includes("kabul edilmedi")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function markBusy(agentId: string, taskId: number, stage: string) {
  const list = busy.get(agentId) ?? [];
  list.push({ taskId, stage, since: new Date().toISOString() });
  busy.set(agentId, list);
  changed("agents");
}

export function markFree(agentId: string, taskId: number) {
  busy.set(agentId, (busy.get(agentId) ?? []).filter((b) => b.taskId !== taskId));
  changed("agents");
}

export function agentStatuses(): AgentStatus[] {
  return [...adapters.values()].map((a) => ({
    id: a.id, label: a.label, kind: a.kind, model: a.model, enabled: enabled.get(a.id) !== false,
    available: availability.get(a.id)?.ok ?? false, detail: availability.get(a.id)?.detail ?? "",
    busy: busy.get(a.id) ?? [],
  }));
}
