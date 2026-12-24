import { useEffect, useRef, useState } from "react";
import { api, closeHuman, statusText, type FEvent, type Task } from "../api.ts";
import type { Store } from "../main.tsx";
import { Deps } from "../Deps.tsx";
import { IssueText } from "../IssueText.tsx";

type Detail = {
  task: Task;
  runs: Array<{ id: number; stage: string; attempt: number; agent: string; status: string; cost_usd: number; started_at: string; finished_at: string | null }>;
  approvals: Array<{ id: number; kind: string; title: string; status: string; answer: string | null; created_at: string }>;
  files: string[];
};

export function TaskDetail({ id, s, onClose, subscribe }: { id: number; s: Store; onClose: () => void; subscribe: (fn: (e: FEvent) => void) => () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [events, setEvents] = useState<FEvent[]>([]);
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [filter, setFilter] = useState("all");
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const load = () => api.get<Detail>(`/api/tasks/${id}`).then(setD).catch((e) => s.toast(e.message, true));
    void load();
    void api.get<FEvent[]>(`/api/tasks/${id}/events`).then(setEvents);
    const off = subscribe((e) => {
      if (e.task_id !== id) return;
      setEvents((x) => [...x.slice(-1500), e]);
      if (e.kind === "stage" || e.kind === "approval") void load();
    });
    return () => { off(); };
  }, [id]);

  useEffect(() => { if (stick.current && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [events, filter]);
  useEffect(() => { const t = s.tasks.find((x) => x.id === id); if (t && d && t.updated_at !== d.task.updated_at) void api.get<Detail>(`/api/tasks/${id}`).then(setD); }, [s.tasks]);

  const shown = events.filter((e) => filter === "all" || (filter === "agent" ? ["text", "tool"].includes(e.kind) : filter === "system" ? ["system", "stage", "error", "approval"].includes(e.kind) : e.kind === "log"));
  const t = d?.task, human = t?.status === "human";
  const check = async (line: number, text: string, done: boolean) => {
    try { await api.post(`/api/tasks/${id}/item`, { line, text, done }); setD(await api.get<Detail>(`/api/tasks/${id}`)); } catch (e) { s.toast((e as Error).message, true); }
  };
  const setDeps = async (deps: number[]) => {
    try { await api.post(`/api/tasks/${id}/deps`, { deps }); setD(await api.get<Detail>(`/api/tasks/${id}`)); } catch (e) { s.toast((e as Error).message, true); }
  };
  return (
    <div className="drawer-bg" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <header>
          <div>
            <div className="muted">{t?.project_id} · <a href={t?.url} target="_blank" rel="noreferrer">Issue #{t?.issue_number}</a>{t?.pr_url && <> · <a href={t.pr_url} target="_blank" rel="noreferrer">PR #{t.pr_number}</a></>}{t?.branch && <> · <code>{t.branch}</code></>}</div>
            <h2>{t?.title}</h2>
            {t && <div className="card-meta"><span className={`prio p${t.priority}`}>P{t.priority}</span><span className={`st st-${t.status}`}>{statusText(t)}</span>{!human && <><span>{t.stageLabel}</span><span>geliştiren: {t.implementer ?? "—"}</span><span>${t.cost_usd.toFixed(2)}</span></>}</div>}
          </div>
          <div className="card-actions">
            {t && human && <button onClick={() => void closeHuman(t).then((ok) => { if (ok) { s.toast("Kapatıldı"); onClose(); } }).catch((e) => s.toast(e.message, true))}>Bitti, kapat</button>}
            <button className="ghost" onClick={onClose}>{human ? "Pencereyi kapat ✕" : "Kapat ✕"}</button>
          </div>
        </header>
        {t && ["queued", "human", "cancelled"].includes(t.status) && <Deps value={t.dependsOn} options={s.tasks.filter((x) => x.project_id === t.project_id && x.id !== t.id)} onChange={(n) => void setDeps(n)} />}
        {t?.note && <div className="banner">{t.note}</div>}
        {t && human && <div className="issue-text"><IssueText body={t.body} onCheck={check} /></div>}
        {!human && <div className="drawer-body">
          <div className="left">
            <h4>Aşamalar</h4>
            <ol className="timeline">
              {d?.runs.map((r) => (
                <li key={r.id} className={`r-${r.status}`}>
                  <b>{r.stage}</b> <span className="muted">· {r.agent} · tur {r.attempt + 1}</span>
                  <div className="muted small">{r.status} · {new Date(r.started_at).toLocaleTimeString("tr-TR")}{r.cost_usd ? ` · $${r.cost_usd.toFixed(2)}` : ""}</div>
                </li>
              ))}
              {!d?.runs.length && <li className="muted">Henüz ajan çalışmadı</li>}
            </ol>
            <h4>Çıktılar</h4>
            <ul className="files">
              {d?.files.map((f) => <li key={f}><button className="link" onClick={async () => setFile({ name: f, text: await fetch(`/api/tasks/${id}/files/${f}`).then((r) => r.text()) })}>{f}</button></li>)}
            </ul>
            {d && d.approvals.length > 0 && <>
              <h4>Kararlar</h4>
              <ul className="files">{d.approvals.map((a) => <li key={a.id}><b>{a.kind}</b> {a.status === "auto" ? "🤖 otomatik" : a.status}{a.answer ? `: ${a.answer.slice(0, 80)}` : ""}</li>)}</ul>
            </>}
          </div>
          <div className="right">
            <div className="toolbar">
              {[["all", "Hepsi"], ["agent", "Ajan"], ["system", "Akış"], ["log", "Komut çıktısı"]].map(([k, l]) => <button key={k} className={filter === k ? "on" : "ghost"} onClick={() => setFilter(k)}>{l}</button>)}
            </div>
            <div className="log" ref={logRef} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
              {shown.map((e) => (
                <div key={e.id} className={`ev ev-${e.kind}`}>
                  <span className="ts">{new Date(e.ts).toLocaleTimeString("tr-TR")}</span>
                  {e.agent && <span className="ag">{e.agent}</span>}
                  <span className="msg">{e.message}</span>
                </div>
              ))}
            </div>
          </div>
        </div>}
        {file && (
          <div className="file-view">
            <div className="toolbar"><b>{file.name}</b><button className="ghost" onClick={() => setFile(null)}>Kapat</button></div>
            <pre>{file.text}</pre>
          </div>
        )}
      </aside>
    </div>
  );
}
