import { useEffect, useState } from "react";
import { api, type Agent } from "../api.ts";
import type { Store } from "../main.tsx";

const KIND: Record<string, string> = { "claude-code": "Claude Code CLI", "gemini-cli": "Gemini CLI", "mcp-pull": "MCP (iş çeker)" };
type Suggestions = Record<"claude-code" | "gemini-cli", Array<{ value: string; label: string }>>;
type TestResult = { ok: boolean; seconds: number; costUsd: number; answer: string; error?: string; log: string[]; fellBack: boolean };

export function Agents({ s }: { s: Store }) {
  const [models, setModels] = useState<Suggestions | null>(null);
  const [editing, setEditing] = useState<string | null>(null); // ajan id'si ya da "new"
  const [tests, setTests] = useState<Record<string, TestResult | "running">>({});
  useEffect(() => { void api.get<Suggestions>("/api/agents/models").then(setModels); }, []);

  const taskTitle = (id: number) => { const t = s.tasks.find((x) => x.id === id); return t ? `${t.project_id} #${t.issue_number} ${t.title}` : `iş ${id}`; };
  const logOf = (a: Agent) => s.feed.filter((e) => e.agent === a.id).slice(-14);
  const runTest = async (a: Agent) => {
    setTests((t) => ({ ...t, [a.id]: "running" }));
    try { const r = await api.post<TestResult>(`/api/agents/${a.id}/test`); setTests((t) => ({ ...t, [a.id]: r })); s.reload(); }
    catch (e) { s.toast((e as Error).message, true); setTests((t) => { const n = { ...t }; delete n[a.id]; return n; }); }
  };
  const remove = async (a: Agent) => {
    if (!confirm(`"${a.label}" ajan profili silinsin mi?`)) return;
    await api.del(`/api/agents/${a.id}`).then(() => { s.toast("Silindi"); s.reload(); }).catch((e) => s.toast(e.message, true));
  };

  return (
    <div>
      <div className="toolbar">
        <button onClick={() => setEditing("new")}>+ Ajan profili ekle</button>
        <button className="ghost" onClick={async () => { await api.post("/api/agents/refresh"); s.reload(); }}>Ajanları yeniden denetle</button>
        <span className="muted">Her profil bir CLI + bir modeldir (ör. Claude Haiku, Gemini Flash). Aşamalara Ayarlar'dan atanır.</span>
      </div>
      {editing === "new" && models && <AgentForm models={models} s={s} onDone={() => setEditing(null)} />}
      <div className="agents">
        {s.agents.map((a) => {
          const t = tests[a.id];
          return (
            <section key={a.id} className={`agent ${a.busy.length ? "busy" : ""} ${a.available && a.enabled ? "" : "off"}`}>
              <div className="agent-head">
                <div>
                  <div className="agent-name">{a.label}</div>
                  <div className="muted">{KIND[a.kind] ?? a.kind} · model: <b>{a.model || "CLI varsayılanı"}</b> · <code>{a.id}</code></div>
                </div>
                <span className={`chip ${!a.enabled ? "" : a.available ? (a.busy.length ? "run" : "ok") : "bad"}`}>
                  {!a.enabled ? "kapalı" : !a.available ? "kullanılamıyor" : a.busy.length ? "çalışıyor" : "boşta"}
                </span>
              </div>
              {(!a.available || !a.enabled) && <div className="muted small">{a.detail}</div>}
              {a.kind !== "mcp-pull" && (
                <div className="card-actions">
                  <button className="ghost" onClick={() => setEditing(editing === a.id ? null : a.id)}>Düzenle</button>
                  <button className="ghost" disabled={t === "running" || !a.enabled} onClick={() => runTest(a)}>{t === "running" ? "Deneniyor…" : "Dene"}</button>
                  <button className="ghost danger" disabled={a.busy.length > 0} onClick={() => remove(a)}>Sil</button>
                </div>
              )}
              {t && t !== "running" && (
                <div className={`test-result ${t.ok && !t.fellBack ? "ok" : "bad"}`}>
                  {t.ok ? (t.fellBack ? `⚠️ Çalıştı ama "${a.model}" modeli kabul edilmedi; CLI varsayılanı kullanıldı. Model adını düzeltin.` : `✓ Çalışıyor · ${t.seconds} sn${t.costUsd ? ` · $${t.costUsd.toFixed(4)}` : ""}`) : `✗ ${t.error ?? "beklenen yanıt gelmedi"}`}
                </div>
              )}
              {editing === a.id && models && <AgentForm agent={a} models={models} s={s} onDone={() => setEditing(null)} />}
              {a.busy.map((b) => (
                <div key={b.taskId} className="agent-job" onClick={() => s.openTask(b.taskId)}>
                  <span className="pulse" /> <b>{b.stage}</b> — {taskTitle(b.taskId)}
                  <span className="muted small"> · {Math.round((Date.now() - new Date(b.since).getTime()) / 60000)} dk</span>
                </div>
              ))}
              <div className="mini-log">
                {logOf(a).map((e) => <div key={e.id} className={`ev ev-${e.kind}`}>{e.message.split("\n")[0].slice(0, 220)}</div>)}
                {!logOf(a).length && <div className="muted small">Henüz etkinlik yok</div>}
              </div>
            </section>
          );
        })}
        <section className="agent">
          <div className="agent-head"><div><div className="agent-name">Çalıştırıcı ve deploy</div><div className="muted">test, kurulum, deploy komutları</div></div></div>
          <div className="mini-log">
            {s.feed.filter((e) => e.agent === "runner" || e.agent?.startsWith("deploy")).slice(-14).map((e) => <div key={e.id} className="ev ev-log">{e.message.slice(0, 220)}</div>)}
          </div>
          {s.meta && s.meta.locks.length > 0 && <div className="muted small">Kilitli kaynaklar: {s.meta.locks.join(", ")}</div>}
        </section>
      </div>
    </div>
  );
}

function AgentForm({ agent, models, s, onDone }: { agent?: Agent; models: Suggestions; s: Store; onDone: () => void }) {
  const [kind, setKind] = useState<"claude-code" | "gemini-cli">((agent?.kind as "claude-code" | "gemini-cli") ?? "claude-code");
  const [model, setModel] = useState(agent?.model ?? "haiku");
  const [label, setLabel] = useState(agent?.label ?? "");
  const [id, setId] = useState(agent?.id ?? "");
  const [enabled, setEnabled] = useState(agent?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const list = models[kind];
  const [custom, setCustom] = useState(() => !models[kind].some((m) => m.value === (agent?.model ?? "haiku")));
  const autoId = (k: string, m: string) => `${k === "claude-code" ? "claude" : "gemini"}-${(m || "varsayilan").replace(/^gemini-/, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`.slice(0, 40);
  const autoLabel = (k: string, m: string) => `${k === "claude-code" ? "Claude" : "Gemini"} ${list.find((x) => x.value === m)?.label.split(" —")[0] ?? m}`.trim();

  const save = async () => {
    const finalId = agent?.id ?? (id || autoId(kind, model));
    setBusy(true);
    try {
      await api.put(`/api/agents/${finalId}${agent ? "" : "?create=1"}`, { kind, model, label: label || autoLabel(kind, model), enabled });
      s.toast(agent ? "Ajan güncellendi" : `Ajan eklendi: ${finalId}`);
      s.reload(); onDone();
    } catch (e) { s.toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <div className="agent-form">
      {!agent && (
        <label>CLI<select value={kind} onChange={(e) => { const k = e.target.value as "claude-code" | "gemini-cli"; setKind(k); setCustom(false); setModel(models[k][1]?.value ?? ""); }}>
          <option value="claude-code">Claude Code</option><option value="gemini-cli">Gemini CLI</option>
        </select></label>
      )}
      <label>Model
        <select value={custom ? "__custom" : model} onChange={(e) => { if (e.target.value === "__custom") setCustom(true); else { setCustom(false); setModel(e.target.value); } }}>
          {list.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          <option value="__custom">Başka model adı yaz…</option>
        </select>
      </label>
      {custom && <label>Model adı<input value={model} onChange={(e) => setModel(e.target.value.trim())} placeholder={kind === "claude-code" ? "ör. claude-haiku-5-5" : "ör. gemini-2.5-pro"} /></label>}
      <label>Görünen ad<input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={autoLabel(kind, model)} /></label>
      {!agent && <label>Kimlik<input value={id} onChange={(e) => setId(e.target.value.toLowerCase())} placeholder={autoId(kind, model)} /></label>}
      <label className="check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Etkin</label>
      <p className="muted small">Tanınmayan bir model adı işi durdurmaz: ajan CLI'ın varsayılan modeline düşer ve loga yazar. Kaydettikten sonra "Dene" ile kontrol edin.</p>
      <div className="actions"><button disabled={busy} onClick={save}>Kaydet</button><button className="ghost" onClick={onDone}>Vazgeç</button></div>
    </div>
  );
}
